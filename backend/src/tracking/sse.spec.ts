import { sseComment, sseEvent, sseRetry } from './sse.js';

describe('server-sent event formatting', () => {
  it('writes a named event with its data on one line and ends with a blank line', () => {
    expect(sseEvent('status', { a: 1 })).toBe('event: status\ndata: {"a":1}\n\n');
  });

  it('cannot be split into extra lines by text inside the data', () => {
    const text = sseEvent('status', { note: 'line one\nline two\r\ndata: injected\n\nevent: fake' });
    // Exactly one event: three lines, the last of them empty.
    expect(text.split('\n')).toHaveLength(4);
    expect(text.match(/^event:/gm)).toHaveLength(1);
    expect(text.match(/^data:/gm)).toHaveLength(1);
    expect(JSON.parse(text.split('\n')[1]!.slice('data: '.length))).toEqual({
      note: 'line one\nline two\r\ndata: injected\n\nevent: fake',
    });
  });

  it('writes a comment as a line starting with a colon', () => {
    expect(sseComment('keepalive')).toBe(': keepalive\n\n');
  });

  it('keeps a comment on one line', () => {
    expect(sseComment('a\nevent: fake\r\nb')).toBe(': a event: fake b\n\n');
  });

  it('writes the reconnect delay as whole milliseconds', () => {
    expect(sseRetry(3000)).toBe('retry: 3000\n\n');
    expect(sseRetry(2500.9)).toBe('retry: 2500\n\n');
    expect(sseRetry(-5)).toBe('retry: 0\n\n');
  });
});
