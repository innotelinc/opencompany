import "./helpers";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { closeDb } from "../src/lib/db";
import {
  getOffsiteConfig,
  nextOffsiteDelayMs,
  offsiteStatePath,
  readOffsiteState,
  runOffsiteBackupCycle,
} from "../src/lib/db/offsite";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";

seedCompany();

const ACCESS_KEY = "test-access-key";
const SECRET_KEY = "test-secret-key";
const REGION = "us-east-1";
const BUCKET = "backup-bucket";
const PREFIX = "opencompany/";

function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => {
    return `%${char.charCodeAt(0).toString(16).toUpperCase()}`;
  });
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data).digest();
}

/** Recompute the SigV4 signature from the raw request, as S3 would. */
function signatureProblem(req: http.IncomingMessage, body: Buffer): string | null {
  const raw = req.url ?? "/";
  const queryIndex = raw.indexOf("?");
  const rawPath = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw;
  const rawQuery = queryIndex >= 0 ? raw.slice(queryIndex + 1) : "";
  const params = new URLSearchParams(rawQuery);
  const canonicalQuery = [...params.entries()]
    .map(([key, value]) => [rfc3986(key), rfc3986(value)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");

  const auth = String(req.headers.authorization ?? "");
  const match =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
      auth,
    );
  if (!match) return `bad authorization header: ${auth}`;
  const [, accessKey, dateStamp, region, signedHeaders, signature] = match;
  if (accessKey !== ACCESS_KEY) return "wrong access key";
  if (region !== REGION) return "wrong region";

  const amzDate = String(req.headers["x-amz-date"] ?? "");
  if (!amzDate.startsWith(dateStamp)) return "date does not match credential scope";
  const payloadHash = sha256Hex(body);
  if (req.headers["x-amz-content-sha256"] !== payloadHash) return "payload hash mismatch";

  const names = signedHeaders.split(";");
  const sorted = [...names].sort();
  if (names.join(";") !== sorted.join(";")) return "signed headers are not sorted";
  const headerValue = (name: string) => String(req.headers[name] ?? "").trim();
  const canonicalHeaders = names.map((name) => `${name}:${headerValue(name)}\n`).join("");
  const canonicalRequest = [
    (req.method ?? "GET").toUpperCase(),
    rawPath,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const scope = `${dateStamp}/${REGION}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n");
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${SECRET_KEY}`, dateStamp), REGION), "s3"),
    "aws4_request",
  );
  const expected = crypto.createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return expected === signature ? null : "signature mismatch";
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

interface FakeS3 {
  endpoint: string;
  objects: Map<string, Buffer>;
  badSignatures: string[];
  corruptGet: boolean;
  close: () => Promise<void>;
}

async function startFakeS3(): Promise<FakeS3> {
  const objects = new Map<string, Buffer>();
  const badSignatures: string[] = [];
  const state: FakeS3 = {
    endpoint: "",
    objects,
    badSignatures,
    corruptGet: false,
    close: async () => {},
  };
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const problem = signatureProblem(req, body);
    if (problem) {
      badSignatures.push(problem);
      res.writeHead(403, { "content-type": "text/plain" });
      res.end(problem);
      return;
    }

    const url = new URL(req.url ?? "/", "http://localhost");
    const base = `/${BUCKET}`;
    if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
      res.writeHead(404).end("wrong bucket");
      return;
    }
    const key = decodeURIComponent(url.pathname.slice(base.length + 1));

    if (req.method === "PUT") {
      objects.set(key, body);
      res.writeHead(200, { etag: '"fake"' });
      res.end();
      return;
    }
    if (req.method === "DELETE") {
      objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const keys = [...objects.keys()].filter((name) => name.startsWith(prefix)).sort();
      const contents = keys
        .map((name) => `<Contents><Key>${escapeXml(name)}</Key><Size>${objects.get(name)!.length}</Size></Contents>`)
        .join("");
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${BUCKET}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${keys.length}</KeyCount><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
      );
      return;
    }
    if (req.method === "GET" && key) {
      if (state.corruptGet) {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end("this is not a sqlite database");
        return;
      }
      const object = objects.get(key);
      if (!object) {
        res.writeHead(404, { "content-type": "application/xml" });
        res.end("<Error><Code>NoSuchKey</Code></Error>");
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(object);
      return;
    }
    res.writeHead(400);
    res.end("unsupported request");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  state.endpoint = `http://127.0.0.1:${port}`;
  state.close = () =>
    new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return state;
}

let fake: FakeS3;

