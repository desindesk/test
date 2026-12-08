import { type DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { ApiExceptionFilter } from './common/api-exception.filter.js';
import { AuthCommonModule, FailClosedAuth0TokenVerifier } from './common/auth-common.module.js';
import type { TokenVerifierPort } from './common/auth-context.js';
import { DatabaseModule } from './common/database.module.js';
import { AuditJobsModule } from './modules/audit-jobs/audit-jobs.module.js';
import { ContactsModule } from './modules/contacts/contacts.module.js';
import { ExportLifecycleModule } from './modules/export-lifecycle/export-lifecycle.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { IdentityAccountsModule } from './modules/identity-accounts/identity-accounts.module.js';
import { MyWorkModule } from './modules/my-work/my-work.module.js';
import { OrganisationsGovernanceModule } from './modules/organisations-governance/organisations-governance.module.js';
import { PeopleTeamsModule } from './modules/people-teams/people-teams.module.js';
import { PolicyEngineModule } from './modules/policy-engine/policy-engine.module.js';
import { ProjectsStructureModule } from './modules/projects-structure/projects-structure.module.js';
import { RemindersNotificationsModule } from './modules/reminders-notifications/reminders-notifications.module.js';
import { ScheduleMeetingsModule } from './modules/schedule-meetings/schedule-meetings.module.js';
import { SearchAiModule } from './modules/search-ai/search-ai.module.js';
import { SourceRegistryFilesModule } from './modules/source-registry-files/source-registry-files.module.js';
import { SubscriptionBillingModule } from './modules/subscription-billing/subscription-billing.module.js';
import { SyncModule } from './modules/sync/sync.module.js';
import { TasksModule } from './modules/tasks/tasks.module.js';

export { FailClosedAuth0TokenVerifier };

export interface ApiModuleOptions {
  readonly databaseUrl: string;
  readonly tokenVerifier?: TokenVerifierPort;
}

@Module({})
export class AppModule {
  public static register(options: ApiModuleOptions): DynamicModule {
    return {
      module: AppModule,
      imports: [
        DatabaseModule.forConnectionString(options.databaseUrl),
        AuthCommonModule.forVerifier(options.tokenVerifier),
        PolicyEngineModule,
        AuditJobsModule,
        HealthModule,
        IdentityAccountsModule,
        OrganisationsGovernanceModule,
        PeopleTeamsModule,
        ProjectsStructureModule,
        MyWorkModule,
        TasksModule,
        ScheduleMeetingsModule,
        RemindersNotificationsModule,
        ContactsModule,
        SourceRegistryFilesModule,
        SearchAiModule,
        SubscriptionBillingModule,
        ExportLifecycleModule,
        SyncModule,
      ],
      providers: [{ provide: APP_FILTER, useClass: ApiExceptionFilter }],
    };
  }
}
