import "./helpers";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb } from "../src/lib/db";
import {
  clearProviderOutage,
  getProviderHealth,
  getProviderModel,
  recordProviderAuthFailure,
  recordProviderOutage,
  setProviderModel,
} from "../src/lib/domain/provider";
import { groupGatewayModels } from "../src/lib/engine/gateway-models";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";

const companyId = seedCompany();

test.after(() => {
  closeDb();
  cleanup();
});

test("a rate limit cools dispatch, and a successful run clears it", () => {
  recordProviderOutage({ companyId, reason: "Model provider returned 429", cooldownMs: 30_000 });
  const cooling = getProviderHealth(companyId);
  assert.equal(cooling.coolingDown, true);
  assert.equal(cooling.needsAttention, false);
  assert.equal(cooling.consecutiveOutages, 1);

  clearProviderOutage(companyId);
  const recovered = getProviderHealth(companyId);
  assert.equal(recovered.coolingDown, false);
  assert.equal(recovered.needsAttention, false);
  assert.equal(recovered.consecutiveOutages, 0);
  // The reason stays for context even after recovery.
  assert.match(recovered.lastOutageReason ?? "", /429/);
});

test("a rejected credential is attention, not a cooldown that repeats forever", () => {
  recordProviderAuthFailure({
    companyId,
    reason: "Model provider returned 401 for agy/gemini-3.5-flash-lite: authentication expired",
  });
  const health = getProviderHealth(companyId);
  assert.equal(health.needsAttention, true);
  assert.equal(health.coolingDown, false);
  assert.equal(health.cooldownUntil, null);
  assert.match(health.attentionReason ?? "", /authentication expired/);
  assert.match(health.lastOutageReason ?? "", /agy\/gemini-3\.5-flash-lite/);
});

test("choosing a gateway model releases the hold and is used next", () => {
  setProviderModel({ companyId, model: "codex/gpt-6.2-sol" });
  assert.equal(getProviderModel(companyId), "codex/gpt-6.2-sol");
  const health = getProviderHealth(companyId);
  assert.equal(health.needsAttention, false);
  assert.equal(health.coolingDown, false);
  assert.equal(health.model, "codex/gpt-6.2-sol");
});

test("the catalogue lists chat providers and leaves out image, speech and embedding routes", () => {
  const providers = groupGatewayModels([
    "auto/best-coding",
    "codex/gpt-6.2-sol",
    "cx/gpt-6.2-sol",
    "gemini/gemini-3.5-flash-lite",
    "gemini/gemini-embedding-2",
    "gemini/gemini-3-pro-image-preview",
    "openrouter/openai/whisper-large-v3",
    "openrouter/nvidia/nemotron-3.5-lightning:free",
    "zai/glm-5.3",
    "aihorde/Dreamshaper",
    "local3b",
  ]);

  assert.deepEqual(
    providers.map((provider) => provider.id),
    ["auto", "codex", "cx", "gemini", "openrouter", "zai"],
  );
  const gemini = providers.find((provider) => provider.id === "gemini")!;
  assert.deepEqual(gemini.models, ["gemini/gemini-3.5-flash-lite"]);
  assert.equal(providers.find((provider) => provider.id === "codex")!.label, "Codex (direct)");
  assert.equal(providers.find((provider) => provider.id === "cx")!.label, "Codex");
  assert.equal(providers.find((provider) => provider.id === "zai")!.label, "Z.ai");
});

test("a chosen model stays listed even when the filter would hide it", () => {
  const providers = groupGatewayModels(["gemini/gemini-2.5-flash"], "gemini/gemini-3.5-flash-lite");
  assert.deepEqual(providers[0].models, ["gemini/gemini-3.5-flash-lite", "gemini/gemini-2.5-flash"]);
});
