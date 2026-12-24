import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { LocationModule } from '../location/location.module.js';
import { TrackingModule } from '../tracking/tracking.module.js';
import { DISPATCH_QUEUE, OFFER_TIMEOUT_QUEUE } from './dispatch.constants.js';
import { DispatchProcessor } from './dispatch.processor.js';
import { DispatchQueue } from './dispatch.queue.js';
import { DispatchService } from './dispatch.service.js';
import { OfferTimeoutProcessor } from './offer-timeout.processor.js';
import { OffersService } from './offers.service.js';
import { RecoveryService } from './recovery.service.js';
import { RecoverySweeper } from './recovery.sweeper.js';

@Module({
  imports: [BullModule.registerQueue({ name: DISPATCH_QUEUE }, { name: OFFER_TIMEOUT_QUEUE }), LocationModule, TrackingModule],
  providers: [
    DispatchQueue,
    DispatchService,
    DispatchProcessor,
    OfferTimeoutProcessor,
    OffersService,
    RecoveryService,
    RecoverySweeper,
  ],
  exports: [DispatchQueue, DispatchService, OffersService, RecoveryService],
})
export class DispatchModule {}
