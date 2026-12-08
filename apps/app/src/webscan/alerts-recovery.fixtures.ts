import type {
  RecoveryContext,
  RecoveryPlanningInput,
  RecoverySnapshot,
  TrustedArchiveProof,
  TrustedRecoveryEvidence,
} from './alerts-recovery-types.js';

export function evidenceFor(snapshot: RecoverySnapshot, ordinal: number): TrustedRecoveryEvidence {
  const episode = snapshot.episodes[ordinal]!;
  return {
    context: { ...snapshot.context },
    ordinal,
    episodeKey: episode.episodeKey,
    issueKey: episode.issueKey,
    reference: `fake-proof-${ordinal}`,
    observedAtMs: 1000,
    validUntilMs: 2000,
  };
}

export function proofFor(snapshot: RecoverySnapshot, ordinal: number): TrustedArchiveProof {
  return { ...evidenceFor(snapshot, ordinal), resolution: 'fixed', delivery: 'accounted' };
}

/** Fake assertions only: this fixture establishes no real authorization or settlement. */
export function recoveryInput(count = 51): RecoveryPlanningInput {
  const context: RecoveryContext = {
    caseId: 'fake-case',
    siteId: 'fake-site',
    sourceDigest: 'a'.repeat(64),
    bindingDigest: 'b'.repeat(64),
    revision: 7,
    dispatchEpoch: 12,
  };
  const snapshot: RecoverySnapshot = {
    context,
    episodes: Array.from({ length: count }, (_, ordinal) => ({
      episodeKey: `episode-${ordinal}`,
      issueKey: `private-group-${ordinal}`,
      state: 'closed',
      occurrenceKeys: [`original-occurrence-${ordinal}`],
      lastChangedAt: '2026-01-01T00:00:00.000Z',
      createdAt: '2025-01-01T00:00:00.000Z',
      generation: ordinal + 9,
      issueState: 'closed',
      issueRequested: true,
      resolved: true,
      outcome: 'fixed',
    })),
  };
  return {
    snapshot,
    current: { ...context },
    nowMs: 1500,
    draft: {
      context: { ...context },
      activeOrdinals: Array.from({ length: Math.min(count, 50) }, (_, i) => i),
      archive: Array.from({ length: Math.max(0, count - 50) }, (_, i) => ({
        ordinal: i + 50,
        proof: proofFor(snapshot, i + 50),
      })),
    },
    work: snapshot.episodes.map((_, ordinal) => ({
      ...evidenceFor(snapshot, ordinal),
      status: 'clear',
      issueState: 'closed',
    })),
  };
}
