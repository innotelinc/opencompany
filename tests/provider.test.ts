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
import { classifyModelStatus, splitProvidersByHealth } from "../src/lib/engine/model-status";
import type { ModelHealth } from "../src/lib/engine/model-status";
import { getStoredModelHealth, recordModelHealth } from "../src/lib/engine/model-health";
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

const checked = (model: string, status: ModelHealth["status"], detail = ""): ModelHealth => ({
  model,
  status,
  at: new Date().toISOString(),
  detail,
});

test("a route the gateway says is gone is dropped, while quota and credits stay listed", () => {
  const providers = groupGatewayModels(
    [
      "codex/gpt-6.2-sol",
      "gemini/gemini-4-neon",
      "gemini/gemini-3-pro",
      "dva/glm-5",
      "cf/@cf/zai-org/glm-4.7-flash",
    ],
    "gemini/gemini-4-neon",
  );
  const health: Record<string, ModelHealth> = {
    "codex/gpt-6.2-sol": checked("codex/gpt-6.2-sol", "busy", "all accounts reached quota"),
    "gemini/gemini-3-pro": checked("gemini/gemini-3-pro", "dead", "not available in the active live catalog"),
    "dva/glm-5": checked("dva/glm-5", "unavailable", "Devin agentic bridge is not configured"),
  };

  const { visible, hidden } = splitProvidersByHealth(providers, health, "gemini/gemini-4-neon");
  const ids = visible.map((provider) => provider.id);

  // A quota answer comes back on its own, so the route stays.
  assert.ok(ids.includes("codex"));
  // An unconfigured bridge is never going to answer by itself.
  assert.equal(ids.includes("dva"), false);
  assert.deepEqual(hidden.map((entry) => entry.id), ["dva"]);
  assert.match(hidden[0].reason, /not configured/);
  // The dead sibling is gone; the selected route stays so the select is never blank.
  assert.deepEqual(visible.find((provider) => provider.id === "gemini")!.models, ["gemini/gemini-4-neon"]);
  // An unchecked provider is offered as-is.
  assert.deepEqual(visible.find((provider) => provider.id === "cf")!.models, ["cf/@cf/zai-org/glm-4.7-flash"]);
});

test("a provider whose every checked route failed is dropped, unchecked siblings or not", () => {
  const providers = groupGatewayModels(["dva/a", "dva/b", "dva/c", "dva/d", "codex/x"]);
  const health: Record<string, ModelHealth> = {
    "dva/a": checked("dva/a", "unavailable", "Devin agentic bridge is not configured"),
    "dva/b": checked("dva/b", "unavailable", "Devin agentic bridge is not configured"),
    "dva/c": checked("dva/c", "unavailable", "Devin agentic bridge is not configured"),
  };
  const { visible, hidden } = splitProvidersByHealth(providers, health);
  assert.deepEqual(hidden.map((entry) => entry.id), ["dva"]);
  assert.deepEqual(visible.map((provider) => provider.id), ["codex"]);
  // An unchecked provider is still offered.
  assert.equal(visible[0].label, "Codex (direct)");
});

test("the gateway's answer decides what a route is", () => {
  assert.equal(classifyModelStatus(200), "live");
  assert.equal(classifyModelStatus(404), "dead");
  assert.equal(classifyModelStatus(401), "blocked");
  assert.equal(classifyModelStatus(402), "blocked");
  assert.equal(classifyModelStatus(429), "busy");
  assert.equal(classifyModelStatus(503), "unavailable");
  assert.equal(classifyModelStatus(500), "error");
});

test("a check result is kept with the company for the next page load", () => {
  recordModelHealth(companyId, [checked("codex/gpt-6.2-sol", "busy", "quota")]);
  assert.equal(getStoredModelHealth(companyId)["codex/gpt-6.2-sol"].status, "busy");
});
