import { describe, expect, it } from 'vitest';
import { memoryTopics } from './Memory';

describe('memory index', () => {
  it('extracts titles, paths and one-line hooks from notes', () => {
    expect(memoryTopics('# Index\n- [First](first.md) — First hook\n- [Second](second.md) - Second hook\n')).toEqual([
      {title:'First', path:'first.md', hook:'First hook'},
      {title:'Second', path:'second.md', hook:'Second hook'},
    ]);
  });
});
