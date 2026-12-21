import { z } from 'zod';
import { latitude, longitude } from '../common/validation/geo.js';

const email = z.string().trim().toLowerCase().pipe(z.email());
// 128 caps the work an attacker can force by sending a huge "password".
const password = z.string().min(8).max(128);
const name = z.string().trim().min(1).max(100);

const account = {
  name,
  email,
  password,
  // Where this customer usually wants food delivered. Used when an order has no address.
  default_lat: latitude.optional(),
  default_lng: longitude.optional(),
};

// Public sign-up covers the three roles that act in the product. There is no
// ADMIN here on purpose: admins are created by the bootstrap seed, never by the public.
export const registerSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('CUSTOMER'), ...account }),
  z.object({ role: z.literal('RIDER'), ...account }),
  z.object({
    role: z.literal('RESTAURANT'),
    ...account,
    restaurant: z.object({
      name,
      lat: latitude,
      lng: longitude,
      avg_prep_min: z.number().int().min(1).max(180).default(12),
    }),
  }),
]);
export type RegisterBody = z.infer<typeof registerSchema>;

export const loginSchema = z.object({
  email,
  // Not length-checked on login: an old or odd password must get "invalid credentials", not a 400.
  password: z.string().min(1).max(128),
});
export type LoginBody = z.infer<typeof loginSchema>;
