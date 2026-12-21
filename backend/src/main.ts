import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module.js';
import { setupApp } from './app.setup.js';
import type { Env } from './config/env.schema.js';

async function bootstrap() {
  // rawBody keeps the exact request bytes, which the payment webhook signature is computed over.
  const app = await NestFactory.create(AppModule, { rawBody: true });
  setupApp(app);
  // Close the database and Redis cleanly on SIGTERM (deploys, restarts).
  app.enableShutdownHooks();
  const config = app.get<ConfigService<Env, true>>(ConfigService);
  await app.listen(config.get('PORT', { infer: true }));
}
await bootstrap();
