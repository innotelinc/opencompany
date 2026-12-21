import "./helpers";
import assert from "node:assert/strict";
import test from "node:test";
import { PayloadTooLargeError, readJson, unexpected } from "../src/lib/api";
import { cleanup } from "./helpers";

test.after(() => cleanup());

function jsonRequest(body: string): Request {
  return new Request("http://localhost/api/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

test("readJson reads object bodies and treats other JSON as empty", async () => {
  assert.deepEqual(await readJson(jsonRequest(JSON.stringify({ action: "local" }))), { action: "local" });
  assert.deepEqual(await readJson(jsonRequest("null")), {});
  assert.deepEqual(await readJson(jsonRequest("[1,2,3]")), {});
  assert.deepEqual(await readJson(jsonRequest("\"text\"")), {});
  assert.deepEqual(await readJson(jsonRequest("{not json")), {});
  assert.deepEqual(await readJson(new Request("http://localhost/api/test", { method: "POST" })), {});
});

test("readJson caps the body size and unexpected answers 413", async () => {
  const huge = jsonRequest(JSON.stringify({ action: "x".repeat(1_100_000) }));
  await assert.rejects(readJson(huge), (error: unknown) => {
    assert.ok(error instanceof PayloadTooLargeError);
    const response = unexpected(error);
    assert.equal(response.status, 413);
    return true;
  });
});
