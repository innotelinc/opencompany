import { randomUUID } from "node:crypto";
import type {
  CopilotRuntimeChatCompletionRequest,
  CopilotRuntimeChatCompletionResponse,
  CopilotServiceAdapter,
} from "@copilotkit/runtime";
import { getConfig } from "@/lib/config";
import { callModel, type ChatMessage } from "@/lib/engine/adapters/llm";
import { askOpenMausController, type OpenMausChatResult } from "@/lib/integrations/openmaus/chat";
import { openMausRootStatus } from "@/lib/integrations/openmaus/controller";

type EventSourceCallback = Parameters<NonNullable<CopilotRuntimeChatCompletionRequest["eventSource"]["stream"]>>[0];
type EventStream = Parameters<EventSourceCallback>[0];

interface CopilotMessageLike {
  id?: string;
  role?: string;
  content?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  actionExecutionId?: string;
  result?: string;
  isTextMessage?: () => boolean;
  isActionExecutionMessage?: () => boolean;
  isResultMessage?: () => boolean;
}

function isText(message: CopilotMessageLike): boolean {
  return message.isTextMessage?.() ?? typeof message.content === "string";
}

function toChatMessage(message: CopilotMessageLike): ChatMessage | null {
  if (isText(message)) {
    const role = message.role === "system" || message.role === "assistant" ? message.role : "user";
    return { role, content: message.content ?? "" };
  }
  if (message.isActionExecutionMessage?.()) {
    return {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: message.id ?? randomUUID(),
          type: "function",
          function: {
            name: message.name ?? "",
            arguments: JSON.stringify(message.arguments ?? {}),
          },
        },
      ],
    };
  }
  if (message.isResultMessage?.()) {
    return {
      role: "tool",
      tool_call_id: message.actionExecutionId ?? "",
      content: message.result ?? "",
    };
  }
  return null;
}

function toOpenAITools(actions: CopilotRuntimeChatCompletionRequest["actions"]): Record<string, unknown>[] {
  return actions.map((action) => {
    let parameters: unknown = {};
    try {
      parameters = action.jsonSchema ? JSON.parse(action.jsonSchema) : {};
    } catch {
      parameters = {};
    }
    return {
      type: "function",
      function: {
        name: action.name,
        description: action.description,
        parameters,
      },
    };
  });
}

function latestUserText(messages: CopilotMessageLike[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isText(message) && message.role !== "system" && message.role !== "assistant") {
      return (message.content ?? "").trim();
    }
  }
  return "";
}

function sendText(eventStream$: EventStream, content: string, messageId = randomUUID()): void {
  eventStream$.sendTextMessageStart({ messageId });
  eventStream$.sendTextMessageContent({ messageId, content });
  eventStream$.sendTextMessageEnd({ messageId });
}

/**
 * CopilotKit runtime adapter for the owner console.
 *
 * The owner's message goes to the OpenMaus controller bot (Dean), which uses
 * the OpenCompany MCP tools and the same audit trail as the rest of the app.
 * When OpenMausBot is not available or the controller is busy, the fallback
 * calls the live gateway through callModel(), which uses the saved provider
 * model and rechecks the gateway catalogue when a route stops working.
 */
export class OpenCompanyChatAdapter implements CopilotServiceAdapter {
  readonly provider = "opencompany";
  readonly name = "OpenCompanyChatAdapter";

  constructor(
    private readonly companyId: string,
    private readonly deps: {
      askOpenMaus?: (text: string) => Promise<OpenMausChatResult>;
      callModel?: typeof callModel;
    } = {},
  ) {}

  get model(): string {
    const config = getConfig();
    return config.model;
  }

  async process(
    request: CopilotRuntimeChatCompletionRequest,
  ): Promise<CopilotRuntimeChatCompletionResponse> {
    const threadId = request.threadId ?? randomUUID();
    const messages = request.messages as unknown as CopilotMessageLike[];
    const tools = toOpenAITools(request.actions);
    const callModelImpl = this.deps.callModel ?? callModel;
    const askOpenMaus =
      this.deps.askOpenMaus ??
      ((text: string) => askOpenMausController({ companyId: this.companyId, text }));

    request.eventSource.stream(async (eventStream$) => {
      try {
        const userText = latestUserText(messages);
        if (userText) {
          const openMaus = await askOpenMaus(userText);
          if (openMaus.reply) {
            sendText(eventStream$, openMaus.reply);
            return;
          }
          if (openMaus.attempted && openMaus.timedOut) {
            sendText(
              eventStream$,
              "Dean received your message but is still working on it. Check Activity for the result.",
            );
            return;
          }
        }

        const chatMessages = messages.map(toChatMessage).filter((message): message is ChatMessage => Boolean(message));
        const controller = openMausRootStatus(this.companyId);
        chatMessages.unshift({
          role: "system",
          content:
            `You are the OPENco. owner console assistant. OpenCompany is the company backend and authority. ` +
            `${controller.name} is the OpenMaus root controller and can act through the OpenCompany MCP tools. ` +
            `Use the provided actions to submit briefs, decide requests, stop the company, talk to OpenMaus bots, read replies aloud, or open desktops. ` +
            `Never claim an action succeeded unless the backend returned a success response.`,
        });

        const response = await callModelImpl(
          chatMessages,
          tools,
          AbortSignal.timeout(120_000),
          this.companyId,
        );
        const content = response.message.content?.trim();
        if (content) sendText(eventStream$, content);
        for (const call of response.message.tool_calls ?? []) {
          eventStream$.sendActionExecutionStart({
            actionExecutionId: call.id,
            actionName: call.function.name,
            parentMessageId: randomUUID(),
          });
          eventStream$.sendActionExecutionArgs({
            actionExecutionId: call.id,
            args: call.function.arguments,
          });
          eventStream$.sendActionExecutionEnd({ actionExecutionId: call.id });
        }
        if (!content && !(response.message.tool_calls ?? []).length) {
          sendText(eventStream$, "I did not receive a response from the AI backend.");
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sendText(eventStream$, `The AI backend could not answer: ${message}`);
      } finally {
        eventStream$.complete();
      }
    });

    return { threadId };
  }
}
