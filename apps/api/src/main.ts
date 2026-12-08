import 'reflect-metadata';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { CompositeAuthTokenVerifier } from './common/auth-common.module.js';
import { Auth0JwksTokenVerifier } from './modules/identity-accounts/auth0-jwks-verifier.js';

export * from './app.module.js';
export * from './common/auth-context.js';
export * from './common/auth-common.module.js';
export * from './common/api-exception.filter.js';
export * from './modules/policy-engine/authorization.service.js';
export * from './modules/policy-engine/downstream-contracts.js';
export * from './modules/organisations-governance/organisations-governance.module.js';
export * from './modules/organisations-governance/membership-lifecycle.service.js';
export * from './modules/people-teams/people-teams.module.js';
export * from './modules/projects-structure/projects-structure.module.js';
export * from './modules/sync/sync.module.js';
export * from './modules/identity-accounts/identity-accounts.module.js';
export * from './modules/identity-accounts/auth0-jwks-verifier.js';
export * from './modules/identity-accounts/auth0-identity.adapter.js';
export * from './modules/identity-accounts/rate-limiter.service.js';
export * from './modules/audit-jobs/audit-jobs.module.js';
export * from './modules/search-ai/search-ai.module.js';
export * from './modules/subscription-billing/subscription-billing.module.js';
export * from './modules/schedule-meetings/schedule-meetings.module.js';
export * from './modules/export-lifecycle/export-lifecycle.module.js';

function loadLocalEnvFileIfPresent(): void {
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), '../../.env'),
  ];
  for (const filePath of candidates) {
    if (existsSync(filePath) && typeof process.loadEnvFile === 'function') {
      process.loadEnvFile(filePath);
      break;
    }
  }
}

async function bootstrap(): Promise<void> {
  loadLocalEnvFileIfPresent();
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required to start the Creative Work OS API.');
  }

  const issuer =
    process.env.AUTH0_ISSUER_BASE_URL ||
    (process.env.AUTH0_DOMAIN ? `https://${process.env.AUTH0_DOMAIN}/` : undefined);
  const audience = process.env.AUTH0_AUDIENCE;
  const externalVerifier =
    issuer && audience ? new Auth0JwksTokenVerifier({ issuer, audience }) : null;
  const tokenVerifier = new CompositeAuthTokenVerifier(externalVerifier);

  const app = await NestFactory.create(AppModule.register({ databaseUrl, tokenVerifier }), {
    rawBody: true,
  });
  app.enableCors({ origin: process.env.CWOS_WEB_ORIGIN || true });
  app.enableShutdownHooks();

  const port = Number(process.env.PORT ?? 4000);
  await app.listen(port);
  console.log(`Creative Work OS API listening on port ${port}`);
}

// Start HTTP server only when executed as entrypoint
const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('main.js') || process.argv[1].endsWith('main.ts'));

if (isDirectExecution) {
  void bootstrap();
}
