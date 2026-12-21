import type { INestApplication } from '@nestjs/common';
import { setupSwagger } from './common/swagger/setup-swagger.js';

// Everything main.ts configures on the app, in one place so the tests build the
// same app the server runs.
export function setupApp(app: INestApplication): void {
  // All API routes live under /api. Health probes and the docs stay at the root.
  app.setGlobalPrefix('api', { exclude: ['health', 'health/{*path}'] });
  setupSwagger(app);
}
