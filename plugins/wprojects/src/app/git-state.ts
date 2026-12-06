// Task Board git icon: one definition of how far a task's change got (shape) and what is in the way (badge).
// Pure; the adapter maps host rows to GitFacts, so no host contract shape reaches this file.
import type {OcticonName} from './octicons';
import {t} from './strings';

/** Working tree and branch of the task root's environment, compared with its merge base. */
export interface GitBranchFacts {uncommitted:boolean;files:number;ahead:number;unmerged:boolean}
export interface GitPrFacts {number:number;url:string;state:'draft'|'open'|'merged'|'closed';checks:'passing'|'failing'|'pending'|'none';failed:number;conflicts:boolean}
/** `known` is false while the branch state is loading, unavailable or failed: nothing may be concluded from its absence. */
export interface GitFacts {known:boolean;branch?:GitBranchFacts;pr?:GitPrFacts}
/** A task with no environment, or a non-git one: known, and nothing to land. */
export const NO_GIT:GitFacts={known:true};

export type GitShape='edits'|'branch'|'draft'|'open'|'merged'|'closed';
export type GitBadge='conflict'|'ciFailed'|'uncommitted'|'ciRunning'|'checksPassed';
export type GitTone='warn'|'ok'|'merged'|'bad'|'run'|'muted';
export interface GitStage {shape:GitShape;badge?:GitBadge;lead:string;detail:string;url?:string}

export const GIT_SHAPES:Readonly<Record<GitShape,{icon:OcticonName;tone:GitTone}>>={
 edits:{icon:'diff-modified',tone:'warn'},branch:{icon:'git-branch',tone:'muted'},draft:{icon:'git-pull-request-draft',tone:'muted'},
 open:{icon:'git-pull-request',tone:'ok'},merged:{icon:'git-merge',tone:'merged'},closed:{icon:'git-pull-request-closed',tone:'bad'},
};
/** A badge without an icon is drawn by CSS: the amber dot and the running spinner. */
export const GIT_BADGES:Readonly<Record<GitBadge,{icon?:OcticonName;tone:GitTone}>>={
 conflict:{icon:'alert',tone:'bad'},ciFailed:{icon:'x-circle-fill',tone:'bad'},uncommitted:{tone:'warn'},ciRunning:{tone:'run'},checksPassed:{icon:'check-circle-fill',tone:'ok'},
};

const plural=(n:number,one:'git.fileOne'|'git.commitOne'|'git.checkOne',many:'git.fileMany'|'git.commitMany'|'git.checkMany')=>t(n===1?one:many,{n});

/** Where the change stands. `working` drops the Uncommitted badge: uncommitted work mid-task is normal. */
export function gitStage(facts:GitFacts|undefined,working:boolean):GitStage|null {
 const b=facts?.branch,pr=facts?.pr;
 const shape:GitShape|null=pr?pr.state:b?.unmerged?'branch':b?.uncommitted?'edits':null;
 if(!shape)return null;
 const live=pr&&(shape==='draft'||shape==='open');
 const dirty=!working&&shape!=='edits'&&!!b?.uncommitted;
 const badge:GitBadge|undefined=live&&pr.conflicts?'conflict':live&&pr.checks==='failing'?'ciFailed':dirty?'uncommitted':live&&pr.checks==='pending'?'ciRunning':live&&pr.checks==='passing'?'checksPassed':undefined;
 if(!pr){
  if(shape==='edits')return {shape,lead:t('git.uncommitted'),detail:t('git.noCommits',{files:plural(b!.files,'git.fileOne','git.fileMany')})};
  const commits=plural(b!.ahead,'git.commitOne','git.commitMany');
  return {shape,...(badge?{badge}:{}),lead:t('git.branch'),detail:t(dirty?'git.noPrDirty':'git.noPr',{commits})};
 }
 const lead=t(shape==='draft'?'git.draftPr':'git.pr',{n:pr.number});
 const state=shape==='merged'?t('git.merged'):shape==='closed'?t('git.closed'):badge==='conflict'?t('git.conflict'):badge==='ciFailed'?t('git.ciFailed',{checks:plural(pr.failed,'git.checkOne','git.checkMany')})
  :pr.checks==='pending'?t('git.ciRunning'):pr.checks==='passing'?t('git.checksPassed'):t(shape==='draft'?'git.draft':'git.open');
 return {shape,...(badge?{badge}:{}),lead,detail:dirty?t('git.andDirty',{state}):state,url:pr.url};
}

/** The row icon: absent when there is nothing to land, and while Working for the local stages. */
export function gitIcon(facts:GitFacts|undefined,working:boolean):GitStage|null {
 const stage=gitStage(facts,working);
 return stage&&working&&(stage.shape==='edits'||stage.shape==='branch')?null:stage;
}

const clean=(stage:GitStage|null)=>!stage||stage.shape==='merged'&&!stage.badge;
/**
 * Close merged: the task's change is shown to have reached its base, by a known branch with nothing unmerged or uncommitted, or a
 * clean Merged pull request. A task with no git at all (no environment, or a non-git one) shows nothing merged and never qualifies.
 */
export function merged(facts:GitFacts|undefined):boolean {
 return !!facts?.known&&(!!facts.branch||facts.pr?.state==='merged')&&clean(gitStage(facts,false));
}
/** Something is visibly left to land, whether or not the branch state is known; never the mere absence of knowledge. */
export function holds(facts:GitFacts|undefined):boolean {
 return !clean(gitStage(facts,false));
}

/** `reached` marks the nodes up to the current stage; the line before a node is drawn reached with it. */
export interface TrackNode {icon:OcticonName;tone:GitTone|'pending';reached:boolean}
const TRACK:readonly OcticonName[]=['diff-modified','git-commit','git-pull-request','check','git-merge'];
const REACHED:Readonly<Record<GitShape,number>>={edits:0,branch:1,draft:2,open:2,closed:2,merged:4};
const BLOCKS:Readonly<Record<GitBadge,number>>={uncommitted:0,ciFailed:3,ciRunning:3,checksPassed:3,conflict:4};
/** Edits · Commit · PR · CI · Merge: reached nodes muted, the current stage in its tone, the blocker toning its own node. */
export function landingTrack(stage:GitStage):TrackNode[] {
 const at=REACHED[stage.shape];
 const nodes=TRACK.map<TrackNode>((icon,i)=>({icon,tone:i<=at?'muted':'pending',reached:i<=at}));
 nodes[at]={icon:at===2?GIT_SHAPES[stage.shape].icon:TRACK[at]!,tone:GIT_SHAPES[stage.shape].tone,reached:true};
 if(stage.badge)nodes[BLOCKS[stage.badge]]={...nodes[BLOCKS[stage.badge]]!,tone:GIT_BADGES[stage.badge].tone};
 return nodes;
}
