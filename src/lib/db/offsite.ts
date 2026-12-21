import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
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
 * virtual-hosted). The container scheduler creates a local backup, uploads it
 * (streamed, with a signed Content-Length), downloads that uploaded copy into a
 * temporary folder, checks its size and SHA-256 against the local backup, runs
 * the restore path against a temporary database, then prunes old remote
 * backups. One cycle at a time: a lock file in the backup folder keeps the
 * scheduler and a manual run from overlapping. No secrets are logged.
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
  timeoutMs: number;
}

export interface OffsiteBackupState {
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastBackupKey?: string;
  lastRestoreTestAt?: string;
  lastRestoreCompanies?: number;
  lastError?: string | null;
  lastWarning?: string | null;
}

export interface OffsiteBackupResult {
  localBackup: BackupInfo;
  key: string;
  removed: string[];
  restoreTest: { bytes: number; companies: number };
  warnings: string[];
}

export interface OffsiteObjectDigest {
  bytes: number;
  sha256: string;
}

/** Raised when another off-site cycle holds the lock. Not a backup failure. */
export class OffsiteCycleInProgressError extends Error {
  constructor() {
    super("Another off-site backup cycle is already running.");
    this.name = "OffsiteCycleInProgressError";
  }
}

/** Invalid or incomplete off-site settings. Nothing was attempted. */
export class OffsiteConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OffsiteConfigError";
  }
}

/** The bucket could not be reached or answered with an error status. */
export class OffsiteTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OffsiteTransportError";
  }
}

const LOCK_STALE_MS = 60 * 60_000;
const EMPTY_LOCK_STALE_MS = 60_000;

function normalizePrefix(raw: string): string {
  const stripped = raw.trim().replace(/^\/+|\/+$/g, "");
  return stripped ? `${stripped}/` : "";
}

function positive(value: number, name: string, whole = false): number {
  if (!Number.isFinite(value) || value <= 0 || (whole && !Number.isInteger(value))) {
    throw new OffsiteConfigError(`${name} must be a ${whole ? "whole number" : "number"} greater than 0.`);
  }
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
    throw new OffsiteConfigError(`Off-site backups are partially configured. Set ${missing.join(", ")}.`);
  }

  let endpoint: URL;
  try {
    endpoint = new URL(s3.endpoint);
  } catch {
    throw new OffsiteConfigError("OPENCOMPANY_BACKUP_S3_ENDPOINT must be a valid http(s) URL.");
  }
  if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
    throw new OffsiteConfigError("OPENCOMPANY_BACKUP_S3_ENDPOINT must be a valid http(s) URL.");
  }
  if (endpoint.username || endpoint.password) {
    throw new OffsiteConfigError(
      "OPENCOMPANY_BACKUP_S3_ENDPOINT must not include credentials; use OPENCOMPANY_BACKUP_S3_ACCESS_KEY_ID and OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY.",
    );
  }
  if (endpoint.search || endpoint.hash) {
    throw new OffsiteConfigError("OPENCOMPANY_BACKUP_S3_ENDPOINT must not include a query string or fragment.");
  }
  if (/[\s/]/.test(s3.bucket)) {
    throw new OffsiteConfigError(
      "OPENCOMPANY_BACKUP_S3_BUCKET must be a single bucket name without spaces or slashes.",
    );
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
    timeoutMs: positive(s3.timeoutMs, "OPENCOMPANY_BACKUP_S3_TIMEOUT_MS", true),
  };
}

/** Like getOffsiteConfig, but throws a clear error when the feature is off. */
export function requireOffsiteConfig(): OffsiteBackupConfig {
  const config = getOffsiteConfig();
  if (!config) {
    throw new OffsiteConfigError(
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
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as OffsiteBackupState)
      : {};
  } catch {
    return {};
  }
}

