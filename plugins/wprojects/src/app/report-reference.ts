/** A reference is an untrusted lookup hint; the server must check membership. */
export function reportReference(text: string): {threadId: string; turn: number} | null {
  const match = /^\[Project child report: (thr_[a-zA-Z0-9]+); turn ([1-9][0-9]*)\](?: Report truncated\. Use wprojects_report\.)?$/.exec(text);
  if (!match) return null;
  const turn = Number(match[2]);
  return Number.isSafeInteger(turn) ? {threadId: match[1]!, turn} : null;
}
