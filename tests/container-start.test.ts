import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8").replace(/\r\n/g, "\n");

test("the container entrypoint lets npm start publish the public site once, through prestart", () => {
  const entrypoint = read("deploy/docker-entrypoint.sh");
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };

  assert.doesNotMatch(entrypoint, /npm run site:publish|scripts\/publish-public-site/);
  assert.match(pkg.scripts.prestart, /publish-public-site\.ts --optional/);
  assert.match(pkg.scripts.start, /next start/);
  assert.match(entrypoint, /exec npm start/);
  assert.match(entrypoint, /npm run db:migrate/, "migrations still run before any process serves");
  assert.match(entrypoint, /supervise worker npm run worker/, "the worker still starts beside the web process");
});
