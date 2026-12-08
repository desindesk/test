import { existsSync } from 'node:fs';
import path from 'node:path';
import { PostgresDatabase } from '@cwos/database';
import { createEmailAdapterFromEnv } from './email-adapters.js';
import { createDefaultWorker } from './worker.js';

export * from './worker.js';
export * from './email-adapters.js';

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

async function main(): Promise<void> {
  loadLocalEnvFileIfPresent();
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required to start the Creative Work OS Worker.');
  }

  const db = new PostgresDatabase(databaseUrl);
  const emailAdapter = createEmailAdapterFromEnv(process.env);
  const worker = createDefaultWorker(db, emailAdapter ? { emailAdapter } : undefined);
  let stopping = false;

  const stop = async () => {
    stopping = true;
    await db.close();
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());

  console.log(`Creative Work OS Worker (${worker.workerId}) polling transactional_outbox`);
  while (!stopping) {
    const batch = await worker.processNextBatch(10);
    if (batch.claimed === 0) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('index.js') || process.argv[1].endsWith('index.ts'));

if (isDirectExecution) {
  void main();
}