test.before(async () => {
  fake = await startFakeS3();
  process.env.OPENCOMPANY_BACKUP_S3_ENDPOINT = fake.endpoint;
  process.env.OPENCOMPANY_BACKUP_S3_BUCKET = BUCKET;
  process.env.OPENCOMPANY_BACKUP_S3_REGION = REGION;
  process.env.OPENCOMPANY_BACKUP_S3_ACCESS_KEY_ID = ACCESS_KEY;
  process.env.OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY = SECRET_KEY;
  process.env.OPENCOMPANY_BACKUP_S3_PREFIX = PREFIX;
  process.env.OPENCOMPANY_BACKUP_S3_KEEP = "2";
  process.env.OPENCOMPANY_BACKUP_KEEP = "5";
  process.env.OPENCOMPANY_BACKUP_SCHEDULE_HOURS = "24";
  process.env.OPENCOMPANY_BACKUP_RETRY_MINUTES = "15";
});

test.after(async () => {
  closeDb();
  if (fake) await fake.close();
  cleanup();
});

test("off-site backup uploads, restore-tests the upload and keeps remote retention", async () => {
  for (const stamp of ["2020-01-01T00-00-00-000Z", "2020-01-02T00-00-00-000Z", "2020-01-03T00-00-00-000Z"]) {
    fake.objects.set(`${PREFIX}opencompany-${stamp}.db`, Buffer.from("old backup"));
  }
  fake.objects.set(`${PREFIX}notes.txt`, Buffer.from("leave this alone"));

  const result = await runOffsiteBackupCycle();

  assert.deepEqual(fake.badSignatures, [], "every request carries a valid SigV4 signature");
  assert.match(result.key, /^opencompany\/opencompany-.+\.db$/);
  const uploaded = fake.objects.get(result.key);
  assert.ok(uploaded, "the uploaded object is in the bucket");
  assert.ok(
    uploaded.equals(fs.readFileSync(result.localBackup.path)),
    "the uploaded bytes match the local backup",
  );
  assert.equal(result.restoreTest.bytes, result.localBackup.bytes);
  assert.ok(result.restoreTest.companies >= 1, "the restore test reads the company table");

  const remoteBackups = [...fake.objects.keys()]
    .filter((key) => /^opencompany\/opencompany-.*\.db$/.test(key))
    .sort();
  assert.equal(remoteBackups.length, 2, "retention keeps two remote backups");
  assert.ok(remoteBackups.includes(result.key));
  assert.ok(remoteBackups.includes(`${PREFIX}opencompany-2020-01-03T00-00-00-000Z.db`));
  assert.equal(result.removed.length, 2);
  assert.ok(fake.objects.has(`${PREFIX}notes.txt`), "unrelated objects stay");

  const state = readOffsiteState();
  assert.equal(state.lastBackupKey, result.key);
  assert.equal(state.lastError, null);
  assert.ok(state.lastRestoreTestAt);
  assert.ok(fs.existsSync(offsiteStatePath()));
  assert.ok(fs.existsSync(result.localBackup.path));
});

test("a failed restore test records the error and does not overwrite success details", async () => {
  const previous = readOffsiteState();
  fake.corruptGet = true;
  try {
    await assert.rejects(runOffsiteBackupCycle(), /SQLite check/);
  } finally {
    fake.corruptGet = false;
  }
  const state = readOffsiteState();
  assert.match(state.lastError ?? "", /SQLite check/);
  assert.equal(state.lastBackupKey, previous.lastBackupKey);
  assert.ok(state.lastAttemptAt);
});

test("off-site config rejects partial settings and computes retry and schedule delays", () => {
  const saved = {
    endpoint: process.env.OPENCOMPANY_BACKUP_S3_ENDPOINT,
    bucket: process.env.OPENCOMPANY_BACKUP_S3_BUCKET,
    access: process.env.OPENCOMPANY_BACKUP_S3_ACCESS_KEY_ID,
    secret: process.env.OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY,
  };
  delete process.env.OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY;
  assert.throws(() => getOffsiteConfig(), /OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY/);
  delete process.env.OPENCOMPANY_BACKUP_S3_ENDPOINT;
  delete process.env.OPENCOMPANY_BACKUP_S3_BUCKET;
  delete process.env.OPENCOMPANY_BACKUP_S3_ACCESS_KEY_ID;
  assert.equal(getOffsiteConfig(), null, "no settings means the feature is off");
  process.env.OPENCOMPANY_BACKUP_S3_ENDPOINT = saved.endpoint;
  process.env.OPENCOMPANY_BACKUP_S3_BUCKET = saved.bucket;
  process.env.OPENCOMPANY_BACKUP_S3_ACCESS_KEY_ID = saved.access;
  process.env.OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY = saved.secret;

  const config = getOffsiteConfig();
  assert.ok(config);
  const now = Date.parse("2026-12-20T12:00:00.000Z");
  assert.equal(nextOffsiteDelayMs({}, now, config), 0);
  assert.equal(
    nextOffsiteDelayMs({ lastSuccessAt: "2026-12-20T11:00:00.000Z" }, now, config),
    23 * 3_600_000,
  );
  assert.equal(
    nextOffsiteDelayMs(
      { lastSuccessAt: "2026-12-20T11:00:00.000Z", lastAttemptAt: "2026-12-20T11:55:00.000Z", lastError: "boom" },
      now,
      config,
    ),
    10 * 60_000,
  );
});
