import type { WebScanAlertEpisode, WebScanAlertIssueState } from './types.js';

/** Supplied by an authenticated persistence boundary, never by an untrusted caller. */
export interface RecoveryContext {
  caseId: string;
  siteId: string;
  sourceDigest: string;
  bindingDigest: string;
  revision: number;
  dispatchEpoch: number;
}

export interface RecoverySnapshot {
  context: RecoveryContext;
  episodes: readonly WebScanAlertEpisode[];
}

/** Assertions supplied by a trusted I/O boundary, not authentication performed by pure code. */
export interface TrustedRecoveryEvidence {
  context: RecoveryContext;
  ordinal: number;
  episodeKey: string;
  issueKey: string;
  reference: string;
  observedAtMs: number;
  validUntilMs: number;
}

export interface TrustedRecoveryWork extends TrustedRecoveryEvidence {
  status: 'clear' | 'pending' | 'unknown' | 'ambiguous';
  issueState: WebScanAlertIssueState;
}

/** Accounted delivery must be established outside this module, not inferred from episode.outcome. */
export interface TrustedArchiveProof extends TrustedRecoveryEvidence {
  resolution: 'fixed' | 'resolved-by-exception';
  delivery: 'accounted' | 'pending' | 'unknown' | 'ambiguous';
}

export interface RecoveryDraft {
  context: RecoveryContext;
  activeOrdinals: readonly number[];
  archive: ReadonlyArray<{ ordinal: number; proof?: TrustedArchiveProof }>;
}

export interface RecoveryPlanningInput {
  snapshot: RecoverySnapshot;
  current: RecoveryContext;
  draft: RecoveryDraft;
  work: readonly TrustedRecoveryWork[];
  /** Supplied server timestamp (ms); this pure module reads no clock. */
  nowMs: number;
}

export interface RecoveryEntry {
  ordinal: number;
  /** Complete cloned episode history, keeping generations, markers, and existing fields intact. */
  episode: WebScanAlertEpisode;
}

/** Pure recovery partition proposal; carries no persistence or authorization authority of its own. */
export interface RecoveryPlan {
  context: RecoveryContext;
  active: RecoveryEntry[];
  archive: Array<
    RecoveryEntry & {
      proofReference: string;
      resolution: TrustedArchiveProof['resolution'];
    }
  >;
}

export type RecoveryBlockReason =
  | 'stale_source'
  | 'input_too_large'
  | 'invalid_identity'
  | 'duplicate_identity'
  | 'active_capacity'
  | 'invalid_partition'
  | 'missing_work_evidence'
  | 'invalid_work_evidence'
  | 'pending_work'
  | 'unknown_work'
  | 'ambiguous_delivery'
  | 'unknown_issue'
  | 'missing_archive_proof'
  | 'invalid_archive_proof';

export type RecoveryPlanningResult =
  | { ok: true; plan: RecoveryPlan }
  | { ok: false; reason: RecoveryBlockReason; ordinal?: number };
