import { existsSync } from 'node:fs';
import path from 'node:path';
import { PostgresDatabase } from './db.js';
import { getMigrationStatus, runMigrations } from './migrator.js';

function loadLocalEnvIfPresent(): void {
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), '../.env'),
  ];
  for (const filePath of candidates) {
    if (existsSync(filePath) && typeof process.loadEnvFile === 'function') {
      process.loadEnvFile(filePath);
      break;
    }
  }
}

async function main(): Promise<void> {
  loadLocalEnvIfPresent();
  const command = process.argv[2] ?? 'migrate';
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('DATABASE_URL environment variable is required.');
    process.exitCode = 1;
    return;
  }

  const db = new PostgresDatabase(connectionString);
  try {
    if (command === 'status') {
      const status = await getMigrationStatus(db);
      for (const item of status) {
        console.log(`${item.applied ? '[APPLIED]' : '[PENDING]'} ${item.filename}`);
      }
      return;
    }

    if (command === 'migrate') {
      const result = await runMigrations(db);
      console.log(
        JSON.stringify(
          {
            applied: result.applied,
            alreadyApplied: result.alreadyApplied,
          },
          null,
          2,
        ),
      );
      return;
    }

    console.error(`Unknown database command: ${command}`);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}

void main();
