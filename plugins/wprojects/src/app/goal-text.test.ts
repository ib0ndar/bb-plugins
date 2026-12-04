import { expect, it } from 'vitest';
import { goalText } from './goal-text';

it('omits the boilerplate goal heading but keeps the Markdown body', () => {
  expect(goalText('# Project goal\n\nBuild **useful** things.')).toBe('Build **useful** things.');
  expect(goalText('# Another heading\n\nKeep this.')).toBe('# Another heading\n\nKeep this.');
});
