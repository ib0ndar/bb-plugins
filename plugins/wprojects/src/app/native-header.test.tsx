// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { loadPluginApp } from '@get-bb/plugin-sdk/testing/app';

it('keeps Threads on the native header without a second usage indicator', async () => {
  const app = await loadPluginApp(() => import('./index'));
  expect(app.threadActions.filter(action => action.placement === 'header').map(action => action.id)).toEqual(['needs-you']);
  expect(app.threadHeaderActions).toHaveLength(1);
});
