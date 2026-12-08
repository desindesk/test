import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';

export interface TaskOffboardingImpactPreview {
  readonly soleAssigneeBecomingUnassignedCount: number;
  readonly multiAssigneeRemainingCount: number;
  readonly teamDynamicRecalculatedCount: number;
}

export interface TaskOffboardingReconciliationResult {
  readonly unassignedTaskIds: readonly string[];
  readonly preservedMultiAssigneeTaskIds: readonly string[];
  readonly teamRecalculatedTaskIds: readonly string[];
}

export interface ScheduleOffboardingImpactPreview {
  readonly futureItemsFlaggedForReviewCount: number;
}

export interface ScheduleOffboardingReconciliationResult {
  readonly flaggedScheduledItemIds: readonly string[];
  readonly externalInvitationsUntouched: true;
}

/**
 * Typed integration contract for the future Tasks domain (Product §6.1.2, §6.2; Tech §21.1).
 * Implemented by TasksModule in its dedicated phase; tested with isolated contract fixtures in Phase 02.
 */
export interface TaskOffboardingContractPort {
  previewMemberOffboardingInTx(
    client: PoolClient,
    params: { readonly orgId: string; readonly membershipId: string },
  ): Promise<TaskOffboardingImpactPreview>;
  reconcileMemberOffboardingInTx(
    client: PoolClient,
    params: { readonly orgId: string; readonly membershipId: string; readonly nextGeneration: number },
  ): Promise<TaskOffboardingReconciliationResult>;
  previewTeamChangeImpactInTx(
    client: PoolClient,
    params: { readonly orgId: string; readonly teamId: string },
  ): Promise<{ readonly affectedTeamTaskCount: number }>;
  handleTeamArchivedInTx(
    client: PoolClient,
    params: { readonly orgId: string; readonly teamId: string },
  ): Promise<{ readonly affectedTeamTaskCount: number }>;
}

/**
 * Typed integration contract for the future Schedule & Meetings domain (Product §6.1.2, §6.2; Tech §21.1).
 * Guarantees zero silent Meeting cancellation, date/organiser change, or external invite resend/cancel.
 */
export interface ScheduleOffboardingContractPort {
  previewMemberOffboardingInTx(
    client: PoolClient,
    params: { readonly orgId: string; readonly membershipId: string },
  ): Promise<ScheduleOffboardingImpactPreview>;
  reconcileMemberOffboardingInTx(
    client: PoolClient,
    params: { readonly orgId: string; readonly membershipId: string; readonly nextGeneration: number },
  ): Promise<ScheduleOffboardingReconciliationResult>;
  previewTeamChangeImpactInTx(
    client: PoolClient,
    params: { readonly orgId: string; readonly teamId: string },
  ): Promise<{ readonly affectedFutureScheduleCount: number }>;
  handleTeamArchivedInTx(
    client: PoolClient,
    params: { readonly orgId: string; readonly teamId: string },
  ): Promise<{ readonly affectedFutureScheduleCount: number }>;
}

export const TASK_OFFBOARDING_CONTRACT_PORT = Symbol('CWOS_TASK_OFFBOARDING_CONTRACT_PORT');
export const SCHEDULE_OFFBOARDING_CONTRACT_PORT = Symbol('CWOS_SCHEDULE_OFFBOARDING_CONTRACT_PORT');

@Injectable()
export class UnboundTaskOffboardingContractAdapter implements TaskOffboardingContractPort {
  public async previewMemberOffboardingInTx(): Promise<TaskOffboardingImpactPreview> {
    return {
      soleAssigneeBecomingUnassignedCount: 0,
      multiAssigneeRemainingCount: 0,
      teamDynamicRecalculatedCount: 0,
    };
  }
  public async reconcileMemberOffboardingInTx(): Promise<TaskOffboardingReconciliationResult> {
    return {
      unassignedTaskIds: [],
      preservedMultiAssigneeTaskIds: [],
      teamRecalculatedTaskIds: [],
    };
  }
  public async previewTeamChangeImpactInTx() {
    return { affectedTeamTaskCount: 0 };
  }
  public async handleTeamArchivedInTx() {
    return { affectedTeamTaskCount: 0 };
  }
}

@Injectable()
export class UnboundScheduleOffboardingContractAdapter implements ScheduleOffboardingContractPort {
  public async previewMemberOffboardingInTx(): Promise<ScheduleOffboardingImpactPreview> {
    return { futureItemsFlaggedForReviewCount: 0 };
  }
  public async reconcileMemberOffboardingInTx(): Promise<ScheduleOffboardingReconciliationResult> {
    return {
      flaggedScheduledItemIds: [],
      externalInvitationsUntouched: true,
    };
  }
  public async previewTeamChangeImpactInTx() {
    return { affectedFutureScheduleCount: 0 };
  }
  public async handleTeamArchivedInTx() {
    return { affectedFutureScheduleCount: 0 };
  }
}
