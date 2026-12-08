import { Global, Inject, Module, type OnModuleDestroy } from '@nestjs/common';
import { PostgresDatabase } from '@cwos/database';

@Global()
@Module({})
export class DatabaseModule implements OnModuleDestroy {
  constructor(@Inject(PostgresDatabase) private readonly db: PostgresDatabase) {}

  public async onModuleDestroy(): Promise<void> {
    await this.db.close();
  }

  public static forConnectionString(connectionString: string) {
    return {
      module: DatabaseModule,
      providers: [
        {
          provide: PostgresDatabase,
          useValue: new PostgresDatabase(connectionString),
        },
      ],
      exports: [PostgresDatabase],
    };
  }
}
