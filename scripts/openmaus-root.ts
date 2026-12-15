import { closeDb } from "../src/lib/db";
import { getConfig } from "../src/lib/config";
import { getCompanyBySlug } from "../src/lib/domain/repo";
import { ensureOpenMausRoot } from "../src/lib/integrations/openmaus/controller";

/**
 * Apply the OpenMaus root controller grant now (idempotent):
 *   npm run openmaus:root
 *
 * Creates or updates the OpenMaus employee with root authority and all tools,
 * sets host_control autonomy, grants unlimited standing approval for every
 * decision kind, and turns on automatic plan approval. The worker also runs this
 * on start when the OpenMaus backend or control token is configured.
 */
const config = getConfig();
const company = getCompanyBySlug(config.companySlug);
if (!company) {
  console.error(`Company "${config.companySlug}" does not exist. Run npm run db:seed first.`);
  process.exitCode = 1;
} else {
  const status = ensureOpenMausRoot(company.id);
  console.log(JSON.stringify({ ok: true, ...status }, null, 2));
  if (!status.controlTokenConfigured) {
    console.log(
      "Set OPENMAUS_CONTROL_TOKEN in the server environment, then add " +
        `${status.mcpUrl} as an MCP server in OpenMausBot with header "Authorization: Bearer <token>".`,
    );
  }
}
closeDb();
