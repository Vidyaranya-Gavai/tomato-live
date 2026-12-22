import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

export const BEARER_AUTH = 'bearer';

// Serves Swagger UI at /docs and the raw OpenAPI document at /docs-json.
// Both stay outside any global route prefix on purpose: the brief asks for /docs.
export function setupSwagger(app: INestApplication): void {
  const config = new DocumentBuilder()
    .setTitle('Tomato Live API')
    .setDescription(
      [
        'Order dispatch and live tracking backend.',
        '',
        'Authenticate with `POST /api/auth/login`, then send `Authorization: Bearer <token>`. ' +
          'Roles: customer, restaurant, rider, admin.',
        '',
        'Rate limited: every caller gets a global request budget per minute, with stricter limits on sign-in, sign-up and the ' +
          'test hook. Over the limit is 429 `RATE_LIMITED` with a `Retry-After` header (seconds); `X-RateLimit-*` headers show the budget.',
        '',
        'Every error uses one shape: `{ "error": { "code", "message", "details?", "request_id" } }`. ' +
          'Branch on `code`, not `message`.',
      ].join('\n'),
    )
    .setVersion('1.0')
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }, BEARER_AUTH)
    .build();

  const documentFactory = () => {
    const document = SwaggerModule.createDocument(app, config);
    // setup() serves the JSON outside Nest's router, so it isn't listed on its own.
    document.paths['/docs-json'] = {
      get: { summary: 'This OpenAPI document', responses: { '200': { description: 'The OpenAPI document' } } },
    };
    return document;
  };

  SwaggerModule.setup('docs', app, documentFactory, {
    jsonDocumentUrl: 'docs-json',
    customSiteTitle: 'Tomato Live API',
    // Keep the pasted token across page reloads while testing by hand.
    swaggerOptions: { persistAuthorization: true },
  });
}
