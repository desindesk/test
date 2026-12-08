import { describe, expect, it } from 'vitest';
import { evaluateDeterministicTaskAttention } from '@cwos/domain';
import { canonicalJsonStringify, computeCanonicalPayloadDigest } from '@cwos/sync-contracts';

describe('Date-only AI Attention & Canonical Sync Digest', () => {
  it('computes deterministic overdue, 7-day window, and Project-scoped unassigned Tasks with Team dedupe', () => {
    const res = evaluateDeterministicTaskAttention({
      viewerAccountId: 'acc-1',
      viewerLocalToday: '2026-11-17',
      projectScopeId: 'proj-a',
      viewerCanAssignInScopedProject: true,
      tasks: [
        {
          taskId: 't-overdue',
          projectId: 'proj-a',
          status: 'in_progress',
          isTrashed: false,
          dueDate: '2026-11-16',
          directAssigneeAccountIds: ['acc-1'],
          effectiveTeamAssigneeAccountIds: ['acc-1'],
        },
        {
          taskId: 't-7day',
          projectId: 'proj-a',
          status: 'not_started',
          isTrashed: false,
          dueDate: '2026-11-24',
          directAssigneeAccountIds: [],
          effectiveTeamAssigneeAccountIds: ['acc-1'],
        },
        {
          taskId: 't-day8-excluded',
          projectId: 'proj-a',
          status: 'not_started',
          isTrashed: false,
          dueDate: '2026-11-25',
          directAssigneeAccountIds: ['acc-1'],
          effectiveTeamAssigneeAccountIds: [],
        },
        {
          taskId: 't-done-excluded',
          projectId: 'proj-a',
          status: 'done',
          isTrashed: false,
          dueDate: '2026-11-10',
          directAssigneeAccountIds: ['acc-1'],
          effectiveTeamAssigneeAccountIds: [],
        },
        {
          taskId: 't-unassigned-proj-a',
          projectId: 'proj-a',
          status: 'not_started',
          isTrashed: false,
          dueDate: null,
          directAssigneeAccountIds: [],
          effectiveTeamAssigneeAccountIds: [],
        },
        {
          taskId: 't-unassigned-proj-b-excluded',
          projectId: 'proj-b',
          status: 'not_started',
          isTrashed: false,
          dueDate: null,
          directAssigneeAccountIds: [],
          effectiveTeamAssigneeAccountIds: [],
        },
      ],
    });

    expect(res.sevenDayHorizonEnd).toBe('2026-11-24');
    expect(res.overdueAssignedTaskIds).toEqual(['t-overdue']);
    expect(res.dueTodayOrNextSevenDaysAssignedTaskIds).toEqual(['t-7day']);
    expect(res.unassignedActiveProjectTaskIds).toEqual(['t-unassigned-proj-a']);
  });

  it('produces identical canonical SHA-256 digests regardless of object property insertion order', async () => {
    const a = { z: 1, a: { c: 'x', b: 'y' } };
    const b = { a: { b: 'y', c: 'x' }, z: 1 };
    expect(canonicalJsonStringify(a)).toBe(canonicalJsonStringify(b));
    expect(await computeCanonicalPayloadDigest(a)).toBe(await computeCanonicalPayloadDigest(b));
  });
});
