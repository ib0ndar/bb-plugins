export function goalText(markdown: string): string {
  return markdown.replace(/^# Project goal[ \t]*\r?\n(?:[ \t]*\r?\n)*/i, '');
}
