import { closeDb } from "../src/lib/db";
import { getConfig } from "../src/lib/config";
import { getCompanyBySlug } from "../src/lib/domain/repo";
import { ensureAthenIQStaffBots } from "../src/lib/integrations/atheniq/staff";

/**
 * Ensure the AthenIQ Institute staff roster, routines and OpenMausBot links
 * now (idempotent): npm run atheniq:staff
 *
 * The worker also runs this on start when ATHENIQ_MCP_URL and
 * ATHENIQ_MCP_TOKEN are configured and OPENCOMPANY_ATHENIQ_STAFF is not 0.
 */
async function main() {
  const config = getConfig();
  const company = getCompanyBySlug(config.companySlug);
  if (!company) {
    console.error(`Company "${config.companySlug}" does not exist. Run npm run db:seed first.`);
    process.exitCode = 1;
    return;
  }
  if (!config.integrations.atheniq.staffEnabled) {
    console.error(
      "AthenIQ staff are off. Set ATHENIQ_MCP_URL and ATHENIQ_MCP_TOKEN (and keep OPENCOMPANY_ATHENIQ_STAFF=1).",
    );
    process.exitCode = 1;
    return;
  }
  const result = await ensureAthenIQStaffBots(company.id);
  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  if (result.bots.errors.length > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
