import { Module } from '@nestjs/common';
import { LocationModule } from '../location/location.module.js';
import { RidersController } from './riders.controller.js';

@Module({
  imports: [LocationModule],
  controllers: [RidersController],
})
export class RidersModule {}
