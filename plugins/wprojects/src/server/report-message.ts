/** Task-row previews share the RPC and snapshot limit; full reports remain at source. */
export const RESULT_PREVIEW_MAX = 200;
export function resultPreview(text: string): string {
  if (text.length <= RESULT_PREVIEW_MAX) return text;
  const prefix = text.slice(0, RESULT_PREVIEW_MAX - 1).replace(/[\uD800-\uDBFF]$/, '');
  return prefix + '…';
}

/** Fallback result line: the first substantive paragraph of a final message, `STATE:` prefix removed, one line. */
export function resultLine(text: string | null, max: number): string {
  for (const paragraph of (text ?? '').split(/\n\s*\n/)) {
    const line = paragraph.replace(/^\s*STATE:\s*(?:done|blocked|needs-owner)\b\s*[—–-]*\s*/, '').replace(/\s+/g, ' ').trim();
    if (!/[\p{L}\p{N}]/u.test(line)) continue;
    return line.length > max ? line.slice(0, max - 1).trimEnd() + '…' : line;
  }
  return '';
}
