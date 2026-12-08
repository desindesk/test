import { Body, Controller, Get, Inject, Injectable, Module, Param, Post, Put, UseGuards } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  DomainError,
  type ProjectAccessLevel,
  UuidSchema,
  evaluateEffectiveProjectAccess,
} from '@cwos/domain';
import {
  CreateProjectRequestSchema,
  type CreateProjectRequest,
  type ProjectSummaryDto,
  UpsertDirectProjectGrantRequestSchema,
  type UpsertDirectProjectGrantRequest,
  UpsertLinkedTeamProjectGrantRequestSchema,
  type UpsertLinkedTeamProjectGrantRequest,
} from '@cwos/api-contracts';
import { AuthCtx, type AuthenticatedRequestContext, SessionAuthGuard } from '../../common/auth-context.js';
import { ZodValidationPipe } from '../../common/zod-validation.pipe.js';
import { AuthorizationService } from '../policy-engine/authorization.service.js';
import { AuditJobsService } from '../audit-jobs/audit-jobs.module.js';

@Injectable()
export class ProjectsService {
  constructor(
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditJobsService) private readonly auditJobs: AuditJobsService,
  ) {}

  public async listAccessibleProjects(accountId: string): Promise<readonly ProjectSummaryDto[]> {
    return this.authz.withAuthorisedTx(accountId, async ({ client, actor, org }) => {
      const res = await client.query<{
        id: string;
        org_id: string;
        name: string;
        section_id: string | null;
        subsection_id: string | null;
        lifecycle: 'active' | 'archived' | 'trashed';
        row_revision: string;
        created_at: Date;
      }>(
        `SELECT id, org_id, name, section_id, subsection_id, lifecycle, row_revision::text, created_at
           FROM projects
          WHERE org_id = $1 AND lifecycle <> 'trashed'
          ORDER BY created_at ASC`,
        [org.orgId],
      );

      const accessible: ProjectSummaryDto[] = [];
      for (const row of res.rows) {
        const effective = await this.authz.getEffectiveProjectAccessInTx(client, actor, org, row.id);
        if (!effective?.level) {
          continue;
        }
        accessible.push({
          id: row.id,
          orgId: row.org_id,
          name: row.name,
          sectionId: row.section_id,
          subsectionId: row.subsection_id,
          lifecycle: row.lifecycle,
          rowRevision: Number(row.row_revision),
          effectiveAccess: effective.level,
          createdAtIso: row.created_at.toISOString(),
        });
      }
      return accessible;
    });
  }

  public async createProject(params: {
    readonly accountId: string;
    readonly input: CreateProjectRequest;
  }): Promise<ProjectSummaryDto> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      this.authz.requireOrganisationAction(actor, org, 'create_project');

      const projectId = params.input.id ?? randomUUID();

      // Idempotent client-UUID retry handling when same creator retries same ID
      const existingRes = await client.query<{
        id: string;
        org_id: string;
        name: string;
        section_id: string | null;
        subsection_id: string | null;
        lifecycle: 'active' | 'archived' | 'trashed';
        creator_membership_id: string;
        row_revision: string;
        created_at: Date;
      }>(
        `SELECT id, org_id, name, section_id, subsection_id, lifecycle, creator_membership_id, row_revision::text, created_at
           FROM projects
          WHERE id = $1`,
        [projectId],
      );

      const existing = existingRes.rows[0];
      if (existing) {
        if (
          existing.org_id === org.orgId &&
          existing.creator_membership_id === actor.membershipId
        ) {
          const access = await this.authz.getEffectiveProjectAccessInTx(
            client,
            actor,
            org,
            existing.id,
          );
          return {
            id: existing.id,
            orgId: existing.org_id,
            name: existing.name,
            sectionId: existing.section_id,
            subsectionId: existing.subsection_id,
            lifecycle: existing.lifecycle,
            rowRevision: Number(existing.row_revision),
            effectiveAccess: access?.level ?? 'full',
            createdAtIso: existing.created_at.toISOString(),
          };
        }
        throw new DomainError('CONFLICT', 'Project identifier collision.', 409);
      }

      const sectionId = params.input.sectionId ?? null;
      const subsectionId = params.input.subsectionId ?? null;

      const insertRes = await client.query<{
        row_revision: string;
        created_at: Date;
      }>(
        `INSERT INTO projects (
           id, org_id, name, section_id, subsection_id, lifecycle, creator_membership_id, row_revision
         ) VALUES ($1, $2, $3, $4, $5, 'active', $6, 1)
         RETURNING row_revision::text, created_at`,
        [projectId, org.orgId, params.input.name, sectionId, subsectionId, actor.membershipId],
      );

      // Creator always receives an explicit Full Access grant tied to current membership generation
      await client.query(
        `INSERT INTO project_direct_grants (
           org_id, project_id, membership_id, member_generation, level, is_active
         ) VALUES ($1, $2, $3, $4, 'full', true)`,
        [org.orgId, projectId, actor.membershipId, actor.activationGeneration],
      );

      await client.query(
        `INSERT INTO sync_change_log (
           org_id, stream_scope, record_kind, record_id, project_id, change_kind, row_revision, payload
         ) VALUES ($1, 'org_shared', 'project', $2, $2, 'upsert', 1, $3::jsonb)`,
        [
          org.orgId,
          projectId,
          JSON.stringify({
            id: projectId,
            name: params.input.name,
            sectionId,
            subsectionId,
            lifecycle: 'active',
          }),
        ],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        eventType: 'project.created',
        targetKind: 'project',
        targetId: projectId,
        metadata: { name: params.input.name },
      });

      const row = insertRes.rows[0]!;
      return {
        id: projectId,
        orgId: org.orgId,
        name: params.input.name,
        sectionId,
        subsectionId,
        lifecycle: 'active',
        rowRevision: Number(row.row_revision),
        effectiveAccess: 'full',
        createdAtIso: row.created_at.toISOString(),
      };
    });
  }

  public async getProjectAccess(params: {
    readonly accountId: string;
    readonly projectId: string;
  }): Promise<{ readonly level: ProjectAccessLevel; readonly source: string }> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      const effective = await this.authz.requireProjectActionInTx(
        client,
        actor,
        org,
        params.projectId,
        'view_project',
      );
      return {
        level: effective.level!,
        source: effective.source,
      };
    });
  }

  public async upsertDirectGrant(params: {
    readonly accountId: string;
    readonly projectId: string;
    readonly targetMembershipId: string;
    readonly input: UpsertDirectProjectGrantRequest;
  }): Promise<{ readonly membershipId: string; readonly level: ProjectAccessLevel }> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      await this.authz.requireProjectActionInTx(
        client,
        actor,
        org,
        params.projectId,
        'manage_project_access',
      );

      const memRes = await client.query<{
        id: string;
        activation_generation: string;
        state: 'active' | 'former';
      }>(
        `SELECT id, activation_generation::text, state
           FROM memberships
          WHERE id = $1 AND org_id = $2`,
        [params.targetMembershipId, org.orgId],
      );

      const target = memRes.rows[0];
      if (!target || target.state !== 'active') {
        throw new DomainError(
          'PRECONDITION_FAILED',
          'Target must be an active Member of this Organisation.',
          412,
        );
      }

      await client.query(
        `INSERT INTO project_direct_grants (
           org_id, project_id, membership_id, member_generation, level, is_active
         ) VALUES ($1, $2, $3, $4, $5, true)
         ON CONFLICT (project_id, membership_id, member_generation)
         DO UPDATE SET level = EXCLUDED.level, is_active = true`,
        [
          org.orgId,
          params.projectId,
          target.id,
          Number(target.activation_generation),
          params.input.level,
        ],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        eventType: 'project.direct_grant_updated',
        targetKind: 'project',
        targetId: params.projectId,
        metadata: { targetMembershipId: target.id, level: params.input.level },
      });

      return { membershipId: target.id, level: params.input.level };
    });
  }

  public async upsertLinkedTeamGrant(params: {
    readonly accountId: string;
    readonly projectId: string;
    readonly teamId: string;
    readonly input: UpsertLinkedTeamProjectGrantRequest;
  }): Promise<{ readonly teamId: string; readonly level: 'view' | 'edit' }> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      await this.authz.requireProjectActionInTx(
        client,
        actor,
        org,
        params.projectId,
        'manage_project_team',
      );

      const teamRes = await client.query<{ id: string; archived_at: Date | null }>(
        `SELECT id, archived_at FROM org_teams WHERE id = $1 AND org_id = $2 FOR UPDATE`,
        [params.teamId, org.orgId],
      );
      const team = teamRes.rows[0];
      if (!team || team.archived_at !== null) {
        throw new DomainError('PRECONDITION_FAILED', 'Active Organisation Team not found.', 412);
      }

      await client.query(
        `INSERT INTO project_linked_teams (org_id, project_id, team_id, level, is_active)
         VALUES ($1, $2, $3, $4, true)
         ON CONFLICT (project_id, team_id)
         DO UPDATE SET level = EXCLUDED.level, is_active = true`,
        [org.orgId, params.projectId, team.id, params.input.level],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        eventType: 'project.linked_team_updated',
        targetKind: 'project',
        targetId: params.projectId,
        metadata: { teamId: team.id, level: params.input.level },
      });

      return { teamId: team.id, level: params.input.level };
    });
  }

  /** Helper verifying effective access computation directly against domain evaluator. */
  public static verifyEffective(
    ...args: Parameters<typeof evaluateEffectiveProjectAccess>
  ): ReturnType<typeof evaluateEffectiveProjectAccess> {
    return evaluateEffectiveProjectAccess(...args);
  }
}

