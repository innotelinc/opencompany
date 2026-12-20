import { getDb } from "@/lib/db";
import {
  listDecisions,
  listDeliverables,
  listEmployees,
  listGoals,
  listKnowledge,
  listProjects,
  listTasks,
} from "@/lib/domain/repo";

export interface SearchHit {
  id: string;
  title: string;
  detail: string;
  href: string;
  badge?: string;
}

export interface SearchGroup {
  key: string;
  label: string;
  total: number;
  hits: SearchHit[];
}

export interface CompanySearchResults {
  query: string;
  total: number;
  groups: SearchGroup[];
  /** Set when the query is too short to search. */
  hint: string | null;
}

const MAX_PER_GROUP = 8;
const MIN_QUERY_LENGTH = 2;
const MAX_QUERY_LENGTH = 120;

function matches(fields: Array<string | null | undefined>, needle: string): boolean {
  const lower = needle.toLowerCase();
  return fields.some((field) => (field ?? "").toLowerCase().includes(lower));
}

function likePattern(needle: string): string {
  const escaped = needle.replace(/[\\%_]/g, (character) => `\\${character}`);
  return `%${escaped}%`;
}

function group(key: string, label: string, all: SearchHit[]): SearchGroup {
  return { key, label, total: all.length, hits: all.slice(0, MAX_PER_GROUP) };
}

/**
 * Search the company's own records by one text term. Every query is scoped to
 * the company id; results carry the page and anchor where the record lives.
 * A query shorter than two characters returns a hint instead of everything.
 */
export function searchCompany(companyId: string, rawQuery: string): CompanySearchResults {
  const query = rawQuery.trim().slice(0, MAX_QUERY_LENGTH);
  if (query.length < MIN_QUERY_LENGTH) {
    return {
      query,
      total: 0,
      groups: [],
      hint: `Type at least ${MIN_QUERY_LENGTH} characters to search.`,
    };
  }

  const employeeName = new Map(listEmployees(companyId).map((employee) => [employee.id, employee.name]));

  const taskHits: SearchHit[] = listTasks(companyId)
    .filter((task) => matches([task.title, task.description, task.acceptanceCriteria.join(" "), task.status], query))
    .map((task) => ({
      id: task.id,
      title: task.title,
      detail: `${task.kind} · ${task.status.replace(/_/g, " ")}${task.assigneeId && employeeName.get(task.assigneeId) ? ` · ${employeeName.get(task.assigneeId)}` : ""}`,
      href: task.projectId ? `/projects/${task.projectId}` : "/organization",
      badge: task.status.replace(/_/g, " "),
    }));

  const goalHits: SearchHit[] = listGoals(companyId)
    .filter((goal) => matches([goal.title, goal.description, goal.status], query))
    .map((goal) => ({
      id: goal.id,
      title: goal.title,
      detail: `${goal.status} · ${goal.budgetCents}¢ budget`,
      href: "/organization#goals",
      badge: goal.status,
    }));

  const projectHits: SearchHit[] = listProjects(companyId)
    .filter((project) => matches([project.name, project.description, project.status], query))
    .map((project) => ({
      id: project.id,
      title: project.name,
      detail: `${project.status} · project`,
      href: `/projects/${project.id}`,
      badge: project.status,
    }));

  const deliverableHits: SearchHit[] = listDeliverables(companyId)
    .filter((deliverable) => matches([deliverable.name, deliverable.kind, deliverable.status], query))
    .map((deliverable) => ({
      id: deliverable.id,
      title: deliverable.name,
      detail: `${deliverable.kind} · ${deliverable.status} · v${deliverable.currentVersion}`,
      href: `/deliverables#deliverable-${deliverable.id}`,
      badge: deliverable.status,
    }));

  const knowledgeHits: SearchHit[] = listKnowledge(companyId)
    .filter((doc) => matches([doc.title, doc.body, doc.kind, doc.accessScope], query))
    .map((doc) => ({
      id: doc.id,
      title: doc.title,
      detail: `${doc.accessScope} · ${doc.kind} · v${doc.version}`,
      href: `/knowledge#doc-${doc.id}`,
      badge: doc.accessScope,
    }));

  const decisionHits: SearchHit[] = listDecisions(companyId)
    .filter((decision) =>
      matches([decision.title, decision.businessReason, decision.kind, decision.status, decision.resolutionNote], query),
    )
    .map((decision) => ({
      id: decision.id,
      title: decision.title,
      detail: `${decision.kind.replace(/_/g, " ")} · ${decision.status.replace(/_/g, " ")}`,
      href: "/decisions",
      badge: decision.status.replace(/_/g, " "),
    }));

  const peopleHits: SearchHit[] = listEmployees(companyId)
    .filter((employee) => matches([employee.name, employee.title, employee.roleInstructions], query))
    .map((employee) => ({
      id: employee.id,
      title: employee.name,
      detail: `${employee.title} · ${employee.status}`,
      href: `/computers/${employee.id}`,
      badge: employee.status,
    }));

  const db = getDb();
  const pattern = likePattern(query);
  const activityRows = db
    .prepare(
      `SELECT id, type, summary, created_at FROM activity_events
        WHERE company_id = ? AND (summary LIKE ? ESCAPE '\\' OR type LIKE ? ESCAPE '\\')
        ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(companyId, pattern, pattern, MAX_PER_GROUP) as any[];
  const activityTotal = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM activity_events
          WHERE company_id = ? AND (summary LIKE ? ESCAPE '\\' OR type LIKE ? ESCAPE '\\')`,
      )
      .get(companyId, pattern, pattern) as { n: number }
  ).n;
  const activityHits: SearchHit[] = activityRows.map((row: any) => ({
    id: row.id,
    title: row.summary,
    detail: `${row.type} · ${String(row.created_at).slice(0, 10)}`,
    href: "/admin#audit",
    badge: "audit",
  }));

  const groups: SearchGroup[] = [
    group("tasks", "Tasks", taskHits),
    group("goals", "Goals", goalHits),
    group("projects", "Projects", projectHits),
    group("deliverables", "Deliverables", deliverableHits),
    group("knowledge", "Knowledge", knowledgeHits),
    group("decisions", "Decisions", decisionHits),
    group("people", "People", peopleHits),
    {
      key: "activity",
      label: "Audit trail",
      total: activityTotal,
      hits: activityHits,
    },
  ].filter((section) => section.total > 0);

  return {
    query,
    total: groups.reduce((sum, section) => sum + section.total, 0),
    groups,
    hint: groups.length === 0 ? `No records match “${query}”.` : null,
  };
}
