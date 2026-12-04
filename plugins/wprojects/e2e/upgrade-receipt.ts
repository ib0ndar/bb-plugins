/** The upgrade is accepted only when every required observation has passed. */
const requiredChecks = [
  'threads-normal', 'threads-changed', 'threads-disabled', 'sidebar-projects',
  'sidebar-chats', 'project-pin', 'thread-pin', 'reports', 'needs-you',
  'waiting-input', 'state-normal', 'state-changed', 'handler-errors', 'screenshots',
] as const;
export type UpgradePhase = 'before' | 'after-install' | 'after';
type Status = 'pass' | 'fail' | 'missing' | 'known-host-note';
type HostEvidence = {pending: unknown[]; childStatus: string; beforeNeedsYou: Record<string,number>; afterNeedsYou: Record<string,number>};
type Check = { status: Status; detail: string; evidence?: HostEvidence };
type Receipt = { phase: UpgradePhase; previous: string; candidate: string; checks: Record<string, Check> };

export function createReceipt(previous: string, candidate: string, phase: UpgradePhase = 'before'): Receipt {
  if (!previous || !candidate) throw new Error('Both commit identities are required');
  return { phase, previous, candidate, checks: Object.fromEntries(requiredChecks.map(name => [name, { status: 'missing', detail: 'Not checked' }])) };
}

export function recordCheck(receipt: Receipt, name: string, status: Status, detail = ''): void {
  if (!Object.hasOwn(receipt.checks, name)) throw new Error(`Unknown check: ${name}`);
  if (!['pass', 'fail', 'missing'].includes(status) || (status !== 'pass' && !detail.trim())) throw new Error('A failed or missing check needs a reason');
  receipt.checks[name] = { status, detail };
}

export function finishReceipt(receipt: Receipt): boolean {
  return requiredChecks.every(name => {
    const check=receipt.checks[name];
    return check?.status==='pass'||receipt.phase==='after'&&['waiting-input','needs-you'].includes(name)&&check?.status==='known-host-note'&&!!check.detail&&validColdLoss(check.evidence);
  });
}

function validColdLoss(e: HostEvidence | undefined): boolean {
  return !!e&&Array.isArray(e.pending)&&e.pending.length===0&&e.childStatus==='error'&&
    Number.isInteger(e.beforeNeedsYou.normal)&&e.beforeNeedsYou.normal!>=1&&
    Number.isInteger(e.beforeNeedsYou.changed)&&e.beforeNeedsYou.changed!>=0&&
    e.afterNeedsYou.normal===e.beforeNeedsYou.normal!-1&&e.afterNeedsYou.changed===e.beforeNeedsYou.changed;
}
/** The release-install checkpoint must pass before this narrowly evidenced restart note is allowed. */
export function recordColdReloadNote(receipt: Receipt, name: string, installed: Receipt, evidence: HostEvidence): void {
  if(receipt.phase!=='after'||!['waiting-input','needs-you'].includes(name)||installed.phase!=='after-install'||
    installed.previous!==receipt.previous||installed.candidate!==receipt.candidate||!finishReceipt(installed)||!validColdLoss(evidence)) {
    throw Error('Cold reload host note requires a passing install-only receipt and documented pending-question loss');
  }
  receipt.checks[name]={status:'known-host-note',detail:'Controller decision 2026-10-30: service restart ends the live turn; see after-install-receipt.json, pending-after.json and waiting-child-after.json',evidence};
}

/** Baseline feature failures can reproduce an old release, but absent states/screens/log evidence cannot. */
export function finishBaselineReceipt(receipt: Receipt): boolean {
 return receipt.phase==='before'&&['screenshots','state-normal','state-changed','handler-errors'].every(name=>receipt.checks[name]?.status==='pass');
}
