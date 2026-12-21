const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86_400 } as const;

// "30m" -> 1800. Accepts the same shape JWT_EXPIRES_IN is validated against.
export function parseDurationSeconds(value: string): number {
  const match = /^(\d+)([smhd])$/.exec(value);
  if (!match) throw new Error(`Invalid duration "${value}"; expected something like 30m, 12h or 1d`);
  return Number(match[1]) * UNIT_SECONDS[match[2] as keyof typeof UNIT_SECONDS];
}