export function writeOffsiteState(state: OffsiteBackupState): void {
  const file = offsiteStatePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A unique temporary name means two writers cannot clip each other's file;
  // rename keeps the state file whole even if the process stops mid-write.
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`);
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      /* nothing more to clean */
    }
    throw error;
  }
}

/**
 * Wait before the next scheduled cycle. A failed attempt (recorded with
 * `lastError`) retries after `retryMinutes`, even when the last successful
 * backup is recent; otherwise the next cycle is due `scheduleHours` after the
 * last success. When both times exist, the earlier one wins. No history yet
 * means run now.
 */
export function nextOffsiteDelayMs(
  state: OffsiteBackupState,
  nowMs: number,
  config: Pick<OffsiteBackupConfig, "scheduleHours" | "retryMinutes">,
): number {
  const due: number[] = [];
  const lastSuccess = Date.parse(state.lastSuccessAt ?? "");
  if (Number.isFinite(lastSuccess)) due.push(lastSuccess + config.scheduleHours * 3_600_000);
  const lastAttempt = Date.parse(state.lastAttemptAt ?? "");
  if (state.lastError && Number.isFinite(lastAttempt)) {
    due.push(lastAttempt + config.retryMinutes * 60_000);
  }
  if (due.length === 0) return 0;
  return Math.max(0, Math.min(...due) - nowMs);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function lockIsStale(file: string, staleMs: number): boolean {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return true;
  }
  try {
    const raw = fs.readFileSync(file, "utf8").trim();
    if (!raw) return Date.now() - mtimeMs > EMPTY_LOCK_STALE_MS;
    const info = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown };
    if (
      typeof info.pid === "number" &&
      Number.isInteger(info.pid) &&
      info.pid > 0 &&
      !processAlive(info.pid)
    ) {
      return true;
    }
    const started = typeof info.startedAt === "string" ? Date.parse(info.startedAt) : NaN;
    if (Number.isFinite(started)) return Date.now() - started > staleMs;
    return Date.now() - mtimeMs > EMPTY_LOCK_STALE_MS;
  } catch {
    return Date.now() - mtimeMs > EMPTY_LOCK_STALE_MS;
  }
}

/**
 * Take the off-site cycle lock. Two cycles at once (scheduler and a manual run,
 * or a new process while an old one still works) would upload, test and prune
 * over each other. The lock carries the owner PID and start time; a lock left
 * by a dead process, or older than `staleMs`, is taken over. Returns the
 * release function.
 */
export function acquireOffsiteLock(staleMs = LOCK_STALE_MS): () => void {
  const file = path.join(backupDir(), "offsite.lock");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = fs.openSync(file, "wx", 0o600);
      try {
        fs.writeFileSync(
          handle,
          JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
        );
      } finally {
        fs.closeSync(handle);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          fs.rmSync(file, { force: true });
        } catch {
          /* staleness handles a lock that cannot be removed now */
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt === 0 && lockIsStale(file, staleMs)) {
        fs.rmSync(file, { force: true });
        continue;
      }
      throw new OffsiteCycleInProgressError();
    }
  }
  throw new OffsiteCycleInProgressError();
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
    .sort((a, b) =>
      a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
    )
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
  const url = new URL(
    `${endpoint.protocol}//${host}${canonicalPath}${search ? `?${search}` : ""}`,
  );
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
  options: {
    payloadHash: string;
    contentType?: string;
    contentLength?: number;
    query?: [string, string][];
  },
): { url: URL; headers: Record<string, string> } {
  const built = buildS3Url(config, key, options.query ?? []);
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const signed: Record<string, string> = {
    host: built.host,
    "x-amz-content-sha256": options.payloadHash,
    "x-amz-date": amzDate,
  };
  if (options.contentType) signed["content-type"] = options.contentType;
  if (options.contentLength !== undefined) {
    signed["content-length"] = String(options.contentLength);
  }

  const names = Object.keys(signed).sort();
  const canonicalHeaders = names.map((name) => `${name}:${signed[name]}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    method.toUpperCase(),
    built.canonicalPath,
    built.search,
    canonicalHeaders,
    signedHeaders,
    options.payloadHash,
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
    "x-amz-content-sha256": options.payloadHash,
    "x-amz-date": amzDate,
  };
  if (options.contentType) headers["content-type"] = options.contentType;
  if (options.contentLength !== undefined) {
    headers["content-length"] = String(options.contentLength);
  }
  return { url: built.url, headers };
}

type FetchInit = RequestInit & { duplex?: "half" };

async function s3Request(
  config: OffsiteBackupConfig,
  method: string,
  key: string,
  options: {
    body?: Buffer | Readable;
    bodyHash?: string;
    bodySize?: number;
    contentType?: string;
    query?: [string, string][];
  } = {},
): Promise<Response> {
  const body = options.body;
  const payloadHash =
    options.bodyHash ?? sha256Hex(Buffer.isBuffer(body) ? body : Buffer.alloc(0));
  const contentLength = options.bodySize ?? (Buffer.isBuffer(body) ? body.length : undefined);
  const signed = signS3Request(config, method, key, {
    payloadHash,
    contentType: options.contentType ?? (body !== undefined ? "application/octet-stream" : undefined),
    contentLength,
    query: options.query,
  });

  let stream: Readable | null = null;
  try {
    let requestBody: NonNullable<RequestInit["body"]> | undefined;
    if (Buffer.isBuffer(body)) {
      requestBody = new Uint8Array(body);
    } else if (body) {
      stream = body;
      requestBody = Readable.toWeb(body) as unknown as NonNullable<RequestInit["body"]>;
    }
    const init: FetchInit = {
      method,
      headers: signed.headers,
      body: requestBody,
      signal: AbortSignal.timeout(config.timeoutMs),
      redirect: "error",
    };
    if (stream) init.duplex = "half";
    return await fetch(signed.url, init);
  } catch (error) {
    throw new OffsiteTransportError(`Could not reach the backup bucket: ${errorMessage(error)}`);
  } finally {
    if (stream && !stream.destroyed) stream.destroy();
  }
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    /* nothing to drain */
  }
}

function unescapeXml(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function xmlValue(xml: string, tag: string): string {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`).exec(xml);
  return match ? unescapeXml(match[1]).trim() : "";
}

