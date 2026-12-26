import { Module } from '@nestjs/common';
import { LocationModule } from '../location/location.module.js';
import { OrderFactsService } from './order-facts.service.js';
import { SupportController } from './support.controller.js';
import { SupportService } from './support.service.js';

// AI support (M7): POST /api/support/ask and the ops delay report, GET /api/admin/delays.
@Module({
  imports: [LocationModule],
  controllers: [SupportController],
  providers: [OrderFactsService, SupportService],
})
export class SupportModule {}
