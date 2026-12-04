export function profileDiff(left: unknown, right: unknown, path = ''): string[] {
  if (JSON.stringify(left) === JSON.stringify(right)) return [];
  if (left && right && typeof left === 'object' && typeof right === 'object' && !Array.isArray(left) && !Array.isArray(right)) {
    const a = left as Record<string, unknown>, b = right as Record<string, unknown>;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().flatMap(key => profileDiff(a[key], b[key], path ? `${path}.${key}` : key));
  }
  return [`- ${path}: ${JSON.stringify(left) ?? '(absent)'}`, `+ ${path}: ${JSON.stringify(right) ?? '(absent)'}`];
}