async function responseError(response: Response, action: string): Promise<OffsiteTransportError> {
  let detail = "";
  try {
    const text = await response.text();
    // S3 errors carry a Code and a Message; read only those so extra fields
    // (for example an echoed access key id) never reach the logs.
    const code = xmlValue(text, "Code");
    const message = xmlValue(text, "Message");
    if (code || message) {
      detail = [code, message].filter(Boolean).join(": ");
    } else {
      detail = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    }
  } catch {
    /* no body */
  }
  return new OffsiteTransportError(
    `Off-site ${action} failed with HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}.`,
  );
}

/** Stream the backup to the bucket. Returns the size and SHA-256 that were sent. */
export async function uploadObject(
  config: OffsiteBackupConfig,
  key: string,
  file: string,
): Promise<OffsiteObjectDigest> {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error(`Backup file not found: ${file}`);

  const hash = crypto.createHash("sha256");
  let bytes = 0;
  for await (const chunk of fs.createReadStream(file)) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    hash.update(buffer);
    bytes += buffer.length;
  }
  const sha256 = hash.digest("hex");

  const response = await s3Request(config, "PUT", key, {
    body: fs.createReadStream(file),
    bodyHash: sha256,
    bodySize: bytes,
    contentType: "application/octet-stream",
  });
  if (!response.ok) throw await responseError(response, "upload");
  await discardBody(response);
  return { bytes, sha256 };
}

/** Stream an object to a local file. Checks Content-Length when the bucket sends it. */
export async function downloadObject(
  config: OffsiteBackupConfig,
  key: string,
  file: string,
): Promise<OffsiteObjectDigest> {
  const response = await s3Request(config, "GET", key);
  if (!response.ok) throw await responseError(response, "download");
  if (!response.body) {
    throw new Error("Off-site download failed: the bucket returned an empty response.");
  }

  const declared = response.headers.get("content-length");
  const expectedLength =
    declared !== null && /^\d+$/.test(declared.trim()) ? Number(declared.trim()) : null;

  fs.mkdirSync(path.dirname(file), { recursive: true });
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    const body = Readable.fromWeb(
      response.body as Parameters<typeof Readable.fromWeb>[0],
    );
    await pipeline(body, meter, fs.createWriteStream(file));
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw new OffsiteTransportError(`Off-site download failed: ${errorMessage(error)}.`);
  }
  if (expectedLength !== null && bytes !== expectedLength) {
    fs.rmSync(file, { force: true });
    throw new OffsiteTransportError(
      `Off-site download was truncated: got ${bytes} bytes, the bucket announced ${expectedLength}.`,
    );
  }
  return { bytes, sha256: hash.digest("hex") };
}

/** Keys of off-site backups under the prefix, newest first. Throws on an incomplete list. */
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
    if (!truncated) return keys.sort().reverse();
    const token = xmlValue(xml, "NextContinuationToken");
    if (!token) {
      throw new Error(
        "Off-site list failed: the bucket said more results exist but gave no continuation token.",
      );
    }
    continuation = token;
  }
  throw new Error("Off-site list failed: more than 100 pages of objects under the prefix.");
}

export async function deleteOffsiteBackup(config: OffsiteBackupConfig, key: string): Promise<void> {
  const response = await s3Request(config, "DELETE", key);
  if (!response.ok) throw await responseError(response, "delete");
  await discardBody(response);
}

/**
 * Delete remote backups beyond `keep`, newest first. `protectKey` (the copy
 * just uploaded and tested) is never deleted, even if a clock problem puts it
 * outside the newest `keep` names.
 */
export async function pruneOffsiteBackups(
  config: OffsiteBackupConfig,
  protectKey?: string,
): Promise<string[]> {
  const keys = await listOffsiteBackups(config);
  const removed: string[] = [];
  for (const key of keys.slice(config.keep)) {
    if (key === protectKey) continue;
    await deleteOffsiteBackup(config, key);
    removed.push(key);
  }
  return removed;
}

