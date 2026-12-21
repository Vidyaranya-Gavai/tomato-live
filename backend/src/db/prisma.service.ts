import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Env } from '../config/env.schema.js';
import { PrismaClient } from '../generated/prisma/client.js';

// The app's one Postgres client (a connection pool underneath).
// It connects lazily on first query, so the app can start while the database is
// still coming up; GET /health/ready reports it as down until it answers.
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(config: ConfigService<Env, true>) {
    super({
      adapter: new PrismaPg(
        { connectionString: config.get('DATABASE_URL', { infer: true }) },
        { schema: config.get('DB_SCHEMA', { infer: true }) },
      ),
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
