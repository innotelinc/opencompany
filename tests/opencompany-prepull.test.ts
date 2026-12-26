import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const HELPER = path.join("deploy", "prepull", "opencompany-prepull.sh");
const IMAGE = "ghcr.io/innotelinc/opencompany:latest";

interface PrepullFixture {
  stateFile: string;
  logFile: string;
  run: (overrides?: Record<string, string>) => { status: number | null; output: string };
  cleanup: () => void;
}

function fixture(): PrepullFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-prepull-"));
  const stubDir = path.join(dir, "bin");
  const stateDir = path.join(dir, "state");
  const logFile = path.join(dir, "docker.log");
  fs.mkdirSync(stubDir, { recursive: true });
  const stub = [
    "#!/usr/bin/env sh",
    'printf "%s\\n" "$*" >> "$DOCKER_LOG"',
    'if [ "$1" = "pull" ]; then',
    '  if [ "${DOCKER_PULL_FAIL:-0}" = "1" ]; then',
    '    echo "Error response from daemon: dial tcp: lookup ghcr.io: no such host" >&2',
    "    exit 1",
    "  fi",
    "  exit 0",
    "fi",
    'if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then',
    "  printf 'ghcr.io/innotelinc/opencompany@%s\\n' \"${DOCKER_DIGEST:-sha256:first}\"",
    "  exit 0",
    "fi",
    "exit 0",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(stubDir, "docker"), stub, { mode: 0o755 });
  return {
    stateFile: path.join(stateDir, "latest-repo-digest"),
    logFile,
    run: (overrides = {}) => {
      const result = spawnSync("sh", [HELPER], {
        env: {
          ...process.env,
          PATH: `${stubDir}${path.delimiter}${process.env.PATH ?? ""}`,
          PREPULL_IMAGE: IMAGE,
          PREPULL_STATE_DIR: stateDir,
          DOCKER_LOG: logFile,
          DOCKER_DIGEST: "sha256:first",
          ...overrides,
        },
        encoding: "utf8",
      });
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test("the pre-pull helper pulls the image, records the digest, and stays quiet when it has not changed", () => {
  const f = fixture();
  try {
    const first = f.run();
    assert.equal(first.status, 0, first.output);
    assert.match(first.output, /pre-pulled ghcr\.io\/innotelinc\/opencompany:latest \(sha256:first\)/);
    assert.equal(fs.readFileSync(f.stateFile, "utf8").trim(), "sha256:first");
    assert.match(fs.readFileSync(f.logFile, "utf8"), /^pull ghcr\.io\/innotelinc\/opencompany:latest$/m);

    const second = f.run();
    assert.equal(second.status, 0, second.output);
    assert.equal(second.output, "", "an unchanged image must not add a log line");
    const secondLog = fs.readFileSync(f.logFile, "utf8").trim().split("\n");
    assert.equal(secondLog.filter((line) => line.startsWith("pull ")).length, 2, "the helper still checks the tag each run");

    const third = f.run({ DOCKER_DIGEST: "sha256:second" });
    assert.equal(third.status, 0, third.output);
    assert.match(third.output, /pre-pulled ghcr\.io\/innotelinc\/opencompany:latest \(sha256:second\)/);
    assert.equal(fs.readFileSync(f.stateFile, "utf8").trim(), "sha256:second");
  } finally {
    f.cleanup();
  }
});

test("a failed pre-pull keeps the recorded digest and exits non-zero", () => {
  const f = fixture();
  try {
    const first = f.run({ DOCKER_DIGEST: "sha256:aaa" });
    assert.equal(first.status, 0, first.output);
    const failed = f.run({ DOCKER_DIGEST: "sha256:bbb", DOCKER_PULL_FAIL: "1" });
    assert.notEqual(failed.status, 0);
    assert.match(failed.output, /pull failed for ghcr\.io\/innotelinc\/opencompany:latest/);
    assert.equal(fs.readFileSync(f.stateFile, "utf8").trim(), "sha256:aaa");
    const log = fs.readFileSync(f.logFile, "utf8").trim().split("\n");
    assert.equal(log[log.length - 1], "pull ghcr.io/innotelinc/opencompany:latest");
  } finally {
    f.cleanup();
  }
});
