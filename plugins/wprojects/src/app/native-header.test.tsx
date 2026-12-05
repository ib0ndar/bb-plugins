// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { loadPluginApp } from '@get-bb/plugin-sdk/testing/app';

it('keeps the Tasks header slot with menu-only thread actions', async () => {
  const app = await loadPluginApp(() => import('./index'));
  expect(app.threadActions.filter(action => action.placement === 'header')).toHaveLength(0);
  expect(app.threadHeaderActions).toHaveLength(1);
});
