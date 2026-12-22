import "./helpers";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb } from "../src/lib/db";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";
import {
  addDeliverableVersion,
  createDeliverable,
  getCompany,
  getDeliverable,
  getDeliverableByName,
  getOwner,
  listEmployees,
} from "../src/lib/domain/repo";
import { PUBLIC_SITE_NAME } from "../src/lib/domain/public-site-version";
import { runControlAction } from "../src/lib/integrations/openmaus/control";
import { handleMcpMessage, OPENMAUS_MCP_TOOLS } from "../src/lib/integrations/openmaus/mcp";

const companyId = seedCompany();
const owner = getOwner(companyId)!;
const employee = listEmployees(companyId)[0];
let counter = 0;

const session = {
  company: getCompany(companyId)!,
  owner,
  sessionId: "test-deliverables",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
};

test.after(() => {
  closeDb();
  cleanup();
});

function addVersion(deliverableId: string, checksPassed: boolean) {
  return addDeliverableVersion({
    companyId,
    deliverableId,
    artifactPath: `/tmp/opencompany-test-deliverable-${++counter}`,
    manifest: [{ path: "index.html", bytes: 10, sha256: "abc" }],
    entryFile: "index.html",
    notes: "deliverable control test version",
    checks: [
      {
        id: `chk_${counter}`,
        name: "html_structure",
        passed: checksPassed,
        detail: checksPassed ? "ok" : "failed",
      },
    ],
    checksPassed,
    createdByEmployeeId: employee?.id ?? "emp_test",
    runId: `run_deliverable_${counter}`,
  });
}

function publicSiteDeliverable() {
  const existing = getDeliverableByName(companyId, PUBLIC_SITE_NAME);
  if (existing) return existing;
  return createDeliverable({
    companyId,
    projectId: null,
    taskId: null,
    name: PUBLIC_SITE_NAME,
    kind: "website",
  });
}

test("deliverable control actions report state, accept and re-accept an approved deliverable", async () => {
  const deliverable = createDeliverable({
    companyId,
    projectId: null,
    taskId: null,
    name: "Owner report for control",
    kind: "report",
  });
  const version = addVersion(deliverable.id, true);

  const listed = (await runControlAction(session, "deliverables.list", {})) as {
    deliverables: { id: string; status: string; latest: { id: string; checksPassed: boolean } | null }[];
  };
  const listedItem = listed.deliverables.find((item) => item.id === deliverable.id);
  assert.ok(listedItem, "deliverables.list includes the deliverable");
  assert.equal(listedItem!.status, "ready_for_review");
  assert.equal(listedItem!.latest?.id, version.id);

  const read = (await runControlAction(session, "deliverables.get", { deliverableId: deliverable.id })) as {
    deliverable: { id: string; status: string; activeVersionId: string | null; pinnedVersionId: string | null };
  };
  assert.equal(read.deliverable.status, "ready_for_review");
  assert.equal(read.deliverable.activeVersionId, null);
  assert.equal(read.deliverable.pinnedVersionId, null);

  const accepted = (await runControlAction(session, "deliverables.accept", { deliverableId: deliverable.id })) as {
    accepted: boolean;
    reaccepted: boolean;
    deliverable: { status: string; latest: { version: number } };
  };
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.reaccepted, false);
  assert.equal(accepted.deliverable.status, "approved");
  assert.equal(getDeliverable(companyId, deliverable.id)!.status, "approved");

  const again = (await runControlAction(session, "deliverables.accept", { deliverableId: deliverable.id })) as {
    accepted: boolean;
    reaccepted: boolean;
    deliverable: { status: string };
  };
  assert.equal(again.accepted, true, "an already accepted deliverable can be accepted again");
  assert.equal(again.reaccepted, true);
  assert.equal(again.deliverable.status, "approved");

  const failed = createDeliverable({
    companyId,
    projectId: null,
    taskId: null,
    name: "Failed control deliverable",
    kind: "report",
  });
  addVersion(failed.id, false);
  await assert.rejects(
    () => runControlAction(session, "deliverables.accept", { deliverableId: failed.id }),
    /failed its checks/,
  );
});

test("deliverable control actions pin and release public-site versions", async () => {
  const site = publicSiteDeliverable();
  const older = addVersion(site.id, true);
  const newer = addVersion(site.id, true);
  const failed = addVersion(site.id, false);

  const pinned = (await runControlAction(session, "deliverables.pin", {
    deliverableId: site.id,
    version: older.version,
  })) as { pinnedVersionId: string | null; activeVersionId: string | null; latest: boolean };
  assert.equal(pinned.pinnedVersionId, older.id);
  assert.equal(pinned.activeVersionId, older.id);
  assert.equal(pinned.latest, false);

  const released = (await runControlAction(session, "deliverables.pin", {
    deliverableId: site.id,
    latest: true,
  })) as { pinnedVersionId: string | null; activeVersionId: string | null; latest: boolean };
  assert.equal(released.pinnedVersionId, null);
  assert.equal(released.activeVersionId, newer.id);
  assert.equal(released.latest, true);

  await assert.rejects(
    () => runControlAction(session, "deliverables.pin", { deliverableId: site.id, versionId: failed.id }),
    /Only a version that passed its checks/,
  );

  const other = createDeliverable({
    companyId,
    projectId: null,
    taskId: null,
    name: "Not the public site",
    kind: "report",
  });
  addVersion(other.id, true);
  await assert.rejects(
    () => runControlAction(session, "deliverables.pin", { deliverableId: other.id, version: 1 }),
    /Only the public site deliverable can be pinned/,
  );
});

test("opencompany_deliverable MCP tool exposes the deliverable actions", async () => {
  assert.ok(OPENMAUS_MCP_TOOLS.some((tool) => tool.name === "opencompany_deliverable"));

  const listed = await handleMcpMessage(session, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "opencompany_list", arguments: { resource: "deliverables" } },
  });
  const listedPayload = JSON.parse(
    ((listed?.result as { content?: { text?: string }[] })?.content?.[0]?.text ?? "{}") as string,
  ) as { deliverables?: unknown[] };
  assert.ok(Array.isArray(listedPayload.deliverables));

  const site = publicSiteDeliverable();
  const read = await handleMcpMessage(session, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "opencompany_deliverable", arguments: { action: "get", deliverableId: site.id } },
  });
  const payload = JSON.parse(
    ((read?.result as { content?: { text?: string }[] })?.content?.[0]?.text ?? "{}") as string,
  ) as { deliverable?: { id?: string; pinnedVersionId?: string | null } };
  assert.equal(payload.deliverable?.id, site.id);
  assert.ok("pinnedVersionId" in (payload.deliverable ?? {}));
});
