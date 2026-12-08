import { Global, Module } from '@nestjs/common';
import { AuthorizationService } from './authorization.service.js';
import {
  SCHEDULE_OFFBOARDING_CONTRACT_PORT,
  TASK_OFFBOARDING_CONTRACT_PORT,
  UnboundScheduleOffboardingContractAdapter,
  UnboundTaskOffboardingContractAdapter,
} from './downstream-contracts.js';

export * from './downstream-contracts.js';

@Global()
@Module({
  providers: [
    AuthorizationService,
    {
      provide: TASK_OFFBOARDING_CONTRACT_PORT,
      useClass: UnboundTaskOffboardingContractAdapter,
    },
    {
      provide: SCHEDULE_OFFBOARDING_CONTRACT_PORT,
      useClass: UnboundScheduleOffboardingContractAdapter,
    },
  ],
  exports: [
    AuthorizationService,
    TASK_OFFBOARDING_CONTRACT_PORT,
    SCHEDULE_OFFBOARDING_CONTRACT_PORT,
  ],
})
export class PolicyEngineModule {}
