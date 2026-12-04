import {checkRemember} from './memory-inbox';

/** Shared log/refusal boundary: message only, no stack/cause or credential-bearing text. */
export function spawnFailureMessage(cause: unknown): string {
  const raw = typeof cause === 'string' ? cause
    : typeof cause === 'object' && cause !== null && 'message' in cause && typeof cause.message === 'string' ? cause.message : '';
  const line = raw.split(/[\r\n]/, 1)[0]!.trim();
  if (!line) return 'Unknown spawn failure';
  // Check before truncating, so a secret cannot be cut into an unrecognizable prefix.
  if (/(password|passwd|secret|token|authorization|cookie|credential|api[ _-]?key|private[ _-]?key)|\bbearer\s+\S+|[a-z][a-z\d+.-]*:\/\/[^\s/]*@/i.test(line)
    || !checkRemember(line.slice(0, 2000)).ok)
    return 'Spawn failure message withheld (possible credentials)';
  return line.length > 300 ? line.slice(0, 299) + '…' : line;
}
