import { redisConnectionFromUrl } from './redis-connection.js';

describe('redisConnectionFromUrl', () => {
  it('reads host and port', () => {
    expect(redisConnectionFromUrl('redis://localhost:6379')).toEqual({ host: 'localhost', port: 6379 });
  });

  it('defaults the port', () => {
    expect(redisConnectionFromUrl('redis://cache.internal')).toEqual({ host: 'cache.internal', port: 6379 });
  });

  it('reads the user, password and database number', () => {
    expect(redisConnectionFromUrl('redis://app:s3cret@redis.example.com:6380/2')).toEqual({
      host: 'redis.example.com',
      port: 6380,
      username: 'app',
      password: 's3cret',
      db: 2,
    });
  });

  it('decodes a percent-encoded password', () => {
    expect(redisConnectionFromUrl('redis://:p%40ss%2Fword@localhost:6379').password).toBe('p@ss/word');
  });

  it('turns on TLS for rediss://', () => {
    expect(redisConnectionFromUrl('rediss://default:pw@host.example.com:6379')).toMatchObject({ tls: {} });
    expect(redisConnectionFromUrl('redis://localhost:6379')).not.toHaveProperty('tls');
  });

  it('ignores a path that is not a database number', () => {
    expect(redisConnectionFromUrl('redis://localhost:6379/notanumber')).not.toHaveProperty('db');
  });
});
