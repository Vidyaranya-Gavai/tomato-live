import { Controller, Get, Logger } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/auth.decorators.js';
import { withTimeout } from '../common/with-timeout.js';
import { AppException } from '../common/errors/app.exception.js';
import { ApiErrorResponses } from '../common/swagger/api-error-responses.decorator.js';
import { SkipRateLimit } from '../rate-limit/rate-limit.decorators.js';
import { PrismaService } from '../db/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';

const CHECK_TIMEOUT_MS = 2_000;

type CheckResult = 'up' | 'down';

// Outside the /api prefix on purpose (see app.setup.ts): load balancers and
// uptime monitors expect probes at a fixed, unversioned path.
@Public()
// Probes come from the platform every few seconds; they must never be refused.
@SkipRateLimit()
@ApiTags('health')
@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  // Liveness: the process is up and serving requests. Touches no dependency, so a
  // database outage never makes the platform restart a healthy process.
  @Get()
  @ApiOkResponse({ description: 'Process is alive', schema: { example: { status: 'ok' } } })
  liveness() {
    return { status: 'ok' };
  }

  // Readiness: Postgres and Redis both answer. Use this to decide whether to send traffic.
  @Get('ready')
  @ApiOkResponse({
    description: 'All dependencies reachable',
    schema: { example: { status: 'ok', checks: { database: 'up', redis: 'up' } } },
  })
  @ApiErrorResponses(503)
  async readiness() {
    const [database, redis] = await Promise.all([
      this.check('database', () => this.prisma.$queryRaw`SELECT 1`),
      this.check('redis', () => this.redis.ping()),
    ]);
    const checks = { database, redis };

    if (database === 'down' || redis === 'down') {
      throw new AppException('SERVICE_UNAVAILABLE', 'One or more dependencies are unavailable', { checks });
    }
    return { status: 'ok', checks };
  }

  private async check(name: string, probe: () => Promise<unknown>): Promise<CheckResult> {
    try {
      await withTimeout(probe(), CHECK_TIMEOUT_MS, name);
      return 'up';
    } catch (error) {
      // The reason stays in our logs; clients only learn which dependency is down.
      this.logger.warn(`Readiness check failed for ${name}: ${error instanceof Error ? error.message : error}`);
      return 'down';
    }
  }
}
