/**
 * Date-only and deterministic AI attention window utilities (Product §21.7, Tech §28.2).
 * Task Start/Due dates are date-only (YYYY-MM-DD) compared against the viewer's
 * current local calendar date — never converted to artificial 00:00/23:59 UTC instants.
 */

export type CalendarDateString = `${number}-${string}-${string}`;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseCalendarDate(value: string): CalendarDateString {
  const match = DATE_PATTERN.exec(value);
  if (!match) {
    throw new Error(`Invalid date-only value: ${value}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new Error(`Calendar date out of range: ${value}`);
  }
  return value as CalendarDateString;
}

export function addCalendarDays(date: CalendarDateString, days: number): CalendarDateString {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = String(dt.getUTCFullYear()).padStart(4, '0');
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}` as CalendarDateString;
}

export function compareCalendarDates(a: CalendarDateString, b: CalendarDateString): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface DeterministicAttentionTaskInput {
  readonly taskId: string;
  readonly projectId: string | null;
  readonly status: 'not_started' | 'in_progress' | 'done' | 'cancelled';
  readonly isTrashed: boolean;
  readonly dueDate: CalendarDateString | null;
  readonly directAssigneeAccountIds: readonly string[];
  readonly effectiveTeamAssigneeAccountIds: readonly string[];
}

export interface AttentionEvaluationResult {
  readonly viewerLocalToday: CalendarDateString;
  readonly sevenDayHorizonEnd: CalendarDateString;
  readonly overdueAssignedTaskIds: readonly string[];
  readonly dueTodayOrNextSevenDaysAssignedTaskIds: readonly string[];
  readonly unassignedActiveProjectTaskIds: readonly string[];
}

/**
 * Rule-based What Needs Attention? selector (Product §21.7, UX §42.4):
 * - Excludes Done, Cancelled, and trashed Tasks.
 * - Deduplicates direct + Team assignment overlap.
 * - Unassigned active Tasks included ONLY when Project-scoped and viewer can act on assignment.
 */
export function evaluateDeterministicTaskAttention(params: {
  readonly viewerAccountId: string;
  readonly viewerLocalToday: CalendarDateString;
  readonly projectScopeId: string | null;
  readonly viewerCanAssignInScopedProject: boolean;
  readonly tasks: readonly DeterministicAttentionTaskInput[];
}): AttentionEvaluationResult {
  const sevenDayHorizonEnd = addCalendarDays(params.viewerLocalToday, 7);
  const overdueAssignedTaskIds: string[] = [];
  const dueTodayOrNextSevenDaysAssignedTaskIds: string[] = [];
  const unassignedActiveProjectTaskIds: string[] = [];

  for (const task of params.tasks) {
    if (task.isTrashed || task.status === 'done' || task.status === 'cancelled') {
      continue;
    }

    const isAssigned =
      task.directAssigneeAccountIds.includes(params.viewerAccountId) ||
      task.effectiveTeamAssigneeAccountIds.includes(params.viewerAccountId);

    const hasAnyAssignee =
      task.directAssigneeAccountIds.length > 0 ||
      task.effectiveTeamAssigneeAccountIds.length > 0;

    if (isAssigned && task.dueDate) {
      if (compareCalendarDates(task.dueDate, params.viewerLocalToday) < 0) {
        overdueAssignedTaskIds.push(task.taskId);
      } else if (compareCalendarDates(task.dueDate, sevenDayHorizonEnd) <= 0) {
        dueTodayOrNextSevenDaysAssignedTaskIds.push(task.taskId);
      }
    }

    if (
      params.projectScopeId !== null &&
      params.viewerCanAssignInScopedProject &&
      task.projectId === params.projectScopeId &&
      !hasAnyAssignee
    ) {
      unassignedActiveProjectTaskIds.push(task.taskId);
    }
  }

  return {
    viewerLocalToday: params.viewerLocalToday,
    sevenDayHorizonEnd,
    overdueAssignedTaskIds,
    dueTodayOrNextSevenDaysAssignedTaskIds,
    unassignedActiveProjectTaskIds,
  };
}
