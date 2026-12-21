import "./helpers";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { closeDb } from "../src/lib/db";
import { backupDir } from "../src/lib/db/backup";
import {
  BackupActionError,
  backupHealth,
  backupOverview,
  runLocalBackup,
  startOffsiteBackup,
  verifyNewestLocalBackup,
} from "../src/lib/domain/backups";
import {
  getOffsiteConfig,
  nextOffsiteDelayMs,
  offsiteStatePath,
  readOffsiteState,
  runOffsiteBackupCycle,
  verifyOffsiteBackup,
} from "../src/lib/db/offsite";
import { seedCompany } from "../scripts/seed";
import { getOwner, listActivity } from "../src/lib/domain/repo";
import { cleanup } from "./helpers";

const companyId = seedCompany();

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
  tamperGet: boolean;
  failPut: string | null;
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
    tamperGet: false,
    failPut: null,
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
      if (state.failPut) {
        res.writeHead(403, { "content-type": "application/xml" });
        res.end(
          `<Error><Code>InvalidAccessKeyId</Code><Message>${state.failPut}</Message><AWSAccessKeyId>SECRET-KEY-ID-LEAK</AWSAccessKeyId></Error>`,
        );
        return;
      }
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
      if (state.tamperGet) {
        const copy = Buffer.from(object);
        if (copy.length > 0) copy[copy.length - 1] ^= 0xff;
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(copy.length),
        });
        res.end(copy);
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
  const config = getOffsiteConfig();
  assert.ok(config);
  fake.corruptGet = true;
  try {
    await assert.rejects(runOffsiteBackupCycle(), /restore check failed/);
    // The restore path itself still rejects a bad file when no checksum is given.
    await assert.rejects(verifyOffsiteBackup(config, previous.lastBackupKey!), /SQLite check/);
  } finally {
    fake.corruptGet = false;
  }
  const state = readOffsiteState();
  assert.match(state.lastError ?? "", /restore check failed/);
  assert.equal(state.lastBackupKey, previous.lastBackupKey);
  assert.ok(state.lastAttemptAt);
});

test("a tampered uploaded copy fails the checksum check and keeps the last good details", async () => {
  const previous = readOffsiteState();
  fake.tamperGet = true;
  try {
    await assert.rejects(runOffsiteBackupCycle(), /does not match the local backup checksum/);
  } finally {
    fake.tamperGet = false;
  }
  const state = readOffsiteState();
  assert.match(state.lastError ?? "", /checksum/);
  assert.equal(state.lastBackupKey, previous.lastBackupKey);
  assert.ok(state.lastSuccessAt);
});

test("an upload error keeps only the S3 code and message, not the rest of the body", async () => {
  fake.failPut = "The access key is not valid.";
  try {
    await assert.rejects(runOffsiteBackupCycle(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        /Off-site upload failed with HTTP 403: InvalidAccessKeyId: The access key is not valid\./,
      );
      assert.doesNotMatch(error.message, /SECRET-KEY-ID-LEAK/);
      return true;
    });
  } finally {
    fake.failPut = null;
  }
  assert.match(readOffsiteState().lastError ?? "", /InvalidAccessKeyId/);
});

