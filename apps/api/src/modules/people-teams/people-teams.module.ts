import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Module,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { UuidSchema } from '@cwos/domain';
import {
  AddTeamMembersRequestSchema,
  type AddTeamMembersRequest,
  ArchiveTeamRequestSchema,
  type ArchiveTeamRequest,
  ChangeMemberRoleRequestSchema,
  type ChangeMemberRoleRequest,
  CreateOrgTeamRequestSchema,
  type CreateOrgTeamRequest,
  OffboardMemberRequestSchema,
  type OffboardMemberRequest,
  RemoveTeamMemberRequestSchema,
  type RemoveTeamMemberRequest,
  RenameOrgTeamRequestSchema,
  type RenameOrgTeamRequest,
  TeamImpactPreviewRequestSchema,
  type TeamImpactPreviewRequest,
  UpdateMemberProfileRequestSchema,
  type UpdateMemberProfileRequest,
} from '@cwos/api-contracts';
import { AuthCtx, type AuthenticatedRequestContext, SessionAuthGuard } from '../../common/auth-context.js';
import { ZodValidationPipe } from '../../common/zod-validation.pipe.js';
import { OrganisationsGovernanceModule } from '../organisations-governance/organisations-governance.module.js';
import { PeopleService } from './people.service.js';
import { TeamsService } from './teams.service.js';

export { PeopleService, TeamsService };

@Controller('v1/orgs/:orgId')
@UseGuards(SessionAuthGuard)
export class PeopleController {
  constructor(@Inject(PeopleService) private readonly peopleService: PeopleService) {}

  @Get('members')
  public async listMembers(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Query('search') search?: string,
  ) {
    const members = await this.peopleService.listActiveMembers({
      accountId: auth.accountId,
      orgId,
      ...(search ? { search } : {}),
    });
    return { members };
  }

  @Get('members/:membershipId')
  public async getMemberDetails(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('membershipId', new ZodValidationPipe(UuidSchema)) membershipId: string,
  ) {
    return this.peopleService.getMemberDetails({
      accountId: auth.accountId,
      orgId,
      membershipId,
    });
  }

  @Patch('members/:membershipId/profile')
  public async updateMemberProfile(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('membershipId', new ZodValidationPipe(UuidSchema)) membershipId: string,
    @Body(new ZodValidationPipe(UpdateMemberProfileRequestSchema))
    body: UpdateMemberProfileRequest,
  ) {
    return this.peopleService.updateMemberProfile({
      accountId: auth.accountId,
      orgId,
      membershipId,
      input: body,
    });
  }

  @Get('manage/members')
  public async listManageMembers(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Query('search') search?: string,
  ) {
    const members = await this.peopleService.listManageMembers({
      accountId: auth.accountId,
      orgId,
      ...(search ? { search } : {}),
    });
    return { members };
  }

  @Get('former-members')
  public async listFormerMembers(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Query('search') search?: string,
  ) {
    const formerMembers = await this.peopleService.listFormerMembers({
      accountId: auth.accountId,
      orgId,
      ...(search ? { search } : {}),
    });
    return { formerMembers };
  }

  @Post('members/:membershipId/role')
  @HttpCode(200)
  public async changeRole(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('membershipId', new ZodValidationPipe(UuidSchema)) membershipId: string,
    @Body(new ZodValidationPipe(ChangeMemberRoleRequestSchema)) body: ChangeMemberRoleRequest,
  ) {
    return this.peopleService.changeMemberRole({
      accountId: auth.accountId,
      orgId,
      targetMembershipId: membershipId,
      input: body,
    });
  }

  @Get('members/:membershipId/offboard-preview')
  public async getOffboardPreview(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('membershipId', new ZodValidationPipe(UuidSchema)) membershipId: string,
  ) {
    return this.peopleService.previewOffboardingImpact({
      accountId: auth.accountId,
      orgId,
      targetMembershipId: membershipId,
    });
  }

  @Post('members/:membershipId/offboard')
  @HttpCode(200)
  public async offboardMember(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('membershipId', new ZodValidationPipe(UuidSchema)) membershipId: string,
    @Body(new ZodValidationPipe(OffboardMemberRequestSchema)) _body: OffboardMemberRequest,
  ) {
    return this.peopleService.offboardMember({
      accountId: auth.accountId,
      orgId,
      targetMembershipId: membershipId,
    });
  }
}

@Controller('v1')
@UseGuards(SessionAuthGuard)
export class TeamsController {
  constructor(@Inject(TeamsService) private readonly teamsService: TeamsService) {}

  @Get('orgs/:orgId/teams')
  public async listTeams(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Query('archived') archived?: string,
    @Query('search') search?: string,
  ) {
    const teams = await this.teamsService.listTeams({
      accountId: auth.accountId,
      orgId,
      archived: archived === 'true' || archived === '1',
      ...(search ? { search } : {}),
    });
    return { teams };
  }

