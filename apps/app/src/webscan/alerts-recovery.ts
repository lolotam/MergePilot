import { MAX_ALERT_EPISODES_PER_SITE } from './alerts-episodes.js';
import type {
  RecoveryBlockReason,
  RecoveryContext,
  RecoveryDraft,
  RecoveryPlanningInput,
  RecoveryPlanningResult,
  RecoverySnapshot,
  TrustedRecoveryEvidence,
} from './alerts-recovery-types.js';

const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_EVIDENCE_AGE_MS = 5 * 60 * 1000;

function sameContext(left: RecoveryContext, right: RecoveryContext): boolean {
  return (
    left.caseId === right.caseId &&
    left.siteId === right.siteId &&
    left.sourceDigest === right.sourceDigest &&
    left.bindingDigest === right.bindingDigest &&
    left.revision === right.revision &&
    left.dispatchEpoch === right.dispatchEpoch
  );
}

function blocked(reason: RecoveryBlockReason, ordinal?: number): RecoveryPlanningResult {
  return { ok: false, reason, ...(ordinal === undefined ? {} : { ordinal }) };
}

function validOrdinal(ordinal: number, length: number): boolean {
  return Number.isInteger(ordinal) && ordinal >= 0 && ordinal < length;
}

function serializedSourceBytes(episodes: unknown): number | null {
  try {
    const encoded = JSON.stringify(episodes);
    return typeof encoded === 'string' ? Buffer.byteLength(encoded, 'utf8') : null;
  } catch {
    return null;
  }
}

function partitionFailure(snapshot: RecoverySnapshot, draft: RecoveryDraft): RecoveryBlockReason | undefined {
  if (!Array.isArray(draft.activeOrdinals) || !Array.isArray(draft.archive)) return 'invalid_partition';
  if (draft.activeOrdinals.length > MAX_ALERT_EPISODES_PER_SITE) return 'active_capacity';
  const ordinals = [...draft.activeOrdinals, ...draft.archive.map((entry) => entry.ordinal)];
  if (
    ordinals.length !== snapshot.episodes.length ||
    ordinals.some((ordinal) => !validOrdinal(ordinal, snapshot.episodes.length)) ||
    new Set(ordinals).size !== ordinals.length
  ) {
    return 'invalid_partition';
  }
  return undefined;
}

function identityFailure(snapshot: RecoverySnapshot): RecoveryBlockReason | undefined {
  if (!Array.isArray(snapshot.episodes)) return 'invalid_identity';
  const episodeKeys = new Set<string>();
  const issueKeys = new Set<string>();
  for (const episode of snapshot.episodes) {
    if (
      typeof episode !== 'object' ||
      episode === null ||
      typeof episode.episodeKey !== 'string' ||
      typeof episode.issueKey !== 'string' ||
      !episode.episodeKey.trim() ||
      !episode.issueKey.trim()
    ) {
      return 'invalid_identity';
    }
    if (episodeKeys.has(episode.episodeKey) || issueKeys.has(episode.issueKey)) return 'duplicate_identity';
    episodeKeys.add(episode.episodeKey);
    issueKeys.add(episode.issueKey);
  }
  return undefined;
}

function evidenceMatches(evidence: TrustedRecoveryEvidence, input: RecoveryPlanningInput): boolean {
  const episode = input.snapshot.episodes[evidence.ordinal];
  return (
    validOrdinal(evidence.ordinal, input.snapshot.episodes.length) &&
    episode !== undefined &&
    sameContext(evidence.context, input.current) &&
    evidence.episodeKey === episode.episodeKey &&
    evidence.issueKey === episode.issueKey &&
    typeof evidence.reference === 'string' &&
    evidence.reference.trim().length > 0 &&
    Number.isFinite(input.nowMs) &&
    Number.isFinite(evidence.observedAtMs) &&
    Number.isFinite(evidence.validUntilMs) &&
    evidence.observedAtMs <= input.nowMs &&
    input.nowMs < evidence.validUntilMs &&
    input.nowMs - evidence.observedAtMs <= MAX_EVIDENCE_AGE_MS &&
    evidence.validUntilMs - evidence.observedAtMs <= MAX_EVIDENCE_AGE_MS
  );
}

function workFailure(input: RecoveryPlanningInput): RecoveryPlanningResult | undefined {
  if (!Array.isArray(input.work) || input.work.length !== input.snapshot.episodes.length) {
    return blocked('missing_work_evidence');
  }
  const ordinals = new Set<number>();
  for (const evidence of input.work) {
    if (!evidenceMatches(evidence, input) || ordinals.has(evidence.ordinal)) {
      return blocked('invalid_work_evidence');
    }
    ordinals.add(evidence.ordinal);
    if (evidence.status === 'pending') return blocked('pending_work', evidence.ordinal);
    if (evidence.status === 'unknown') return blocked('unknown_work', evidence.ordinal);
    if (evidence.status === 'ambiguous') return blocked('ambiguous_delivery', evidence.ordinal);
    if (evidence.status !== 'clear') return blocked('invalid_work_evidence', evidence.ordinal);
    if (evidence.issueState === 'unknown') return blocked('unknown_issue', evidence.ordinal);
    if (!['none', 'open', 'closed', 'missing'].includes(evidence.issueState)) {
      return blocked('invalid_work_evidence', evidence.ordinal);
    }
  }
  return undefined;
}

/**
 * Computes a pure lossless recovery partition of quarantined episodes. Performs no authentication,
 * reads no clock, and mutates nothing; the boundary must authenticate the operator and revalidate
 * atomically before any persistence.
 */
export function planAlertRecovery(input: RecoveryPlanningInput): RecoveryPlanningResult {
  if (!sameContext(input.snapshot.context, input.current) || !sameContext(input.draft.context, input.current)) {
    return blocked('stale_source');
  }
  const sourceBytes = serializedSourceBytes(input.snapshot.episodes);
  if (sourceBytes === null) return blocked('invalid_identity');
  if (sourceBytes > MAX_SOURCE_BYTES) return blocked('input_too_large');
  const invalidIdentity = identityFailure(input.snapshot);
  if (invalidIdentity) return blocked(invalidIdentity);
  const invalidPartition = partitionFailure(input.snapshot, input.draft);
  if (invalidPartition) return blocked(invalidPartition);
  const invalidWork = workFailure(input);
  if (invalidWork) return invalidWork;

  const archive = [];
  for (const entry of [...input.draft.archive].sort((a, b) => a.ordinal - b.ordinal)) {
    const proof = entry.proof;
    if (!proof) return blocked('missing_archive_proof', entry.ordinal);
    if (proof.ordinal !== entry.ordinal || !evidenceMatches(proof, input)) {
      return blocked('invalid_archive_proof', entry.ordinal);
    }
    if (proof.delivery === 'pending') return blocked('pending_work', entry.ordinal);
    if (proof.delivery !== 'accounted') return blocked('ambiguous_delivery', entry.ordinal);
    if (proof.resolution !== 'fixed' && proof.resolution !== 'resolved-by-exception') {
      return blocked('invalid_archive_proof', entry.ordinal);
    }
    archive.push({
      ordinal: entry.ordinal,
      episode: structuredClone(input.snapshot.episodes[entry.ordinal]!),
      proofReference: proof.reference,
      resolution: proof.resolution,
    });
  }

  return {
    ok: true,
    plan: {
      context: { ...input.snapshot.context },
      active: [...input.draft.activeOrdinals].sort((a, b) => a - b).map((ordinal) => ({
        ordinal,
        episode: structuredClone(input.snapshot.episodes[ordinal]!),
      })),
      archive,
    },
  };
}
