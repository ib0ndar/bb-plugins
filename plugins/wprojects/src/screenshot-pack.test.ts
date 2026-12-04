import { describe, expect, it } from 'vitest';
import { captureMatrix, requireLab } from '../e2e/screenshot-pack-contract';

describe('screenshot pack contract', () => {
  it('rejects missing, daily, and non-lab endpoints', () => {
    expect(() => requireLab({})).toThrow();
    expect(() => requireLab({ BB_SERVER_URL: 'http://127.0.0.1:38900', BB_HOST_DAEMON_PORT: '38911' })).toThrow();
    expect(() => requireLab({ BB_SERVER_URL: 'http://127.0.0.1:38910', BB_HOST_DAEMON_PORT: '38911' })).toThrow();
    expect(() => requireLab({ BB_SERVER_URL: 'http://127.0.0.1:38910', BB_HOST_DAEMON_PORT: '38911', WPROJECTS_SCREENSHOT_ALLOW_SHARED: '1' })).toThrow();
    expect(() => requireLab({ BB_SERVER_URL: 'http://127.0.0.1:38942', BB_HOST_DAEMON_PORT: '38943' })).not.toThrow();
    for (const port of ['38900', '38901']) {
      expect(() => requireLab({ BB_SERVER_URL: `http://127.0.0.1:${port}`, BB_HOST_DAEMON_PORT: '38943', WPROJECTS_SCREENSHOT_ALLOW_SHARED: '1' })).toThrow();
      expect(() => requireLab({ BB_SERVER_URL: 'http://127.0.0.1:38942', BB_HOST_DAEMON_PORT: port, WPROJECTS_SCREENSHOT_ALLOW_SHARED: '1' })).toThrow();
    }
  });
  it('covers each screen at both sizes and themes', () => {
    const matrix = captureMatrix();
    expect(matrix).toHaveLength(8);
    expect(new Set(matrix.map(x => x.name)).size).toBe(8);
    expect(new Set(matrix.map(x => x.screen))).toEqual(new Set(['thread', 'threads-empty']));
    expect(new Set(matrix.map(x => `${x.width}x${x.height}`))).toEqual(new Set(['1680x1000', '390x844']));
    expect(new Set(matrix.map(x => x.theme))).toEqual(new Set(['light', 'dark']));
  });
});
