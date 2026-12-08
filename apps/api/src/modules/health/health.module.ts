import { Controller, Get, Inject, Module } from '@nestjs/common';
import type { HealthResponse } from '@cwos/api-contracts';
import { PostgresDatabase } from '@cwos/database';

@Controller('v1/health')
export class HealthController {
  constructor(@Inject(PostgresDatabase) private readonly db: PostgresDatabase) {}

  @Get()
  public async getHealth(): Promise<HealthResponse> {
    const databaseConnected = await this.db.healthCheck();
    return {
      status: databaseConnected ? 'ok' : 'degraded',
      service: 'cwos-api',
      version: '0.1.0-phase00',
      databaseConnected,
      timestampIso: new Date().toISOString(),
    };
  }
}

@Module({
  controllers: [HealthController],
})
export class HealthModule {}
