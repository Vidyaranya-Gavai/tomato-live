import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';

export const ORDER_CHANNEL_PREFIX = 'track:order:';
export const orderChannel = (orderId: string) => `${ORDER_CHANNEL_PREFIX}${orderId}`;

// Tells open tracking streams that an order has changed. The message carries nothing: a stream reloads the order
// from PostgreSQL, so what it shows always comes from the database and never from a message that could arrive
// late or twice. Called after the change has been committed.
//
// Best effort by design. The change already happened, so a Redis problem must not fail the request that made it.
// A stream that misses the nudge catches up at its next heartbeat (see TRACK_HEARTBEAT_SECONDS).
@Injectable()
export class TrackingPublisher {
  private readonly logger = new Logger(TrackingPublisher.name);

  constructor(private readonly redis: RedisService) {}

  async orderChanged(orderId: string): Promise<void> {
    try {
      await this.redis.publish(orderChannel(orderId), '1');
    } catch (error) {
      this.logger.warn(
        `Could not announce a change to order ${orderId}; open streams will catch up at their next heartbeat: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
}
