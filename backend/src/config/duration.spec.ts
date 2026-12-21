import { parseDurationSeconds } from './duration.js';

describe('parseDurationSeconds', () => {
  it.each([
    ['30s', 30],
    ['15m', 900],
    ['12h', 43_200],
    ['1d', 86_400],
    ['7d', 604_800],
  ])('%s is %i seconds', (input, seconds) => {
    expect(parseDurationSeconds(input)).toBe(seconds);
  });

  it.each(['', '1', 'd', '1w', '1.5h', '-1d', '1 d', 'tomorrow'])('rejects "%s"', (input) => {
    expect(() => parseDurationSeconds(input)).toThrow(/Invalid duration/);
  });
});
