import { Module } from '@nestjs/common';
import { DispatchModule } from '../dispatch/dispatch.module.js';
import { LocationModule } from '../location/location.module.js';
import { RidersController } from './riders.controller.js';

@Module({
  imports: [LocationModule, DispatchModule],
  controllers: [RidersController],
})
export class RidersModule {}
