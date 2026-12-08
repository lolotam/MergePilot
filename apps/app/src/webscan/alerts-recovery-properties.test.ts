import { describe, expect, it } from 'vitest';
import { planAlertRecovery } from './alerts-recovery.js';
import { proofFor, recoveryInput } from './alerts-recovery.fixtures.js';

function shuffledOrdinals(count: number, seed: number): number[] {
  const ordinals = Array.from({ length: count }, (_, ordinal) => ordinal);
  let state = seed + 1;
  for (let i = count - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const swap = state % (i + 1);
    [ordinals[i], ordinals[swap]] = [ordinals[swap]!, ordinals[i]!];
  }
  return ordinals;
}

describe('lossless recovery partition properties (deterministic fake inputs)', () => {
  // Boundaries include empty/one, below/at/over capacity; later seeds vary the full partition.
  it.each(Array.from({ length: 128 }, (_, seed) => seed))('preserves ordinal and history bijection for seed %i', (seed) => {
    const count = [0, 1, 49, 50, 51, 100][seed % 6]! + (seed < 6 ? 0 : seed % 11);
    const input = recoveryInput(count);
    for (const [ordinal, episode] of input.snapshot.episodes.entries()) {
      Object.assign(episode, { legacyExtra: { ordinal, observations: ['untouched'] } });
      if (ordinal % 2 === 0) delete episode.createdAt;
    }
    const ordinals = shuffledOrdinals(count, seed);
    const activeCount = Math.min(50, count, seed % 51);
    input.draft.activeOrdinals = ordinals.slice(0, activeCount);
    input.draft.archive = ordinals.slice(activeCount).map((ordinal) => ({
      ordinal,
      proof: proofFor(input.snapshot, ordinal),
    }));
    input.work = [...input.work].reverse();
    const original = structuredClone(input);
    const proposal = planAlertRecovery(input);
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) throw new Error(`Unexpected blocked fake partition ${seed}`);
    const combined = [...proposal.plan.active, ...proposal.plan.archive].sort((a, b) => a.ordinal - b.ordinal);
    expect(combined.map((entry) => entry.ordinal)).toEqual(Array.from({ length: count }, (_, i) => i));
    expect(combined.map((entry) => entry.episode)).toEqual(input.snapshot.episodes);
    expect(proposal.plan.active).toHaveLength(activeCount);
    expect(proposal.plan.archive).toHaveLength(count - activeCount);
    expect(proposal.plan.context).toEqual(input.snapshot.context);
    expect(input).toEqual(original);
    for (const entry of combined) expect(entry.episode).not.toBe(input.snapshot.episodes[entry.ordinal]);

    // Input order is not evidence: reordering both destinations gives the same canonical plan.
    input.draft.activeOrdinals = [...input.draft.activeOrdinals].reverse();
    input.draft.archive = [...input.draft.archive].reverse();
    expect(planAlertRecovery(input)).toEqual(proposal);
    if (count > 0) {
      if (input.draft.archive.length > 0) input.draft.archive = input.draft.archive.slice(1);
      else input.draft.activeOrdinals = input.draft.activeOrdinals.slice(1);
      expect(planAlertRecovery(input)).toEqual({ ok: false, reason: 'invalid_partition' });
    }
  });

  it.each(Array.from({ length: 51 }, (_, ordinal) => ordinal))('never drops unsafe ordinal %i to meet the cap', (ordinal) => {
    const input = recoveryInput();
    input.work[ordinal]!.status = 'pending';
    expect(planAlertRecovery(input)).toEqual({ ok: false, reason: 'pending_work', ordinal });
    input.work[ordinal]!.status = 'ambiguous';
    expect(planAlertRecovery(input)).toEqual({ ok: false, reason: 'ambiguous_delivery', ordinal });
  });

  it('retains all unsafe entries when none can be archived', () => {
    const input = recoveryInput();
    for (const work of input.work) work.status = 'unknown';
    const original = structuredClone(input);
    expect(planAlertRecovery(input)).toEqual({ ok: false, reason: 'unknown_work', ordinal: 0 });
    expect(input).toEqual(original);
    expect(input.snapshot.episodes).toHaveLength(51);
  });
});
