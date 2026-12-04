import { describe, expect, it } from 'vitest';
import { resultLine, resultPreview, RESULT_PREVIEW_MAX } from './report-message';

describe('result line', () => {
  it('takes the first substantive paragraph, drops the STATE prefix and collapses whitespace', () => {
    expect(resultLine('STATE: done — Fixed the redirect.\n\nDetails follow.', 200)).toBe('Fixed the redirect.');
    expect(resultLine('STATE: done\n\n---\n\nFixed   the\nredirect.', 200)).toBe('Fixed the redirect.');
    expect(resultLine('Working on tests.', 200)).toBe('Working on tests.');
  });
  it('cuts to the limit with an ellipsis and returns empty for no text', () => {
    expect(resultLine('x'.repeat(300), 200)).toHaveLength(200);
    expect(resultLine('x'.repeat(300), 200).endsWith('…')).toBe(true);
    expect(resultLine(null, 200)).toBe('');
    expect(resultLine('  \n\n ---', 200)).toBe('');
  });
});

describe('result preview', () => {
  it('bounds row previews visibly without changing short text', () => {
    expect(RESULT_PREVIEW_MAX).toBe(200);
    for (const text of ['', 'Short result', 'x'.repeat(200)]) expect(resultPreview(text)).toBe(text);
    expect(resultPreview('x'.repeat(201))).toBe('x'.repeat(199)+'…');
    expect(resultPreview('x'.repeat(198)+'😀tail')).toBe('x'.repeat(198)+'…');
  });
});
