import {describe,expect,it} from 'vitest';
import {gitIcon,gitStage,holds,landingTrack,merged,NO_GIT,type GitBranchFacts,type GitFacts,type GitPrFacts} from './git-state';

const branch=(over:Partial<GitBranchFacts>={}):GitBranchFacts=>({uncommitted:false,files:0,ahead:0,unmerged:false,...over});
const pr=(over:Partial<GitPrFacts>={}):GitPrFacts=>({number:479,url:'https://example.invalid/pull/479',state:'open',checks:'none',failed:0,conflicts:false,...over});
const facts=(b?:Partial<GitBranchFacts>,p?:Partial<GitPrFacts>):GitFacts=>({known:true,branch:branch(b),...(p?{pr:pr(p)}:{})});
const read=(f:GitFacts,working=false)=>{const s=gitIcon(f,working);return s&&[s.shape,s.badge??'-',`${s.lead} · ${s.detail}`].join(' | ');};

describe('git icon',()=>{
 it('shows nothing when there is nothing to land',()=>{
  expect(gitIcon(undefined,false)).toBeNull();
  expect(gitIcon(NO_GIT,false)).toBeNull();
  expect(gitIcon(facts(),false)).toBeNull();
 });
 it('reads the local stages, counting untracked files as edits',()=>{
  expect(read(facts({uncommitted:true,files:5}))).toBe('edits | - | Uncommitted · 5 files, no commits yet');
  expect(read(facts({uncommitted:true,files:1}))).toBe('edits | - | Uncommitted · 1 file, no commits yet');
  expect(read(facts({unmerged:true,ahead:2}))).toBe('branch | - | Branch · 2 commits, no PR');
  expect(read(facts({unmerged:true,ahead:1,uncommitted:true,files:3}))).toBe('branch | uncommitted | Branch · 1 commit and uncommitted edits, no PR');
 });
 it('hides the local stages and the Uncommitted badge while Working',()=>{
  expect(gitIcon(facts({uncommitted:true,files:5}),true)).toBeNull();
  expect(gitIcon(facts({unmerged:true,ahead:2,uncommitted:true}),true)).toBeNull();
  expect(read(facts({unmerged:true,ahead:2,uncommitted:true},{checks:'pending'}),true)).toBe('open | ciRunning | PR #479 · CI running');
  expect(read(facts({unmerged:true,ahead:2,uncommitted:true},{}),true)).toBe('open | - | PR #479 · open');
 });
 it('takes the shape from the pull request and one badge by priority',()=>{
  expect(read(facts({},{state:'draft'}))).toBe('draft | - | Draft PR #479 · draft');
  expect(read(facts({},{checks:'passing'}))).toBe('open | checksPassed | PR #479 · checks passed');
  expect(read(facts({uncommitted:true},{checks:'passing'}))).toBe('open | uncommitted | PR #479 · checks passed, uncommitted edits');
  expect(read(facts({uncommitted:true},{checks:'pending'}))).toBe('open | uncommitted | PR #479 · CI running, uncommitted edits');
  expect(read(facts({uncommitted:true},{checks:'failing',failed:2}))).toBe('open | ciFailed | PR #479 · CI failed, 2 checks, uncommitted edits');
  expect(read(facts({uncommitted:true},{checks:'failing',failed:1,conflicts:true}))).toBe('open | conflict | PR #479 · merge conflicts, uncommitted edits');
 });
 it('gives a merged or closed pull request no CI badge and keeps the link',()=>{
  expect(read(facts({},{state:'merged',checks:'failing',conflicts:true}))).toBe('merged | - | PR #479 · merged');
  expect(read(facts({},{state:'closed',checks:'pending'}))).toBe('closed | - | PR #479 · closed, not merged');
  expect(read(facts({uncommitted:true},{state:'merged'}))).toBe('merged | uncommitted | PR #479 · merged, uncommitted edits');
  expect(gitIcon(facts({},{state:'merged'}),false)?.url).toBe('https://example.invalid/pull/479');
  expect(gitIcon(facts({unmerged:true,ahead:2}),false)?.url).toBeUndefined();
 });
 it('shows a pull request even when the branch state is unknown',()=>{
  expect(read({known:false,pr:pr({checks:'failing',failed:3})})).toBe('open | ciFailed | PR #479 · CI failed, 3 checks');
 });
});

