import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { getConfig } from "@/lib/config";
import {
  backupDir,
  createBackup,
  pruneBackups,
  restoreBackup,
  type BackupInfo,
} from "@/lib/db/backup";

/**
 * Off-site database backups using an S3-compatible bucket (path-style or
 * virtual-hosted). The container scheduler creates a local backup, uploads it,
 * downloads that uploaded copy into a temporary folder, runs the restore path
 * against a temporary database, then prunes old remote backups. No secrets are
 * logged.
 */
export interface OffsiteBackupConfig {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix: string;
  pathStyle: boolean;
  keep: number;
  localKeep: number;
  scheduleHours: number;
  retryMinutes: number;
}

export interface OffsiteBackupState {
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastBackupKey?: string;
  lastRestoreTestAt?: string;
  lastRestoreCompanies?: number;
  lastError?: string | null;
}

export interface OffsiteBackupResult {
  localBackup: BackupInfo;
  key: string;
  removed: string[];
  restoreTest: { bytes: number; companies: number };
}

const S3_NAMES = [
  "OPENCOMPANY_BACKUP_S3_ENDPOINT",
  "OPENCOMPANY_BACKUP_S3_BUCKET",
  "OPENCOMPANY_BACKUP_S3_ACCESS_KEY_ID",
  "OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY",
];

function normalizePrefix(raw: string): string {
  const stripped = raw.trim().replace(/^\/+|\/+$/g, "");
  return stripped ? `${stripped}/` : "";
}

function positive(value: number, name: string, whole = false): number {
  if (!Number.isFinite(value) || value <= 0 || (whole && !Number.isInteger(value))) {
    throw new Error(`${name} must be a ${whole ? "whole number" : "number"} greater than 0.`);
  }
  return value;
}

/** Read and validate the off-site settings. Null means the feature is off. */
export function getOffsiteConfig(): OffsiteBackupConfig | null {
  const { backup } = getConfig();
  const s3 = backup.s3;
  const anySet = [s3.endpoint, s3.bucket, s3.accessKeyId, s3.secretAccessKey].some(
    (value) => value.length > 0,
  );
  if (!anySet) return null;

  const missing: string[] = [];
  if (!s3.endpoint) missing.push("OPENCOMPANY_BACKUP_S3_ENDPOINT");
  if (!s3.bucket) missing.push("OPENCOMPANY_BACKUP_S3_BUCKET");
  if (!s3.accessKeyId) missing.push("OPENCOMPANY_BACKUP_S3_ACCESS_KEY_ID");
  if (!s3.secretAccessKey) missing.push("OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY");
  if (missing.length) {
    throw new Error(`Off-site backups are partially configured. Set ${missing.join(", ")}.`);
  }

  let endpoint: URL;
  try {
    endpoint = new URL(s3.endpoint);
  } catch {
    throw new Error("OPENCOMPANY_BACKUP_S3_ENDPOINT must be a valid http(s) URL.");
  }
  if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
    throw new Error("OPENCOMPANY_BACKUP_S3_ENDPOINT must be a valid http(s) URL.");
  }

  return {
    endpoint: endpoint.toString(),
    bucket: s3.bucket,
    region: s3.region,
    accessKeyId: s3.accessKeyId,
    secretAccessKey: s3.secretAccessKey,
    prefix: normalizePrefix(s3.prefix),
    pathStyle: s3.pathStyle,
    keep: positive(s3.keep, "OPENCOMPANY_BACKUP_S3_KEEP", true),
    localKeep: positive(backup.keep, "OPENCOMPANY_BACKUP_KEEP", true),
    scheduleHours: positive(backup.scheduleHours, "OPENCOMPANY_BACKUP_SCHEDULE_HOURS"),
    retryMinutes: positive(backup.retryMinutes, "OPENCOMPANY_BACKUP_RETRY_MINUTES"),
  };
}

/** Like getOffsiteConfig, but throws a clear error when the feature is off. */
export function requireOffsiteConfig(): OffsiteBackupConfig {
  const config = getOffsiteConfig();
  if (!config) {
    throw new Error(
      "Off-site backups are not configured. Set OPENCOMPANY_BACKUP_S3_ENDPOINT, OPENCOMPANY_BACKUP_S3_BUCKET, OPENCOMPANY_BACKUP_S3_ACCESS_KEY_ID and OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY.",
    );
  }
  return config;
}

