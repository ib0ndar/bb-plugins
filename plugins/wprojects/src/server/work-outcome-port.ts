// Canonical 2a read port (lead thr_8qdtjw7yku, D75; v2 D77 adds readOutcome). Copy verbatim to
// plugins/projects/src/server/work-outcome-port.ts. Implemented by the 2a rebuild;
// consumers (2c, 3a, 3d, 4a) use a fake until 2a lands. Change only via the lead.
export type OutcomeKind = 'result' | 'failure' | 'question' | 'scope-change';

export interface OutcomeRef {
  outcomeId: string;
  kind: OutcomeKind;
  createdAt: number;
}

export interface LatestWorkOutcome {
  latestWorkTurn?: string;
  /** True while the latest native work turn is running. Sole source of "running". */
  running: boolean;
  state: 'outcome' | 'ended-without-report' | 'none';
  /** Newest record of any kind in the latest work turn. */
  outcome?: OutcomeRef;
}

/** Full read of one record by id (display text for cards and panels). */
export interface OutcomeView extends OutcomeRef {
  threadId: string;
  summary: string;
  /** Present only for kind 'question'. */
  question?: string;
}

export interface WorkOutcomePort {
  latestWorkOutcome(projectId: string, threadId: string): Promise<LatestWorkOutcome>;
  /** True if the thread has a record of any kind in any turn (prefix read, early stop). */
  hasAnyOutcome(projectId: string, threadId: string): Promise<boolean>;
  /** One kvGet by id; undefined if absent. */
  readOutcome(projectId: string, outcomeId: string): Promise<OutcomeView | undefined>;
  /** Newest result or failure in any turn; questions and scope-changes never count. */
  latestTerminal(projectId: string, threadId: string): Promise<(OutcomeRef & { kind: 'result' | 'failure' }) | undefined>;
}

// D94 (lead, revises D91): once-delivery-port.ts stays byte-identical to main (a19bc6ce, landed with 3f).
// 2a's extended input type lives in once-delivery.ts as an extension of Parameters<OnceDelivery['deliver']>[0].