@Controller('v1/projects')
@UseGuards(SessionAuthGuard)
export class ProjectsController {
  constructor(private readonly projectsService: ProjectsService) {}

  @Get()
  public async list(@AuthCtx() auth: AuthenticatedRequestContext) {
    const projects = await this.projectsService.listAccessibleProjects(auth.accountId);
    return { projects };
  }

  @Post()
  public async create(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Body(new ZodValidationPipe(CreateProjectRequestSchema)) body: CreateProjectRequest,
  ) {
    return this.projectsService.createProject({ accountId: auth.accountId, input: body });
  }

  @Get(':projectId/access')
  public async getAccess(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('projectId', new ZodValidationPipe(UuidSchema)) projectId: string,
  ) {
    return this.projectsService.getProjectAccess({ accountId: auth.accountId, projectId });
  }

  @Put(':projectId/direct-grants/:membershipId')
  public async setDirectGrant(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('projectId', new ZodValidationPipe(UuidSchema)) projectId: string,
    @Param('membershipId', new ZodValidationPipe(UuidSchema)) membershipId: string,
    @Body(new ZodValidationPipe(UpsertDirectProjectGrantRequestSchema))
    body: UpsertDirectProjectGrantRequest,
  ) {
    return this.projectsService.upsertDirectGrant({
      accountId: auth.accountId,
      projectId,
      targetMembershipId: membershipId,
      input: body,
    });
  }

  @Put(':projectId/linked-teams/:teamId')
  public async setLinkedTeam(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('projectId', new ZodValidationPipe(UuidSchema)) projectId: string,
    @Param('teamId', new ZodValidationPipe(UuidSchema)) teamId: string,
    @Body(new ZodValidationPipe(UpsertLinkedTeamProjectGrantRequestSchema))
    body: UpsertLinkedTeamProjectGrantRequest,
  ) {
    return this.projectsService.upsertLinkedTeamGrant({
      accountId: auth.accountId,
      projectId,
      teamId,
      input: body,
    });
  }
}

@Module({
  controllers: [ProjectsController],
  providers: [ProjectsService],
  exports: [ProjectsService],
})
export class ProjectsStructureModule {}
