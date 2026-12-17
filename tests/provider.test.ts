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
import { classifyModelStatus, liveCandidates, orderDispatchModels, splitProvidersByHealth } from "../src/lib/engine/model-status";
import type { ModelHealth } from "../src/lib/engine/model-status";
import { getStoredModelHealth, recordModelHealth } from "../src/lib/engine/model-health";
import { purposeForWork, rankModelsForPurpose } from "../src/lib/engine/model-select";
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

test("dispatch skips a freshly dead route, and keeps every route rather than run none", () => {
  const now = Date.parse("2026-12-07T18:00:00Z");
  const health: Record<string, ModelHealth> = {
    "codex/a": checked("codex/a", "dead", "not available in the active live catalog"),
    "codex/b": checked("codex/b", "busy", "quota"),
    "codex/c": checked("codex/c", "dead", "not available in the active live catalog"),
    "codex/d": checked("codex/d", "unavailable", "bridge is not configured"),
  };
  // codex/c's answer is an hour old, past the ten-minute window, so it may be back.
  health["codex/c"] = { ...health["codex/c"], at: "2026-12-07T17:00:00Z" };
  const ttl = 10 * 60 * 1000;

  assert.deepEqual(orderDispatchModels(["codex/a", "codex/b", "codex/c"], health, ttl, now), [
    "codex/b",
    "codex/c",
  ]);
  // A quota answer keeps its turn: the window resets on its own.
  assert.deepEqual(orderDispatchModels(["codex/b", "nodead/route"], health, ttl, now), ["codex/b", "nodead/route"]);
  // If every route is gone, dispatch still tries them so the gateway's answer is seen.
  assert.deepEqual(orderDispatchModels(["codex/a", "codex/d"], health, ttl, now), ["codex/a", "codex/d"]);
  // Without any recorded answer nothing is skipped.
  assert.deepEqual(orderDispatchModels(["codex/a", "codex/b"], {}, ttl, now), ["codex/a", "codex/b"]);
});

test("a live gateway recheck picks the first ready route and skips routes already tried", () => {
  const providers = [
    { id: "auto", label: "Auto", models: ["auto/gemini"] },
    { id: "groq", label: "Groq", models: ["groq/openai/gpt-oss-20b", "groq/qwen/qwen3.8-27b"] },
    { id: "zai", label: "Z.ai", models: ["zai/glm-4.7-flash"] },
  ];
  const health: Record<string, ModelHealth> = {
    "auto/gemini": checked("auto/gemini", "live"),
    "groq/openai/gpt-oss-20b": checked("groq/openai/gpt-oss-20b", "live"),
    "groq/qwen/qwen3.8-27b": checked("groq/qwen/qwen3.8-27b", "busy", "quota"),
    "zai/glm-4.7-flash": checked("zai/glm-4.7-flash", "blocked", "credits exhausted"),
  };
  assert.deepEqual(liveCandidates(providers, health), ["auto/gemini", "groq/openai/gpt-oss-20b"]);
  assert.deepEqual(liveCandidates(providers, health, ["auto/gemini"]), ["groq/openai/gpt-oss-20b"]);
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

test("model selection prefers the gateway's pro auto route and puts free routes last", () => {
  const ranked = rankModelsForPurpose(
    [
      "auto/best-free",
      "auto/best-coding",
      "auto/pro-chat",
      "auto/pro-coding",
      "gemini/gemini-4",
    ],
    "coding",
  );
  assert.equal(ranked[0], "auto/pro-coding");
  assert.equal(ranked[1], "auto/pro-chat");
  assert.ok(ranked.indexOf("auto/best-free") > ranked.indexOf("auto/best-coding"));
  assert.equal(ranked[ranked.length - 1], "auto/best-free");
});

test("browser and build work chooses coding, other writing chooses chat", () => {
  assert.equal(
    purposeForWork({ title: "React redesign", description: "Build and preview the site", allowedTools: ["browser.session"] }),
    "coding",
  );
  assert.equal(purposeForWork({ title: "Write a short memo", description: "Summarize the week" }), "chat");
});
