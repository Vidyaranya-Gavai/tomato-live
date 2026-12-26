import { Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module.js';
import { CommonModule } from './common/common.module.js';
import { AppConfigModule } from './config/app-config.module.js';
import { DbModule } from './db/db.module.js';
import { EvalModule } from './eval/eval.module.js';
import { HealthModule } from './health/health.module.js';
import { LocationModule } from './location/location.module.js';
import { OrdersModule } from './orders/orders.module.js';
import { PaymentsModule } from './payments/payments.module.js';
import { QueueModule } from './queue/queue.module.js';
import { RateLimitModule } from './rate-limit/rate-limit.module.js';
import { RedisModule } from './redis/redis.module.js';
import { RidersModule } from './riders/riders.module.js';
import { SupportModule } from './support/support.module.js';
import { TrackingModule } from './tracking/tracking.module.js';

@Module({
  imports: [
    AppConfigModule,
    CommonModule,
    DbModule,
    RedisModule,
    QueueModule,
    AuthModule,
    // After AuthModule: its global guard needs the signed-in user (see RateLimitModule).
    RateLimitModule,
    LocationModule,
    EvalModule,
    OrdersModule,
    PaymentsModule,
    RidersModule,
    TrackingModule,
    SupportModule,
    HealthModule,
  ],
})
export class AppModule {}
