import { z } from 'zod';

// Shared by every endpoint that takes a position.
export const latitude = z.number().min(-90).max(90);
export const longitude = z.number().min(-180).max(180);
