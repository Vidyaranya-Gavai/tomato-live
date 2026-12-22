import { Module } from '@nestjs/common';
import { LocationService } from './location.service.js';
import { LocationStore } from './location.store.js';
import { PresenceService } from './presence.service.js';
import { PresenceSweeper } from './presence.sweeper.js';

@Module({
  providers: [LocationStore, PresenceService, LocationService, PresenceSweeper],
  exports: [LocationStore, PresenceService, LocationService],
})
export class LocationModule {}