export function offsiteStatePath(): string {
  return path.join(backupDir(), "offsite-state.json");
}

export function readOffsiteState(): OffsiteBackupState {
  try {
    const parsed = JSON.parse(fs.readFileSync(offsiteStatePath(), "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as OffsiteBackupState) : {};
  } catch {
    return {};
  }
}

export function writeOffsiteState(state: OffsiteBackupState): void {
  const file = offsiteStatePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(temporary, file);
}

/**
 * Wait before the next scheduled cycle: retry after a failure, otherwise wait
 * for the schedule interval after the last successful upload and restore test.
 */
export function nextOffsiteDelayMs(
  state: OffsiteBackupState,
  nowMs: number,
  config: Pick<OffsiteBackupConfig, "scheduleHours" | "retryMinutes">,
): number {
  const lastAttempt = Date.parse(state.lastAttemptAt ?? "");
  if (state.lastError && Number.isFinite(lastAttempt)) {
    const retryAt = lastAttempt + config.retryMinutes * 60_000;
    if (nowMs < retryAt) return retryAt - nowMs;
  }
  const lastSuccess = Date.parse(state.lastSuccessAt ?? "");
  if (!Number.isFinite(lastSuccess)) return 0;
  const dueAt = lastSuccess + config.scheduleHours * 3_600_000;
  return Math.max(0, dueAt - nowMs);
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => {
    return `%${char.charCodeAt(0).toString(16).toUpperCase()}`;
  });
}

function encodePath(value: string): string {
  return value.split("/").map(encodeRfc3986).join("/");
}

function canonicalQuery(pairs: [string, string][]): string {
  return pairs
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
}

function buildS3Url(
  config: OffsiteBackupConfig,
  key: string,
  query: [string, string][] = [],
): { url: URL; host: string; canonicalPath: string; search: string } {
  const endpoint = new URL(config.endpoint);
  const basePath = endpoint.pathname.replace(/\/+$/, "");
  const host = config.pathStyle ? endpoint.host : `${config.bucket}.${endpoint.host}`;
  const rawPath = config.pathStyle
    ? `${basePath}/${encodeRfc3986(config.bucket)}${key ? `/${encodePath(key)}` : ""}`
    : `${basePath}/${encodePath(key)}`;
  const canonicalPath = rawPath || "/";
  const search = canonicalQuery(query);
  const url = new URL(`${endpoint.protocol}//${host}${canonicalPath}${search ? `?${search}` : ""}`);
  return { url, host, canonicalPath, search };
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function signS3Request(
  config: OffsiteBackupConfig,
  method: string,
  key: string,
  options: { body?: Buffer; contentType?: string; query?: [string, string][] } = {},
): { url: URL; headers: Record<string, string> } {
  const built = buildS3Url(config, key, options.query ?? []);
  const body = options.body ?? Buffer.alloc(0);
  const payloadHash = sha256Hex(body);
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const signed: Record<string, string> = {
    host: built.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (options.body !== undefined) signed["content-type"] = options.contentType ?? "application/octet-stream";

  const names = Object.keys(signed).sort();
  const canonicalHeaders = names.map((name) => `${name}:${signed[name]}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    method.toUpperCase(),
    built.canonicalPath,
    built.search,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const scope = `${dateStamp}/${config.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n");
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${config.secretAccessKey}`, dateStamp), config.region), "s3"),
    "aws4_request",
  );
  const signature = crypto.createHmac("sha256", signingKey).update(stringToSign).digest("hex");

  const headers: Record<string, string> = {
    authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (signed["content-type"]) headers["content-type"] = signed["content-type"];
  return { url: built.url, headers };
}

async function s3Request(
  config: OffsiteBackupConfig,
  method: string,
  key: string,
  options: { body?: Buffer; contentType?: string; query?: [string, string][] } = {},
): Promise<Response> {
  const signed = signS3Request(config, method, key, options);
  try {
    return await fetch(signed.url, {
      method,
      headers: signed.headers,
      body: options.body ? new Uint8Array(options.body) : undefined,
      signal: AbortSignal.timeout(120_000),
      redirect: "error",
    });
  } catch (error) {
    throw new Error(
      `Could not reach the backup bucket: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function responseError(response: Response, action: string): Promise<Error> {
  let detail = "";
  try {
    detail = (await response.text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  } catch {
    /* no body */
  }
  return new Error(
    `Off-site ${action} failed with HTTP ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}.`,
  );
}

export async function uploadObject(
  config: OffsiteBackupConfig,
  key: string,
  file: string,
): Promise<void> {
  const body = fs.readFileSync(file);
  const response = await s3Request(config, "PUT", key, { body });
  if (!response.ok) throw await responseError(response, "upload");
}

export async function downloadObject(
  config: OffsiteBackupConfig,
  key: string,
  file: string,
): Promise<number> {
  const response = await s3Request(config, "GET", key);
  if (!response.ok) throw await responseError(response, "download");
  const body = Buffer.from(await response.arrayBuffer());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return body.length;
}

function unescapeXml(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/** Keys of off-site backups under the prefix, newest first. */
export async function listOffsiteBackups(config: OffsiteBackupConfig): Promise<string[]> {
  const keys: string[] = [];
  let continuation: string | undefined;
  for (let page = 0; page < 100; page += 1) {
    const query: [string, string][] = [
      ["list-type", "2"],
      ["prefix", config.prefix],
    ];
    if (continuation) query.push(["continuation-token", continuation]);
    const response = await s3Request(config, "GET", "", { query });
    if (!response.ok) throw await responseError(response, "list");
    const xml = await response.text();
    for (const match of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) {
      const key = unescapeXml(match[1]);
      const name = key.slice(config.prefix.length);
      if (key.startsWith(config.prefix) && /^opencompany-[^/]+\.db$/.test(name)) keys.push(key);
    }
    const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
    const token = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1];
    if (!truncated || !token) break;
    continuation = unescapeXml(token);
  }
  return keys.sort().reverse();
}

export async function deleteOffsiteBackup(config: OffsiteBackupConfig, key: string): Promise<void> {
  const response = await s3Request(config, "DELETE", key);
  if (!response.ok) throw await responseError(response, "delete");
}

export async function pruneOffsiteBackups(config: OffsiteBackupConfig): Promise<string[]> {
  const keys = await listOffsiteBackups(config);
  const removed: string[] = [];
  for (const key of keys.slice(config.keep)) {
    await deleteOffsiteBackup(config, key);
    removed.push(key);
  }
  return removed;
}

/**
 * Download the uploaded copy into a temporary folder, restore it into a
 * temporary SQLite file through the same restore path, and read the company
 * table. The live database is never touched.
 */
export async function verifyOffsiteBackup(
  config: OffsiteBackupConfig,
  key: string,
): Promise<{ bytes: number; companies: number }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencompany-offsite-restore-"));
  try {
    const downloaded = path.join(dir, "download.db");
    const bytes = await downloadObject(config, key, downloaded);
    const restored = path.join(dir, "restored.db");
    restoreBackup(downloaded, { confirm: true, targetDbPath: restored });
    const check = new Database(restored, { readonly: true, fileMustExist: true });
    try {
      const row = check.prepare("SELECT COUNT(*) AS n FROM companies").get() as { n: number };
      return { bytes, companies: row.n };
    } finally {
      check.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** One full cycle: back up locally, upload, restore-test the upload, prune. */
export async function runOffsiteBackupCycle(): Promise<OffsiteBackupResult> {
  const config = requireOffsiteConfig();
  const attemptAt = new Date().toISOString();
  try {
    const local = await createBackup();
    pruneBackups(config.localKeep);
    const key = `${config.prefix}${local.name}`;
    await uploadObject(config, key, local.path);
    const restoreTest = await verifyOffsiteBackup(config, key);
    const removed = await pruneOffsiteBackups(config);
    const finishedAt = new Date().toISOString();
    writeOffsiteState({
      ...readOffsiteState(),
      lastAttemptAt: attemptAt,
      lastSuccessAt: finishedAt,
      lastBackupKey: key,
      lastRestoreTestAt: finishedAt,
      lastRestoreCompanies: restoreTest.companies,
      lastError: null,
    });
    return { localBackup: local, key, removed, restoreTest };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeOffsiteState({ ...readOffsiteState(), lastAttemptAt: attemptAt, lastError: message });
    throw error instanceof Error ? error : new Error(message);
  }
}
