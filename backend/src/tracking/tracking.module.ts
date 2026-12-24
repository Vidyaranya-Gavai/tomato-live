import { Module } from '@nestjs/common';
import { LocationModule } from '../location/location.module.js';
import { TrackingController } from './tracking.controller.js';
import { TrackingHub } from './tracking.hub.js';
import { TrackingPublisher } from './tracking.publisher.js';
import { TrackingService } from './tracking.service.js';

// Live tracking. Other modules import this only for the publisher: they call orderChanged() after they commit a
// change a customer would want to see.
@Module({
  imports: [LocationModule],
  controllers: [TrackingController],
  providers: [TrackingHub, TrackingService, TrackingPublisher],
  exports: [TrackingPublisher],
})
export class TrackingModule {}
