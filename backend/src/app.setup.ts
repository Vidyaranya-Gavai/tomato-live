import type { INestApplication } from '@nestjs/common';
import { setupSwagger } from './common/swagger/setup-swagger.js';

// Everything main.ts configures on the app, in one place so the tests build the
// same app the server runs.
export interface SetupOptions {
  // Reverse proxies in front of the app (see TRUST_PROXY_HOPS). 0 = none.
  trustProxyHops?: number;
}

export function setupApp(app: INestApplication, options: SetupOptions = {}): void {
  // Behind a load balancer every request arrives from the proxy; trusting it makes
  // request.ip the real client, which rate limiting depends on.
  if (options.trustProxyHops) {
    (app.getHttpAdapter().getInstance() as { set(name: string, value: unknown): void }).set(
      'trust proxy',
      options.trustProxyHops,
    );
  }
  // All API routes live under /api. Health probes and the docs stay at the root.
  app.setGlobalPrefix('api', { exclude: ['health', 'health/{*path}'] });
  setupSwagger(app);
}
