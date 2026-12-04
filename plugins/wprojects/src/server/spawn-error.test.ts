import {describe, expect, it} from 'vitest';
import {spawnFailureMessage} from './spawn-error';

describe('spawn failure message', () => {
  it('keeps only a bounded message line, never the stack or nested cause', () => {
    const error = new Error('Readback failed\n    at private/path.ts:5', {cause: new Error('private cause')});
    expect(spawnFailureMessage(error)).toBe('Readback failed');
    expect(spawnFailureMessage(new Error('x'.repeat(500)))).toHaveLength(300);
    expect(spawnFailureMessage({stack:'private stack'})).toBe('Unknown spawn failure');
  });
  it.each(['refresh_token=abc', 'client_secret=abc', 'OPENAI_API_KEY=abc123', 'accessToken: abc', 'Bearer abcdef123456', 'password=hunter2', 'Authorization: Bearer private-value', 'token=private-value', 'https://user:password@example.test', 'sk-' + 'a'.repeat(32)])('withholds credential-bearing messages: %s', message => {
    expect(spawnFailureMessage(new Error(message))).toBe('Spawn failure message withheld (possible credentials)');
  });
});
