import { describe, expect, it } from 'vitest';
import { planAlertRecovery } from './alerts-recovery.js';
import { recoveryInput } from './alerts-recovery.fixtures.js';
import type { RecoveryBlockReason, RecoveryPlanningInput } from './alerts-recovery-types.js';

function blocked(input: RecoveryPlanningInput, reason: RecoveryBlockReason): void {
  const before = structuredClone(input);
  expect(planAlertRecovery(input)).toMatchObject({ ok: false, reason });
  expect(input).toEqual(before);
  expect(JSON.stringify(planAlertRecovery(input))).not.toContain('private-group');
}

describe('pure recovery planning at an explicit trusted evidence boundary', () => {
  it('retains all 51 original entries across active and proof-backed archive without resetting history', () => {
    const input = recoveryInput();
    const before = structuredClone(input);
    const result = planAlertRecovery(input);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected a complete internal proposal');
    expect(result.plan.active).toHaveLength(50);
    expect(result.plan.archive).toHaveLength(1);
    expect(result.plan.archive[0]).toMatchObject({
      ordinal: 50,
      episode: input.snapshot.episodes[50],
      proofReference: 'fake-proof-50',
    });
    result.plan.active[0]!.episode.occurrenceKeys.push('consumer-edit');
    result.plan.context.revision++;
    expect(input).toEqual(before);
  });

  it.each(['caseId', 'siteId', 'sourceDigest', 'bindingDigest'] as const)('blocks changed current %s', (field) => {
    const input = recoveryInput();
    input.current[field] = 'changed';
    blocked(input, 'stale_source');
  });

  it.each(['revision', 'dispatchEpoch'] as const)('blocks stale %s', (field) => {
    const input = recoveryInput();
    input.current[field]++;
    blocked(input, 'stale_source');
  });

  it('blocks a draft from another snapshot even when the current context matches the source', () => {
    const input = recoveryInput();
    input.draft.context.sourceDigest = 'different';
    blocked(input, 'stale_source');
  });

  it.each(['episodeKey', 'issueKey'] as const)('blocks duplicate or conflicting %s', (field) => {
    const input = recoveryInput();
    input.snapshot.episodes[1]![field] = input.snapshot.episodes[0]![field];
    blocked(input, 'duplicate_identity');
  });

  it('refuses more than 50 active entries instead of force-trimming', () => {
    const input = recoveryInput();
    input.draft.activeOrdinals = Array.from({ length: 51 }, (_, i) => i);
    input.draft.archive = [];
    blocked(input, 'active_capacity');
  });

  it.each([-1, 0.5, 51, NaN, Infinity])('rejects invalid ordinal %s', (ordinal) => {
    const input = recoveryInput();
    input.draft.activeOrdinals = [ordinal, ...input.draft.activeOrdinals.slice(1)];
    blocked(input, 'invalid_partition');
  });

  it('rejects an omitted original ordinal', () => {
    const input = recoveryInput();
    input.draft.archive = [];
    blocked(input, 'invalid_partition');
  });

  it('rejects duplicate selection across the two destinations', () => {
    const input = recoveryInput();
    input.draft.archive = [{ ordinal: 0, proof: input.draft.archive[0]!.proof }];
    blocked(input, 'invalid_partition');
  });

  it('requires work evidence for every original, including entries retained active', () => {
    const input = recoveryInput();
    input.work = input.work.slice(1);
    blocked(input, 'missing_work_evidence');
  });

  it('rejects duplicate work evidence rather than inferring coverage of another ordinal', () => {
    const input = recoveryInput();
    input.work = [input.work[1]!, ...input.work.slice(1)];
    blocked(input, 'invalid_work_evidence');
  });

  it.each(['identity', 'context', 'expiry', 'reference'] as const)('rejects invalid work %s', (kind) => {
    const input = recoveryInput();
    const work = input.work[0]!;
    if (kind === 'identity') work.issueKey = 'different';
    if (kind === 'context') work.context.revision++;
    if (kind === 'expiry') work.validUntilMs = input.nowMs;
    if (kind === 'reference') work.reference = '';
    blocked(input, 'invalid_work_evidence');
  });

  it.each(['episodeKey', 'issueKey'] as const)('rejects missing %s identity', (field) => {
    const input = recoveryInput();
    input.snapshot.episodes[0]![field] = ' ';
    blocked(input, 'invalid_identity');
  });

  it('rejects non-array or null-element snapshots cleanly without throwing', () => {
    const nonArray = recoveryInput();
    nonArray.snapshot.episodes = null as unknown as never[];
    blocked(nonArray, 'invalid_identity');

    const nullEntry = recoveryInput();
    nullEntry.snapshot.episodes = [null as unknown as never];
    blocked(nullEntry, 'invalid_identity');
  });

  it.each([
    ['pending', 'pending_work'],
    ['unknown', 'unknown_work'],
    ['ambiguous', 'ambiguous_delivery'],
  ] as const)('holds %s work even if that episode would remain active', (status, reason) => {
    const input = recoveryInput();
    input.work[0]!.status = status;
    blocked(input, reason);
  });

  it('blocks unknown current issue state', () => {
    const input = recoveryInput();
    input.work[0]!.issueState = 'unknown';
    blocked(input, 'unknown_issue');
  });

  it('does not treat the stored outcome reservation as an archive proof', () => {
    const input = recoveryInput();
    input.draft.archive = [{ ordinal: 50 }];
    blocked(input, 'missing_archive_proof');
  });

  it.each(['pending', 'unknown', 'ambiguous'] as const)('blocks %s archive delivery', (delivery) => {
    const input = recoveryInput();
    input.draft.archive[0]!.proof!.delivery = delivery;
    blocked(input, delivery === 'pending' ? 'pending_work' : 'ambiguous_delivery');
  });

  it.each(['episodeKey', 'issueKey', 'reference'] as const)('rejects wrong or missing proof %s', (field) => {
    const input = recoveryInput();
    input.draft.archive[0]!.proof![field] = field === 'reference' ? '' : 'wrong';
    blocked(input, 'invalid_archive_proof');
  });

  it('binds an archive proof to its ordinal rather than a different valid entry', () => {
    const input = recoveryInput();
    input.draft.archive[0]!.proof!.ordinal = 49;
    blocked(input, 'invalid_archive_proof');
  });

  it('binds archive proof to the current dispatch epoch', () => {
    const input = recoveryInput();
    input.draft.archive[0]!.proof!.context.dispatchEpoch--;
    blocked(input, 'invalid_archive_proof');
  });

  it.each(['expired', 'future', 'overlong'] as const)('rejects %s archive evidence', (kind) => {
    const input = recoveryInput();
    const proof = input.draft.archive[0]!.proof!;
    if (kind === 'expired') proof.validUntilMs = input.nowMs;
    if (kind === 'future') proof.observedAtMs = input.nowMs + 1;
    if (kind === 'overlong') proof.validUntilMs = proof.observedAtMs + 300001;
    blocked(input, 'invalid_archive_proof');
  });

  it('retains exception resolution as an exception, never as Fixed', () => {
    const input = recoveryInput();
    input.draft.archive[0]!.proof!.resolution = 'resolved-by-exception';
    const result = planAlertRecovery(input);
    expect(result.ok && result.plan.archive[0]!.resolution).toBe('resolved-by-exception');
    expect(result.ok && result.plan.archive[0]!.episode.outcome).toBe('fixed');
  });

  it('refuses oversized snapshots without returning truncated history', () => {
    const input = recoveryInput();
    input.snapshot.episodes[0]!.occurrenceKeys = ['x'.repeat(1024 * 1024)];
    blocked(input, 'input_too_large');
  });
});