describe('merged',()=>{
 it('is true only for a known branch with nothing left, or a clean Merged',()=>{
  expect(merged(NO_GIT)).toBe(false);
  expect(merged({known:true,pr:pr({state:'merged'})})).toBe(true);
  expect(merged(facts())).toBe(true);
  expect(merged(facts({unmerged:true,ahead:3},{state:'merged'}))).toBe(true);
  expect(merged(facts({uncommitted:true},{state:'merged'}))).toBe(false);
  expect(merged(facts({uncommitted:true,files:1}))).toBe(false);
  expect(merged(facts({unmerged:true,ahead:1}))).toBe(false);
  expect(merged(facts({},{state:'open',checks:'passing'}))).toBe(false);
  expect(merged(facts({},{state:'closed'}))).toBe(false);
 });
 it('never concludes from an unknown state',()=>{
  expect(merged(undefined)).toBe(false);
  expect(merged({known:false})).toBe(false);
  expect(merged({known:false,pr:pr({state:'merged'})})).toBe(false);
 });
});

describe('holds',()=>{
 it('is true when something is visibly left to land, known or not',()=>{
  expect(holds(facts({uncommitted:true,files:1}))).toBe(true);
  expect(holds(facts({unmerged:true,ahead:1}))).toBe(true);
  expect(holds(facts({uncommitted:true},{state:'merged'}))).toBe(true);
  expect(holds({known:false,pr:pr()})).toBe(true);
  expect(holds({known:false,branch:branch({unmerged:true,ahead:1})})).toBe(true);
 });
 it('is false for nothing to show or a clean Merged, and never follows from not knowing',()=>{
  expect(holds(undefined)).toBe(false);
  expect(holds({known:false})).toBe(false);
  expect(holds(NO_GIT)).toBe(false);
  expect(holds(facts())).toBe(false);
  expect(holds(facts({},{state:'merged'}))).toBe(false);
  expect(holds({known:false,pr:pr({state:'merged'})})).toBe(false);
 });
});

describe('landing track',()=>{
 const track=(f:GitFacts,working=false)=>landingTrack(gitStage(f,working)!).map(n=>`${n.icon}:${n.tone}`);
 it('mutes reached nodes and tones the current stage',()=>{
  expect(track(facts({uncommitted:true,files:2}))).toEqual(['diff-modified:warn','git-commit:pending','git-pull-request:pending','check:pending','git-merge:pending']);
  expect(track(facts({unmerged:true,ahead:1}))).toEqual(['diff-modified:muted','git-commit:muted','git-pull-request:pending','check:pending','git-merge:pending']);
  expect(track(facts({},{state:'merged'}))).toEqual(['diff-modified:muted','git-commit:muted','git-pull-request:muted','check:muted','git-merge:merged']);
  expect(track(facts({},{state:'closed'}))[2]).toBe('git-pull-request-closed:bad');
 });
 it('tones the node the blocker sits on',()=>{
  expect(track(facts({},{checks:'failing',failed:2}))).toEqual(['diff-modified:muted','git-commit:muted','git-pull-request:ok','check:bad','git-merge:pending']);
  expect(track(facts({},{state:'draft',checks:'pending'}))).toEqual(['diff-modified:muted','git-commit:muted','git-pull-request-draft:muted','check:run','git-merge:pending']);
  expect(track(facts({},{conflicts:true}))[4]).toBe('git-merge:bad');
  expect(track(facts({unmerged:true,ahead:1,uncommitted:true}))[0]).toBe('diff-modified:warn');
 });
 it('marks reached nodes by stage alone, never by a blocker ahead of it',()=>{
  expect(landingTrack(gitStage(facts({},{checks:'failing',failed:1}),false)!).map(n=>n.reached)).toEqual([true,true,true,false,false]);
  expect(landingTrack(gitStage(facts({},{conflicts:true}),false)!).map(n=>n.reached)).toEqual([true,true,true,false,false]);
  expect(landingTrack(gitStage(facts({},{state:'merged'}),false)!).every(n=>n.reached)).toBe(true);
 });
 it('is shown while Working, without flagging uncommitted work',()=>{
  expect(track(facts({unmerged:true,ahead:1,uncommitted:true}),true)).toEqual(['diff-modified:muted','git-commit:muted','git-pull-request:pending','check:pending','git-merge:pending']);
 });
});