/**
 * Download the uploaded copy into a temporary folder, prove it matches the
 * local backup (size and SHA-256 when given), restore it into a temporary
 * SQLite file through the same restore path, and read the company table. The
 * live database is never touched.
 */
export async function verifyOffsiteBackup(
  config: OffsiteBackupConfig,
  key: string,
  expected?: OffsiteObjectDigest,
): Promise<{ bytes: number; companies: number }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencompany-offsite-restore-"));
  try {
    const downloaded = path.join(dir, "download.db");
    const copy = await downloadObject(config, key, downloaded);
    if (expected) {
      if (copy.bytes !== expected.bytes) {
        throw new Error(
          `Off-site restore check failed: the uploaded copy is ${copy.bytes} bytes, not ${expected.bytes}.`,
        );
      }
      if (copy.sha256 !== expected.sha256) {
        throw new Error(
          "Off-site restore check failed: the uploaded copy does not match the local backup checksum.",
        );
      }
    }
    const restored = path.join(dir, "restored.db");
    restoreBackup(downloaded, { confirm: true, targetDbPath: restored });
    const check = new Database(restored, { readonly: true, fileMustExist: true });
    try {
      const row = check.prepare("SELECT COUNT(*) AS n FROM companies").get() as { n: number };
      return { bytes: copy.bytes, companies: row.n };
    } finally {
      check.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * One full cycle: back up locally, upload, restore-test the upload, prune.
 * Only a failed backup, upload or restore test throws; a cleanup error is
 * reported as a warning so it cannot turn every retry into another upload.
 */
async function executeOffsiteCycle(
  config: OffsiteBackupConfig,
  attemptAt: string,
): Promise<OffsiteBackupResult> {
  try {
    const local = await createBackup();
    const key = `${config.prefix}${local.name}`;
    const uploaded = await uploadObject(config, key, local.path);
    const restoreTest = await verifyOffsiteBackup(config, key, uploaded);

    const warnings: string[] = [];
    let removed: string[] = [];
    try {
      removed = await pruneOffsiteBackups(config, key);
    } catch (error) {
      warnings.push(`remote prune failed: ${errorMessage(error)}`);
    }
    try {
      pruneBackups(config.localKeep);
    } catch (error) {
      warnings.push(`local prune failed: ${errorMessage(error)}`);
    }

    const finishedAt = new Date().toISOString();
    const warningText = warnings.length ? warnings.join(" ") : null;
    try {
      writeOffsiteState({
        ...readOffsiteState(),
        lastAttemptAt: attemptAt,
        lastSuccessAt: finishedAt,
        lastBackupKey: key,
        lastRestoreTestAt: finishedAt,
        lastRestoreCompanies: restoreTest.companies,
        lastError: null,
        lastWarning: warningText,
      });
    } catch (error) {
      warnings.push(`state write failed: ${errorMessage(error)}`);
    }
    return { localBackup: local, key, removed, restoreTest, warnings };
  } catch (error) {
    const message = errorMessage(error);
    try {
      writeOffsiteState({ ...readOffsiteState(), lastAttemptAt: attemptAt, lastError: message });
    } catch {
      /* keep the original failure; state is only scheduling metadata */
    }
    throw error instanceof Error ? error : new Error(message);
  }
}

/** Run one full cycle now, waiting for it to finish. */
export async function runOffsiteBackupCycle(): Promise<OffsiteBackupResult> {
  const config = requireOffsiteConfig();
  const release = acquireOffsiteLock(Math.max(LOCK_STALE_MS, config.timeoutMs * 4));
  try {
    return await executeOffsiteCycle(config, new Date().toISOString());
  } finally {
    release();
  }
}

/**
 * Start a cycle without waiting for it. The lock is taken before this returns,
 * so the caller learns at once whether another cycle holds it; the lock is
 * released when the background cycle ends. The owner API uses this so a large
 * database cannot hold an HTTP request open past a proxy timeout.
 */
export function startOffsiteBackupCycle(): { done: Promise<OffsiteBackupResult> } {
  const config = requireOffsiteConfig();
  const release = acquireOffsiteLock(Math.max(LOCK_STALE_MS, config.timeoutMs * 4));
  const done = executeOffsiteCycle(config, new Date().toISOString()).finally(release);
  // Quiet handler so an unawaited cycle never raises an unhandled rejection;
  // callers that await `done` still receive the rejection.
  done.catch(() => undefined);
  return { done };
}
