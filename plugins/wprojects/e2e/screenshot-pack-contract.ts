export function requireLab(env: Record<string, string | undefined>): void {
  const match = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(env.BB_SERVER_URL ?? '');
  const server = match ? Number(match[1]) : 0;
  const daemon = Number(env.BB_HOST_DAEMON_PORT);
  if (!match || !Number.isInteger(daemon) || daemon < 1 || daemon > 65535 ||
      server < 1 || server > 65535 || server === daemon ||
      [38900, 38901].some(port => port === server || port === daemon) ||
      [38910, 38911].some(port => port === server || port === daemon)) {
    throw new Error('Screenshot pack requires explicit safe loopback lab endpoints');
  }
  if (env.WPROJECTS_E2E_PROJECT === 'proj_p5a7c58bf3') throw new Error('Forbidden legacy testbed');
}

export function captureMatrix() {
  return [
    { width: 1680, height: 1000, size: 'desktop' },
    { width: 390, height: 844, size: 'phone' },
  ].flatMap(viewport => (['light', 'dark'] as const).flatMap(theme =>
    (['thread', 'threads-empty'] as const).map(screen => ({
      ...viewport, theme, screen, name: `${screen}-${viewport.size}-${theme}.png`,
    }))));
}