test("a running cycle lock blocks a second cycle, and stale locks are taken over", async () => {
  const lock = path.join(backupDir(), "offsite.lock");
  fs.mkdirSync(backupDir(), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  await assert.rejects(runOffsiteBackupCycle(), /already running/);
  assert.ok(fs.existsSync(lock), "a live lock stays in place");

  fs.writeFileSync(
    lock,
    JSON.stringify({ pid: process.pid, startedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() }),
  );
  const result = await runOffsiteBackupCycle();
  const state = readOffsiteState();
  assert.equal(state.lastError, null);
  assert.equal(state.lastBackupKey, result.key);
  assert.ok(!fs.existsSync(lock), "the cycle releases its lock");

  fs.writeFileSync(
    lock,
    JSON.stringify({ pid: 2_147_483_647, startedAt: new Date().toISOString() }),
  );
  const next = await runOffsiteBackupCycle();
  assert.ok(fake.objects.has(next.key));
  assert.ok(!fs.existsSync(lock));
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

  // An endpoint must not carry credentials or a query, and a bucket is one name.
  const savedEndpoint = process.env.OPENCOMPANY_BACKUP_S3_ENDPOINT;
  process.env.OPENCOMPANY_BACKUP_S3_ENDPOINT = "https://user:pass@storage.example.test";
  assert.throws(() => getOffsiteConfig(), /must not include credentials/);
  process.env.OPENCOMPANY_BACKUP_S3_ENDPOINT = "https://storage.example.test/?x=1";
  assert.throws(() => getOffsiteConfig(), /query string or fragment/);
  process.env.OPENCOMPANY_BACKUP_S3_ENDPOINT = savedEndpoint;
  const savedBucket = process.env.OPENCOMPANY_BACKUP_S3_BUCKET;
  process.env.OPENCOMPANY_BACKUP_S3_BUCKET = "bad/bucket";
  assert.throws(() => getOffsiteConfig(), /single bucket name/);
  process.env.OPENCOMPANY_BACKUP_S3_BUCKET = savedBucket;

  // Blank numeric variables fall back to their defaults instead of becoming 0.
  const blank = {
    keep: process.env.OPENCOMPANY_BACKUP_S3_KEEP,
    timeout: process.env.OPENCOMPANY_BACKUP_S3_TIMEOUT_MS,
    localKeep: process.env.OPENCOMPANY_BACKUP_KEEP,
  };
  process.env.OPENCOMPANY_BACKUP_S3_KEEP = "";
  process.env.OPENCOMPANY_BACKUP_S3_TIMEOUT_MS = "";
  process.env.OPENCOMPANY_BACKUP_KEEP = "";
  try {
    const defaults = getOffsiteConfig();
    assert.ok(defaults);
    assert.equal(defaults.keep, 30);
    assert.equal(defaults.localKeep, 14);
    assert.equal(defaults.timeoutMs, 120_000);
  } finally {
    if (blank.keep === undefined) delete process.env.OPENCOMPANY_BACKUP_S3_KEEP;
    else process.env.OPENCOMPANY_BACKUP_S3_KEEP = blank.keep;
    if (blank.timeout === undefined) delete process.env.OPENCOMPANY_BACKUP_S3_TIMEOUT_MS;
    else process.env.OPENCOMPANY_BACKUP_S3_TIMEOUT_MS = blank.timeout;
    if (blank.localKeep === undefined) delete process.env.OPENCOMPANY_BACKUP_KEEP;
    else process.env.OPENCOMPANY_BACKUP_KEEP = blank.localKeep;
  }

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
  assert.equal(
    nextOffsiteDelayMs({ lastAttemptAt: "2026-12-20T11:55:00.000Z", lastError: "boom" }, now, config),
    10 * 60_000,
  );
  // Once the retry time arrives after a failure, the cycle is due now, even
  // when a recent success would otherwise put the next regular slot a day out.
  assert.equal(
    nextOffsiteDelayMs(
      { lastSuccessAt: "2026-12-20T11:00:00.000Z", lastAttemptAt: "2026-12-20T11:55:00.000Z", lastError: "boom" },
      Date.parse("2026-12-20T12:15:00.000Z"),
      config,
    ),
    0,
  );
});

test("backup overview reports local copies and off-site state without credentials", () => {
  const overview = backupOverview();
  assert.equal(overview.offsite.configured, true);
  assert.equal(overview.offsite.bucket, BUCKET);
  assert.equal(overview.offsite.endpoint, `${fake.endpoint}/`);
  assert.ok(overview.localBackups.length >= 1, "local backups are listed");
  assert.ok(overview.offsite.state.lastSuccessAt, "the last off-site success is shown");
  assert.equal(overview.offsite.state.lastError, null);
  const serialized = JSON.stringify(overview);
  assert.ok(!serialized.includes(SECRET_KEY), "the secret access key is never part of the overview");
  assert.ok(!serialized.includes(ACCESS_KEY), "the access key id is never part of the overview");

  const health = backupHealth();
  assert.equal(health.offsiteConfigured, true);
  assert.equal(health.configError, null);
  assert.ok(health.lastSuccessAt);
  assert.equal(health.lastError, null);

  // A partial setup is reported as not configured, with the reason, instead of
  // pretending the feature works.
  const savedSecret = process.env.OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY;
  delete process.env.OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY;
  try {
    const broken = backupHealth();
    assert.equal(broken.offsiteConfigured, false, "a partial config is not reported as configured");
    assert.match(broken.configError ?? "", /OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY/);
    const brokenOverview = backupOverview();
    assert.equal(brokenOverview.offsite.configured, false);
    assert.match(brokenOverview.offsite.configError ?? "", /OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY/);
  } finally {
    if (savedSecret === undefined) delete process.env.OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY;
    else process.env.OPENCOMPANY_BACKUP_S3_SECRET_ACCESS_KEY = savedSecret;
  }
});

test("owner backup actions share the cycle lock, audit every result and classify errors", async () => {
  const owner = getOwner(companyId);
  const input = { companyId, actorId: owner.id };
  const lock = path.join(backupDir(), "offsite.lock");
  fs.mkdirSync(backupDir(), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));

  await assert.rejects(runLocalBackup(input), (error: unknown) => {
    assert.ok(error instanceof BackupActionError);
    assert.equal(error.status, 409);
    return true;
  });
  assert.throws(() => verifyNewestLocalBackup(input), (error: unknown) => {
    assert.ok(error instanceof BackupActionError);
    assert.equal(error.status, 409);
    return true;
  });
  assert.throws(() => startOffsiteBackup(input), (error: unknown) => {
    assert.ok(error instanceof BackupActionError);
    assert.equal(error.status, 409);
    return true;
  });
  const refused = listActivity(companyId, 100).filter(
    (event) =>
      event.type === "backup.failed" &&
      event.payload.error === "Another off-site backup cycle is already running.",
  );
  assert.ok(refused.length >= 3, "each refused action is audited");
  fs.rmSync(lock, { force: true });

  const local = await runLocalBackup(input);
  assert.ok(fs.existsSync(path.join(backupDir(), local.backup.name)));
  const verified = verifyNewestLocalBackup(input);
  assert.equal(verified.name, local.backup.name);
  assert.ok(verified.companies >= 1);

  const { done } = startOffsiteBackup(input);
  const result = await done;
  assert.ok(fake.objects.has(result.key));

  let events = listActivity(companyId, 100);
  assert.ok(events.some((event) => event.type === "backup.created" && event.payload.name === local.backup.name));
  assert.ok(events.some((event) => event.type === "backup.verified" && event.payload.name === local.backup.name));
  assert.ok(events.some((event) => event.type === "backup.offsite" && event.payload.key === result.key));

  // A bucket failure becomes a 502 and is audited as failed.
  fake.failPut = "The bucket is down.";
  try {
    const failed = startOffsiteBackup(input);
    await assert.rejects(failed.done, (error: unknown) => {
      assert.ok(error instanceof BackupActionError);
      assert.equal(error.status, 502);
      return true;
    });
  } finally {
    fake.failPut = null;
  }
  events = listActivity(companyId, 100);
  assert.ok(
    events.some(
      (event) =>
        event.type === "backup.failed" &&
        event.payload.action === "offsite" &&
        /HTTP 403/.test(String(event.payload.error)),
    ),
    "the bucket failure is audited",
  );

  // A missing off-site setup is a 409 with a clear message, not a 502.
  const savedEndpoint = process.env.OPENCOMPANY_BACKUP_S3_ENDPOINT;
  delete process.env.OPENCOMPANY_BACKUP_S3_ENDPOINT;
  try {
    assert.throws(() => startOffsiteBackup(input), (error: unknown) => {
      assert.ok(error instanceof BackupActionError);
      assert.equal(error.status, 409);
      assert.match(error.message, /OPENCOMPANY_BACKUP_S3_ENDPOINT/);
      return true;
    });
  } finally {
    if (savedEndpoint !== undefined) process.env.OPENCOMPANY_BACKUP_S3_ENDPOINT = savedEndpoint;
  }
});
