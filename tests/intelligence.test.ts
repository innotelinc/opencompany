import "./helpers";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb } from "../src/lib/db";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";
import { OpenCompanyAgent } from "../src/lib/engine/copilotkit-agent";
import { intelligenceStatus } from "../src/lib/integrations/intelligence";

const companyId = seedCompany();

test.after(() => {
  closeDb();
  cleanup();
});

function runInput(text: string) {
  return {
    threadId: "thread-intel",
    runId: "run-intel",
    state: {},
    messages: [{ id: "u1", role: "user", content: text }],
    tools: [],
    context: [],
    forwardedProps: {},
  } as any;
}

function collect(agent: OpenCompanyAgent, text: string): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const events: any[] = [];
    agent.run(runInput(text)).subscribe({
      next: (event) => events.push(event),
      error: reject,
      complete: () => resolve(events),
    });
  });
}

test("intelligence status stays off until all three settings exist", () => {
  const saved = {
    url: process.env.INTELLIGENCE_API_URL,
    wsUrl: process.env.INTELLIGENCE_GATEWAY_WS_URL,
    key: process.env.CPK_INTELLIGENCE_API_KEY,
  };
  delete process.env.INTELLIGENCE_API_URL;
  delete process.env.INTELLIGENCE_GATEWAY_WS_URL;
  delete process.env.CPK_INTELLIGENCE_API_KEY;
  try {
    assert.equal(intelligenceStatus().configured, false);
    process.env.INTELLIGENCE_API_URL = "https://cpk.lab.innotel.us";
    process.env.INTELLIGENCE_GATEWAY_WS_URL = "wss://cpk-ws.lab.innotel.us";
    assert.equal(intelligenceStatus().configured, false);
    process.env.CPK_INTELLIGENCE_API_KEY = "cpk-local_test";
    const status = intelligenceStatus();
    assert.equal(status.configured, true);
    assert.equal(status.apiKeySet, true);
    assert.equal(status.agentId, "opencompany");
    assert.equal(JSON.stringify(status).includes("cpk-local_test"), false);
  } finally {
    if (saved.url === undefined) delete process.env.INTELLIGENCE_API_URL;
    else process.env.INTELLIGENCE_API_URL = saved.url;
    if (saved.wsUrl === undefined) delete process.env.INTELLIGENCE_GATEWAY_WS_URL;
    else process.env.INTELLIGENCE_GATEWAY_WS_URL = saved.wsUrl;
    if (saved.key === undefined) delete process.env.CPK_INTELLIGENCE_API_KEY;
    else process.env.CPK_INTELLIGENCE_API_KEY = saved.key;
  }
});

test("OpenCompany agent streams the OpenMaus reply as AG-UI events", async () => {
  const agent = new OpenCompanyAgent("opencompany", {
    askOpenMaus: async () => ({ attempted: true, reply: "Hello from Dean." }),
  });
  const events = await collect(agent, "hello");
  assert.deepEqual(
    events.map((event) => event.type),
    ["RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_FINISHED"],
  );
  assert.equal(events[2].delta, "Hello from Dean.");
  assert.equal(events[4].threadId, "thread-intel");
});

test("OpenCompany agent falls back to the model and emits tool calls", async () => {
  const agent = new OpenCompanyAgent("opencompany", {
    askOpenMaus: async () => ({ attempted: false, reply: null, reason: "not_configured" }),
    callModel: (async () => ({
      message: {
        content: null,
        tool_calls: [
          { id: "call-1", type: "function", function: { name: "stop_company", arguments: '{"reason":"test"}' } },
        ],
      },
    })) as any,
  });
  const events = await collect(agent, "stop the company");
  assert.deepEqual(
    events.map((event) => event.type),
    ["RUN_STARTED", "TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "RUN_FINISHED"],
  );
  assert.equal(events[1].toolCallName, "stop_company");
  assert.equal(events[2].delta, '{"reason":"test"}');
});

test("OpenCompany agent reports a model error as RUN_ERROR", async () => {
  const agent = new OpenCompanyAgent("opencompany", {
    askOpenMaus: async () => ({ attempted: false, reply: null, reason: "not_configured" }),
    callModel: (async () => {
      throw new Error("gateway down");
    }) as any,
  });
  const events = await collect(agent, "hello");
  assert.equal(events[0].type, "RUN_STARTED");
  assert.equal(events[1].type, "RUN_ERROR");
  assert.match(events[1].message, /gateway down/);
  assert.ok(companyId);
});
