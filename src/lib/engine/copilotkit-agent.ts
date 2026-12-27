import { randomUUID } from "node:crypto";
import { Observable, type Subscriber } from "rxjs";
import { AbstractAgent } from "@ag-ui/client";
import { EventType, type BaseEvent, type Message, type RunAgentInput, type Tool } from "@ag-ui/core";
import { getConfig } from "@/lib/config";
import { getCompanyBySlug, listCompanies } from "@/lib/domain/repo";
import { callModel, type ChatMessage } from "@/lib/engine/adapters/llm";
import { askOpenMausController, type OpenMausChatResult } from "@/lib/integrations/openmaus/chat";
import { openMausRootStatus } from "@/lib/integrations/openmaus/controller";

export interface OpenCompanyAgentDeps {
  askOpenMaus?: (text: string) => Promise<OpenMausChatResult>;
  callModel?: typeof callModel;
}

const SYSTEM_PROMPT =
  "You are the OPENco. owner console assistant. OpenCompany is the company backend and authority. " +
  "Use the provided tools to submit briefs, decide requests, stop the company, talk to OpenMaus bots, " +
  "read replies aloud, or open desktops. Never claim an action succeeded unless the backend returned a success response.";

function resolveCompanyId(): string {
  const config = getConfig();
  const bySlug = getCompanyBySlug(config.companySlug);
  if (bySlug) return bySlug.id;
  const first = listCompanies()[0];
  if (!first) throw new Error("No company is seeded yet.");
  return first.id;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

function toChatMessages(messages: Message[]): ChatMessage[] {
  const result: ChatMessage[] = [];
  for (const message of messages) {
    const text = contentText(message.content);
    if (message.role === "user") {
      result.push({ role: "user", content: text });
    } else if (message.role === "assistant") {
      const calls = (message.toolCalls ?? []).map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.function.name, arguments: call.function.arguments },
      }));
      result.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
    } else if (message.role === "tool") {
      result.push({ role: "tool", content: text, tool_call_id: message.toolCallId });
    } else if (message.role === "system" || message.role === "developer") {
      result.push({ role: "system", content: text });
    }
  }
  return result;
}

function toOpenAITools(tools: Tool[]): Record<string, unknown>[] {
  return tools.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.parameters ?? { type: "object", properties: {} } },
  }));
}

function latestUserText(messages: Message[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "user") {
      const text = contentText(message.content).trim();
      if (text) return text;
    }
  }
  return "";
}

/**
 * The OpenCompany owner chat as an AG-UI agent for the CopilotKit Intelligence
 * runtime. It keeps the same route as before: the OpenMaus root controller is
 * asked first, and the live gateway model selection answers when OpenMaus is
 * unavailable or busy. Intelligence owns the durable thread, runs and memory.
 */
export class OpenCompanyAgent extends AbstractAgent {
  constructor(
    agentId = "opencompany",
    private readonly deps: OpenCompanyAgentDeps = {},
  ) {
    super({ agentId, description: "OPENco. owner assistant: OpenMaus root controller with the OpenCompany model gateway fallback." });
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      void this.execute(input, subscriber);
    });
  }

  private emitText(subscriber: Subscriber<BaseEvent>, content: string): void {
    const messageId = randomUUID();
    subscriber.next({ type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" } as BaseEvent);
    subscriber.next({ type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: content } as BaseEvent);
    subscriber.next({ type: EventType.TEXT_MESSAGE_END, messageId } as BaseEvent);
  }

  private async execute(input: RunAgentInput, subscriber: Subscriber<BaseEvent>): Promise<void> {
    const { threadId, runId } = input;
    subscriber.next({ type: EventType.RUN_STARTED, threadId, runId } as BaseEvent);
    try {
      const companyId = resolveCompanyId();
      const messages = input.messages ?? [];
      const userText = latestUserText(messages);
      const askOpenMaus =
        this.deps.askOpenMaus ?? ((text: string) => askOpenMausController({ companyId, text }));
      const callModelImpl = this.deps.callModel ?? callModel;

      if (userText) {
        const openMaus = await askOpenMaus(userText);
        if (openMaus.reply) {
          this.emitText(subscriber, openMaus.reply);
          subscriber.next({ type: EventType.RUN_FINISHED, threadId, runId } as BaseEvent);
          subscriber.complete();
          return;
        }
        if (openMaus.attempted && openMaus.timedOut) {
          this.emitText(subscriber, "Dean received your message but is still working on it. Check Activity for the result.");
          subscriber.next({ type: EventType.RUN_FINISHED, threadId, runId } as BaseEvent);
          subscriber.complete();
          return;
        }
      }

      const chatMessages = toChatMessages(messages);
      const controller = openMausRootStatus(companyId);
      const system = controller.name ? SYSTEM_PROMPT.replace("OpenCompany", `OpenCompany (root controller: ${controller.name})`) : SYSTEM_PROMPT;
      chatMessages.unshift({ role: "system", content: system });
      const response = await callModelImpl(chatMessages, toOpenAITools(input.tools ?? []), AbortSignal.timeout(120_000), companyId);
      const content = response.message.content?.trim();
      const messageId = randomUUID();
      if (content) {
        subscriber.next({ type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" } as BaseEvent);
        subscriber.next({ type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: content } as BaseEvent);
        subscriber.next({ type: EventType.TEXT_MESSAGE_END, messageId } as BaseEvent);
      }
      for (const call of response.message.tool_calls ?? []) {
        subscriber.next({ type: EventType.TOOL_CALL_START, toolCallId: call.id, toolCallName: call.function.name, parentMessageId: messageId } as BaseEvent);
        subscriber.next({ type: EventType.TOOL_CALL_ARGS, toolCallId: call.id, delta: call.function.arguments } as BaseEvent);
        subscriber.next({ type: EventType.TOOL_CALL_END, toolCallId: call.id } as BaseEvent);
      }
      if (!content && !(response.message.tool_calls ?? []).length) {
        this.emitText(subscriber, "I did not receive a response from the AI backend.");
      }
      subscriber.next({ type: EventType.RUN_FINISHED, threadId, runId } as BaseEvent);
      subscriber.complete();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      subscriber.next({ type: EventType.RUN_ERROR, message: `The AI backend could not answer: ${message}` } as BaseEvent);
      subscriber.complete();
    }
  }
}
