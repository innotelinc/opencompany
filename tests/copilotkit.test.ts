import "./helpers";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb } from "../src/lib/db";
import { seedCompany } from "../scripts/seed";
import { cleanup } from "./helpers";
import { OpenCompanyChatAdapter } from "../src/lib/engine/copilotkit-adapter";
import { askOpenMausController } from "../src/lib/integrations/openmaus/chat";
import type { OpenMausClient, OpenMausMessage } from "../src/lib/integrations/openmaus/client";

const companyId = seedCompany();

test.after(() => {
  closeDb();
  cleanup();
});

function fakeRequest(text: string) {
  let streamCallback: ((stream: any) => Promise<void>) | null = null;
  const request = {
    threadId: "thread-test",
    messages: [
      {
        id: "m1",
        role: "user",
        content: text,
        isTextMessage: () => true,
        isActionExecutionMessage: () => false,
        isResultMessage: () => false,
      },
    ],
    actions: [],
    eventSource: {
      stream: async (callback: (stream: any) => Promise<void>) => {
        streamCallback = callback;
      },
    },
  } as any;
  return { request, getCallback: () => streamCallback };
}

function eventCollector() {
  const events: string[] = [];
  const stream = {
    sendTextMessageStart: () => events.push("text:start"),
    sendTextMessageContent: ({ content }: { content: string }) => events.push(`text:${content}`),
    sendTextMessageEnd: () => events.push("text:end"),
    sendActionExecutionStart: ({ actionName }: { actionName: string }) => events.push(`action:start:${actionName}`),
    sendActionExecutionArgs: ({ args }: { args: string }) => events.push(`action:args:${args}`),
    sendActionExecutionEnd: () => events.push("action:end"),
    complete: () => events.push("complete"),
  };
  return { events, stream };
}

test("OpenMaus controller chat reads the fresh bot reply", async () => {
  let messages: OpenMausMessage[] = [];
  const fakeClient = {
    bots: async () => [{ id: "bot-dean", name: "OpenMaus", busy: false }],
    createTask: async () => ({ threadId: "omb-thread-1" }),
    messages: async () => messages,
    sendMessage: async (_botId: string, text: string) => {
      messages = [
        ...messages,
        { id: "user-1", kind: "text", role: "user", text },
        { id: "bot-1", kind: "text", role: "bot", text: "Hello from Dean." },
      ];
      return { messageId: "user-1" };
    },
  } as unknown as OpenMausClient;

  const result = await askOpenMausController({
    companyId,
    text: "hello",
    client: fakeClient,
    timeoutMs: 200,
    pollMs: 1,
    sleep: async () => undefined,
  });
  assert.equal(result.attempted, true);
  assert.equal(result.reply, "Hello from Dean.");
});

test("CopilotKit chat uses the OpenMaus controller reply first", async () => {
  const { request, getCallback } = fakeRequest("hello");
  const { events, stream } = eventCollector();
  const adapter = new OpenCompanyChatAdapter(companyId, {
    askOpenMaus: async () => ({ attempted: true, reply: "Hello from Dean." }),
  });

  await adapter.process(request);
  await getCallback()!(stream);
  assert.deepEqual(events, ["text:start", "text:Hello from Dean.", "text:end", "complete"]);
});

test("CopilotKit chat falls back to the OpenCompany model and tool calls", async () => {
  const { request, getCallback } = fakeRequest("what is running?");
  const { events, stream } = eventCollector();
  const adapter = new OpenCompanyChatAdapter(companyId, {
    askOpenMaus: async () => ({ attempted: false, reply: null }),
    callModel: async () => ({
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call-1",
            function: { name: "ask_openmaus_bot", arguments: '{"botId":"bot-dean","text":"status"}' },
          },
        ],
      },
      usage: { tokensIn: 1, tokensOut: 1 },
    }),
  });

  await adapter.process(request);
  await getCallback()!(stream);
  assert.deepEqual(events, [
    "action:start:ask_openmaus_bot",
    'action:args:{"botId":"bot-dean","text":"status"}',
    "action:end",
    "complete",
  ]);
});
