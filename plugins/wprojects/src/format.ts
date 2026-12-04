/** Fills `{name}` placeholders. Unknown placeholders are left as written. */
export function formatString(template: string, vars: Readonly<Record<string, string | number>> = {}): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) => (key in vars ? String(vars[key]) : whole));
}
