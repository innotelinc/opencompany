import type { Session } from "@/lib/session";
import { runControlAction, type ControlInput } from "@/lib/integrations/openmaus/control";
import { ATHENIQ_ACTIONS } from "@/lib/integrations/atheniq/client";

/**
 * Streamable-HTTP MCP server for OpenMausBot.
 *
 * Add `https://opencompany.innotel.site/api/mcp` as an MCP server in OpenMausBot
 * (Plugins → MCP servers → Add server → Connect to a URL), with the header
 * `Authorization: Bearer <OPENMAUS_CONTROL_TOKEN>`. Every bot given access to that
 * server can then inspect and change OPENco. through the tools below, including
 * host commands under the root controller grant.
 */
export interface McpTool {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

const actionProperty = (values: string[]) => ({ type: "string", enum: values });

export const OPENMAUS_MCP_TOOLS: McpTool[] = [
  {
    name: "opencompany_status",
    description:
      "Get the full OPENco. snapshot: company, worker, OpenMaus integration, counts, standing approval, policies and employees. Call this first.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "opencompany_list",
    description: "List records in OPENco.: employees, tasks, goals, decisions, deliverables, knowledge, routines or policies.",
    inputSchema: {
      type: "object",
      properties: {
        resource: actionProperty(["employees", "tasks", "goals", "decisions", "deliverables", "knowledge", "routines", "policies"]),
        status: { type: "string", description: "Optional decision status filter." },
        projectId: { type: "string", description: "Optional task project filter." },
      },
      required: ["resource"],
      additionalProperties: false,
    },
  },
  {
    name: "opencompany_submit_brief",
    description: "Submit an owner brief: saves the requirements as knowledge and asks the CEO to plan the work.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        brief: { type: "string" },
        requirements: { type: "string" },
        budgetCents: { type: "number" },
      },
      required: ["title", "brief", "requirements"],
      additionalProperties: false,
    },
  },
  {
    name: "opencompany_task",
    description: "Create, cancel, retry, reassign or complete a task in OPENco.",
    inputSchema: {
      type: "object",
      properties: {
        action: actionProperty(["create", "cancel", "retry", "reassign", "complete"]),
        taskId: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        acceptanceCriteria: { type: "string" },
        employeeId: { type: "string" },
        projectId: { type: "string" },
        reason: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "opencompany_goal",
    description: "List, create, update, complete or delete goals in OPENco.",
    inputSchema: {
      type: "object",
      properties: {
        action: actionProperty(["list", "create", "update", "complete", "delete"]),
        goalId: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        budgetCents: { type: "number" },
        status: actionProperty(["active", "paused", "completed", "cancelled"]),
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "opencompany_deliverable",
    description:
      "Read and act on deliverables: list them, get one deliverable's status and version pinning, accept (or re-accept) a deliverable whose latest version passed its checks, or pin a checked public-site version (or release the pin to serve the newest passing version).",
    inputSchema: {
      type: "object",
      properties: {
        action: actionProperty(["list", "get", "accept", "pin"]),
        deliverableId: { type: "string", description: "Deliverable id (get/accept/pin), or omit with name." },
        name: { type: "string", description: "Exact deliverable name for get/accept/pin." },
        versionId: { type: "string", description: "Version id to pin (public site); null releases the pin." },
        version: { type: "number", description: "Version number to pin (public site)." },
        latest: { type: "boolean", description: "Pin action: true returns the public site to the newest passing version." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "opencompany_decide",
    description: "Approve, reject or revise a pending decision, or approve every pending decision at once.",
    inputSchema: {
      type: "object",
      properties: {
        action: actionProperty(["approve", "reject", "revise", "approveAll"]),
        decisionId: { type: "string" },
        note: { type: "string" },
        actionDetails: { type: "object", description: "Optional exact action details that must match the proposal." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "opencompany_employee",
    description: "List, hire, update, pause, resume or fire employees in OPENco.",
    inputSchema: {
      type: "object",
      properties: {
        action: actionProperty(["list", "hire", "update", "pause", "resume", "fire"]),
        employeeId: { type: "string" },
        name: { type: "string" },
        title: { type: "string" },
        roleInstructions: { type: "string" },
        departmentId: { type: "string" },
        managerId: { type: "string" },
        backend: actionProperty(["deterministic", "llm", "openmaus"]),
        authority: actionProperty(["observe", "internal", "limited_external", "root"]),
        allowedTools: { type: "array", items: { type: "string" } },
        spendLimitCents: { type: "number" },
        concurrencyLimit: { type: "number" },
        reason: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "opencompany_autonomy",
    description: "Read, grant or revoke the owner's unlimited standing approval for decisions.",
    inputSchema: {
      type: "object",
      properties: {
        action: actionProperty(["get", "grant", "revoke"]),
        kinds: { type: "array", items: { type: "string" } },
        note: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "opencompany_computer",
    description: "Change an employee's computer autonomy (guarded, yolo, host_control), take control or release it.",
    inputSchema: {
      type: "object",
      properties: {
        action: actionProperty(["autonomy", "takeover", "release"]),
        employeeId: { type: "string" },
        mode: actionProperty(["guarded", "yolo", "host_control"]),
        reason: { type: "string" },
      },
      required: ["action", "employeeId"],
      additionalProperties: false,
    },
  },
  {
    name: "opencompany_policy",
    description: "List, set or remove company policies.",
    inputSchema: {
      type: "object",
      properties: {
        action: actionProperty(["list", "set", "remove"]),
        key: { type: "string" },
        value: {},
        description: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "opencompany_company",
    description: "Update the company profile, or halt and resume the company.",
    inputSchema: {
      type: "object",
      properties: {
        action: actionProperty(["update", "halt", "resume"]),
        name: { type: "string" },
        mission: { type: "string" },
        operatingPrinciples: { type: "string" },
        reason: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "opencompany_knowledge",
    description: "List, create, update or delete knowledge documents.",
    inputSchema: {
      type: "object",
      properties: {
        action: actionProperty(["list", "create", "update", "delete"]),
        docId: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        accessScope: actionProperty(["company", "department", "private"]),
        departmentId: { type: "string" },
        ownerEmployeeId: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "opencompany_routine",
    description:
      "List, create, pause, resume, run now or delete recurring routines assigned to an employee. Pause, resume, run_now and delete need the routine id.",
    inputSchema: {
      type: "object",
      properties: {
        action: actionProperty(["list", "create", "pause", "resume", "run_now", "delete"]),
        id: { type: "string", description: "Routine id for pause, resume, run_now and delete." },
        name: { type: "string" },
        instructions: { type: "string" },
        employeeId: { type: "string" },
        intervalMinutes: { type: "number" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "opencompany_atheniq",
    description: `Read or manage AthenIQ Institute through the atheniq-mcp bridge. action=status returns the whole institute snapshot (site, catalog, sync, courses, applications, students, enrollments). Any other action applies one allow-listed AthenIQ action using payload (or flat arguments): ${ATHENIQ_ACTIONS.join(", ")}. Use status first, then act, then status again to verify. course_delete and student_reset are destructive: use them only with clear evidence the task requires it.`,
    inputSchema: {
      type: "object",
      properties: {
        action: actionProperty(["status", ...ATHENIQ_ACTIONS]),
        payload: {
          type: "object",
          description:
            "Action arguments, for example {applicationId, decision, note} for application_decide; {code, status} for course_status; {enrollmentId, grade} for enrollment_complete; {studentId, courseCode} for student_register; {announcement, heroTitle, contactEmail, actor} for site_update.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "opencompany_root",
    description:
      "OpenMaus root access: ensure the root controller grant (root authority, host control, standing approvals), read its status, or run a shell command on the server as root. Commands run from the host root with the host environment; provider secrets are withheld.",
    inputSchema: {
      type: "object",
      properties: {
        action: actionProperty(["ensure", "status", "exec"]),
        command: { type: "string", description: "Shell command for action=exec." },
        timeoutMs: { type: "number" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "openmaus",
    description: "Talk to the OpenMausBot harness: health, list bots, or send a message to a bot.",
    inputSchema: {
      type: "object",
      properties: {
        action: actionProperty(["health", "bots", "send"]),
        botId: { type: "string" },
        text: { type: "string" },
        threadId: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "opencompany_control",
    description:
      "Call any OPENco. owner-level control action by its dotted name (for example tasks.create, policies.set, companies.update, decisions.approveAll).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "Dotted control action name." },
        input: { type: "object", description: "Action arguments." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
];

async function callTool(session: Session, name: string, args: ControlInput): Promise<Record<string, unknown>> {
  switch (name) {
    case "opencompany_status":
      return runControlAction(session, "status", args);
    case "opencompany_list": {
      const map: Record<string, string> = {
        employees: "employees.list",
        tasks: "tasks.list",
        goals: "goals.list",
        decisions: "decisions.list",
        deliverables: "deliverables.list",
        knowledge: "knowledge.list",
        routines: "routines.list",
        policies: "policies.list",
      };
      const action = map[String(args.resource ?? "")];
      if (!action) throw new Error("resource must be employees, tasks, goals, decisions, deliverables, knowledge, routines or policies.");
      return runControlAction(session, action, args);
    }
    case "opencompany_submit_brief":
      return runControlAction(session, "brief.submit", args);
    case "opencompany_task":
      return runControlAction(session, `tasks.${String(args.action)}`, args);
    case "opencompany_goal":
      return runControlAction(session, `goals.${String(args.action)}`, args);
    case "opencompany_deliverable":
      return runControlAction(session, `deliverables.${String(args.action)}`, args);
    case "opencompany_decide":
      return runControlAction(session, `decisions.${String(args.action)}`, args);
    case "opencompany_employee":
      return runControlAction(session, `employees.${String(args.action)}`, args);
    case "opencompany_autonomy":
      return runControlAction(session, `autonomy.${String(args.action)}`, args);
    case "opencompany_computer":
      return runControlAction(session, `computers.${String(args.action)}`, args);
    case "opencompany_policy":
      return runControlAction(session, `policies.${String(args.action)}`, args);
    case "opencompany_company":
      return runControlAction(session, `company.${String(args.action)}`, args);
    case "opencompany_knowledge":
      return runControlAction(session, `knowledge.${String(args.action)}`, args);
    case "opencompany_routine":
      return runControlAction(session, `routines.${String(args.action)}`, args);
    case "opencompany_atheniq": {
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (!action) throw new Error("action is required.");
      if (action === "status") {
        return runControlAction(session, "atheniq.status", {});
      }
      const payload: ControlInput =
        args.payload && typeof args.payload === "object" && !Array.isArray(args.payload)
          ? { ...(args.payload as ControlInput) }
          : {};
      for (const [key, value] of Object.entries(args)) {
        if (key === "action" || key === "payload") continue;
        if (!(key in payload)) payload[key] = value;
      }
      return runControlAction(session, "atheniq.act", { atheniqAction: action, payload });
    }
    case "opencompany_root":
      return runControlAction(session, `root.${String(args.action)}`, args);
    case "openmaus":
      return runControlAction(session, `openmaus.${String(args.action)}`, args);
    case "opencompany_control": {
      const action = typeof args.action === "string" ? args.action : "";
      if (!action) throw new Error("action is required.");
      const input = args.input && typeof args.input === "object" && !Array.isArray(args.input)
        ? (args.input as ControlInput)
        : {};
      return runControlAction(session, action, input);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const PROTOCOL_VERSION = "2025-06-18";

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/** Handle one JSON-RPC message. Returns null for notifications (no response). */
export async function handleMcpMessage(
  session: Session,
  message: unknown,
): Promise<Record<string, unknown> | null> {
  const request = (message ?? {}) as JsonRpcRequest;
  const id = request.id;
  const isNotification = request.method?.startsWith("notifications/");
  if (isNotification) return null;
  if (typeof request.method !== "string" || !request.method) {
    return { jsonrpc: "2.0", id: id ?? null, error: { code: -32600, message: "Invalid Request" } };
  }
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: id ?? null, result });

  switch (request.method) {
    case "initialize": {
      const requested = typeof request.params?.protocolVersion === "string" ? request.params.protocolVersion : PROTOCOL_VERSION;
      return reply({
        protocolVersion: requested,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "opencompany", version: "0.1.0" },
        instructions:
          "OPENco. is controlled by the OpenMaus root controller with owner-equivalent authority. Use opencompany_status first, then the tools to make changes. opencompany_root action=exec runs a host shell command as root.",
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: OPENMAUS_MCP_TOOLS });
    case "tools/call": {
      const name = typeof request.params?.name === "string" ? request.params.name : "";
      const args =
        request.params?.arguments && typeof request.params.arguments === "object" && !Array.isArray(request.params.arguments)
          ? (request.params.arguments as ControlInput)
          : {};
      if (!name) {
        return { jsonrpc: "2.0", id: id ?? null, error: { code: -32602, message: "Tool name is required." } };
      }
      try {
        const result = await callTool(session, name, args);
        return reply({
          content: [{ type: "text", text: JSON.stringify(result) }],
          isError: false,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return reply({
          content: [{ type: "text", text: `Error: ${detail}` }],
          isError: true,
        });
      }
    }
    case "resources/list":
      return reply({ resources: [] });
    case "prompts/list":
      return reply({ prompts: [] });
    default:
      return { jsonrpc: "2.0", id: id ?? null, error: { code: -32601, message: `Method not found: ${request.method}` } };
  }
}
