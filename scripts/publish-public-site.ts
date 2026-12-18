import fs from "node:fs";
import { closeDb } from "../src/lib/db";
import { publishSourcePublicSite } from "../src/lib/public-site/publish";

/**
 * Publish the site that lives in `src/lib/public-site/site.tsx`.
 *
 * Runs before `npm start` (and from the Docker entrypoint through it), so each
 * deploy keeps the database version in step with the source. The manual command
 * `npm run site:publish` runs the same path. Publishing is idempotent: when the
 * served version already matches the source, no new version is written.
 * `--optional` lets a container without a seeded company start anyway; the
 * manual command still fails loudly when the company is missing.
 */
if (fs.existsSync(".env")) {
  try {
    process.loadEnvFile(".env");
  } catch {
    // A malformed .env should not stop an otherwise explicit publish.
  }
}

const optional = process.argv.includes("--optional");
let result;
try {
  result = publishSourcePublicSite({ allowMissingCompany: optional });
} finally {
  closeDb();
}

for (const check of result.checks) {
  console.log(`${check.passed ? "PASS" : "FAIL"} ${check.name}: ${check.detail}`);
}

if (result.status === "checks_failed") {
  console.error("Nothing published: the site did not pass its checks.");
  process.exit(1);
}
if (result.status === "skipped") {
  console.log(result.reason);
  process.exit(0);
}
if (result.status === "current") {
  console.log(`Public site already matches source (version ${result.version}).`);
  process.exit(0);
}

console.log(`Published version ${result.version} of OPENco. public site.`);
if (result.releasedPin) {
  console.log("Released the pinned public-site version so the deployed source is live.");
}
