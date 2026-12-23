import type { Task } from "@/lib/domain/types";

/**
 * An AthenIQ operations task acts on the institute through the AthenIQ bridge;
 * its output is the verified institute state, not a file in an employee
 * workspace. The `AthenIQ:` title prefix marks that class of task.
 */
export function isAtheniqTask(task: Pick<Task, "title">): boolean {
  return /^\s*AthenIQ\b/i.test(task.title);
}