  @Post('orgs/:orgId/teams')
  @HttpCode(201)
  public async createTeam(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Body(new ZodValidationPipe(CreateOrgTeamRequestSchema)) body: CreateOrgTeamRequest,
  ) {
    return this.teamsService.createTeam({
      accountId: auth.accountId,
      orgId,
      input: body,
    });
  }

  /**
   * Representative root `POST /v1/teams` endpoint resolving actor's active Organisation scope (Tech §34.2, Prompt §45).
   */
  @Post('teams')
  @HttpCode(201)
  public async createTeamInCurrentOrg(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Body(new ZodValidationPipe(CreateOrgTeamRequestSchema)) body: CreateOrgTeamRequest,
  ) {
    return this.teamsService.createTeam({
      accountId: auth.accountId,
      orgId: auth.org?.orgId ?? '00000000-0000-0000-0000-000000000000',
      input: body,
    });
  }

  @Get('orgs/:orgId/teams/:teamId')
  public async getTeam(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('teamId', new ZodValidationPipe(UuidSchema)) teamId: string,
  ) {
    return this.teamsService.getTeamDetails({
      accountId: auth.accountId,
      orgId,
      teamId,
    });
  }

  @Get('orgs/:orgId/teams/:teamId/eligible-members')
  public async listEligibleMembers(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('teamId', new ZodValidationPipe(UuidSchema)) teamId: string,
    @Query('search') search?: string,
  ) {
    const members = await this.teamsService.listEligibleMembersForTeam({
      accountId: auth.accountId,
      orgId,
      teamId,
      ...(search ? { search } : {}),
    });
    return { members };
  }

  @Patch('orgs/:orgId/teams/:teamId')
  public async renameTeam(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('teamId', new ZodValidationPipe(UuidSchema)) teamId: string,
    @Body(new ZodValidationPipe(RenameOrgTeamRequestSchema)) body: RenameOrgTeamRequest,
  ) {
    return this.teamsService.renameTeam({
      accountId: auth.accountId,
      orgId,
      teamId,
      input: body,
    });
  }

  @Post('orgs/:orgId/teams/:teamId/impact-preview')
  @HttpCode(200)
  public async previewImpact(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('teamId', new ZodValidationPipe(UuidSchema)) teamId: string,
    @Body(new ZodValidationPipe(TeamImpactPreviewRequestSchema)) body: TeamImpactPreviewRequest,
  ) {
    return this.teamsService.previewTeamMembershipImpact({
      accountId: auth.accountId,
      orgId,
      teamId,
      input: body,
    });
  }

  @Post('orgs/:orgId/teams/:teamId/members/add')
  @HttpCode(200)
  public async addMembers(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('teamId', new ZodValidationPipe(UuidSchema)) teamId: string,
    @Body(new ZodValidationPipe(AddTeamMembersRequestSchema)) body: AddTeamMembersRequest,
  ) {
    return this.teamsService.addTeamMembers({
      accountId: auth.accountId,
      orgId,
      teamId,
      input: body,
    });
  }

  @Post('orgs/:orgId/teams/:teamId/members/remove')
  @HttpCode(200)
  public async removeMember(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('teamId', new ZodValidationPipe(UuidSchema)) teamId: string,
    @Body(new ZodValidationPipe(RemoveTeamMemberRequestSchema)) body: RemoveTeamMemberRequest,
  ) {
    return this.teamsService.removeTeamMember({
      accountId: auth.accountId,
      orgId,
      teamId,
      input: body,
    });
  }

  @Get('orgs/:orgId/teams/:teamId/archive-preview')
  public async archivePreview(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('teamId', new ZodValidationPipe(UuidSchema)) teamId: string,
  ) {
    return this.teamsService.previewArchiveTeam({
      accountId: auth.accountId,
      orgId,
      teamId,
    });
  }

  @Post('orgs/:orgId/teams/:teamId/archive')
  @HttpCode(200)
  public async archiveTeam(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('teamId', new ZodValidationPipe(UuidSchema)) teamId: string,
    @Body(new ZodValidationPipe(ArchiveTeamRequestSchema)) _body: ArchiveTeamRequest,
  ) {
    return this.teamsService.archiveTeam({
      accountId: auth.accountId,
      orgId,
      teamId,
    });
  }

  @Post('orgs/:orgId/teams/:teamId/restore')
  @HttpCode(200)
  public async restoreTeam(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('orgId', new ZodValidationPipe(UuidSchema)) orgId: string,
    @Param('teamId', new ZodValidationPipe(UuidSchema)) teamId: string,
  ) {
    return this.teamsService.restoreTeam({
      accountId: auth.accountId,
      orgId,
      teamId,
    });
  }
}

/**
 * Module boundary: People and Organisation Teams (Phase 02 complete implementation).
 */
@Module({
  imports: [OrganisationsGovernanceModule],
  controllers: [PeopleController, TeamsController],
  providers: [PeopleService, TeamsService],
  exports: [PeopleService, TeamsService],
})
export class PeopleTeamsModule {}
