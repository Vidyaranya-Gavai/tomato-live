import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { LocationModule } from '../location/location.module.js';
import { DISPATCH_QUEUE, OFFER_TIMEOUT_QUEUE } from './dispatch.constants.js';
import { DispatchProcessor } from './dispatch.processor.js';
import { DispatchQueue } from './dispatch.queue.js';
import { DispatchService } from './dispatch.service.js';

@Module({
  imports: [BullModule.registerQueue({ name: DISPATCH_QUEUE }, { name: OFFER_TIMEOUT_QUEUE }), LocationModule],
  providers: [DispatchQueue, DispatchService, DispatchProcessor],
  exports: [DispatchQueue, DispatchService],
})
export class DispatchModule {}
