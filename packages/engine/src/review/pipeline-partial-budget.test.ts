import { describe, expect, it } from 'vitest';
import type { MergePilotConfig } from '../config/schema.js';
import { estimateTokens } from './budget.js';
import type { RepositoryContextFile } from './context.js';
import type { ReviewModel, ReviewModelRequest } from './model.js';
import { runReview, type PrFile } from './pipeline.js';
import { makeAnswerJson, makeConfig } from './pipeline.fixtures.js';

function patchLines(lines: number): string {
  return [`@@ -0,0 +1,${lines} @@`, ...Array.from({ length: lines }, (_, i) => `+export const v${i} = ${i};`)].join('\n');
}

function recorder(): { model: ReviewModel; requests: ReviewModelRequest[] } {
  const requests: ReviewModelRequest[] = [];
  return {
    requests,
    model: {
      label: 'fake:partial-budget',
      outputTokensFor: (max) => max,
      generate: async (req) => {
        requests.push(req);
        return { text: makeAnswerJson([]), finishReason: 'stop' };
      },
    },
  };
}

describe('runReview — partial batch coverage under budget.maxInputTokens (ADR-0057)', () => {
  it('reviews fitting batches when total tokens exceed maxInputTokens and keeps dropped context in leftOut', async () => {
    const files: PrFile[] = [
      { path: 'src/a.ts', status: 'added', patch: patchLines(60), changes: 60 },
      { path: 'src/b.ts', status: 'added', patch: patchLines(60), changes: 60 },
      { path: 'src/c.ts', status: 'added', patch: patchLines(60), changes: 60 },
    ];
    const base = makeConfig();
    const review: MergePilotConfig['review'] = { ...base.review, maxPromptTokens: 1, batchTokens: 450, contextTokens: 10_000, batchContextTokens: 500 };
    const baseline = recorder();
    await runReview({
      config: makeConfig({ review, budget: { perReviewUsd: 5, maxInputTokens: 200_000 } }),
      pr: { title: 'Big PR', body: '' },
      files,
      rulesFiles: [],
      model: baseline.model,
      knownSecrets: [],
    });
    expect(baseline.requests).toHaveLength(3);
    const twoBatchLimit = baseline.requests.slice(0, 2).reduce((s, r) => s + estimateTokens(r.system + r.user), 0) + 120;

    const contextFiles: RepositoryContextFile[] = [
      { path: 'src/a-dep.ts', content: 'export const a = 1;', reason: 'import', kind: 'import', forPaths: ['src/a.ts'] },
      { path: 'src/c-dep.ts', content: 'export const c = 1;', reason: 'import', kind: 'import', forPaths: ['src/c.ts'] },
    ];
    const bounded = recorder();
    const result = await runReview({
      config: makeConfig({ review, budget: { perReviewUsd: 5, maxInputTokens: twoBatchLimit } }),
      pr: { title: 'Big PR', body: '' },
      files,
      rulesFiles: [],
      contextFiles,
      model: bounded.model,
      knownSecrets: [],
    });

    expect(bounded.requests).toHaveLength(2);
    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.complete).toBe(false);
      expect(result.result.incompleteReasons).toHaveLength(1);
      expect(result.result.incompleteReasons[0]).toContain('batch 3 (src/c.ts): skipped:');
      expect(result.context?.sent).toContain('src/a-dep.ts');
      expect(result.context?.sent).not.toContain('src/c-dep.ts');
      expect(result.context?.leftOut).toContain('src/c-dep.ts');
    }
  });

  it('switches to batches automatically when maxInputTokens is below maxPromptTokens on multi-file PRs', async () => {
    const files: PrFile[] = [
      { path: 'src/f0.ts', status: 'added', patch: patchLines(80), changes: 80 },
      { path: 'src/f1.ts', status: 'added', patch: patchLines(80), changes: 80 },
      { path: 'src/f2.ts', status: 'added', patch: patchLines(80), changes: 80 },
    ];
    const base = makeConfig();
    const probe = recorder();
    const probeConfig = makeConfig({
      review: { ...base.review, maxPromptTokens: 1, batchTokens: 600 },
      budget: { perReviewUsd: 5, maxInputTokens: 200_000 },
    });
    await runReview({ config: probeConfig, pr: { title: 'T', body: '' }, files, rulesFiles: [], model: probe.model, knownSecrets: [] });
    const firstReq = probe.requests[0]!;
    const oneBatchLimit = estimateTokens(firstReq.system + firstReq.user) + 120;

    const { model, requests } = recorder();
    const config = makeConfig({
      // maxPromptTokens (90k) is larger than the whole PR, yet maxInputTokens triggers batch splitting.
      review: { ...base.review, maxPromptTokens: 90_000, batchTokens: 600 },
      budget: { perReviewUsd: 5, maxInputTokens: oneBatchLimit },
    });
    const result = await runReview({ config, pr: { title: 'T', body: '' }, files, rulesFiles: [], model, knownSecrets: [] });

    expect(result.status).toBe('completed');
    expect(requests.length).toBeGreaterThanOrEqual(1);
    if (result.status === 'completed') {
      expect(result.complete).toBe(false);
      expect(result.result.incompleteReasons.some((r) => r.includes('maxInputTokens limit'))).toBe(true);
    }
  });

  it('returns skipped-budget with zero calls when no batch fits individually', async () => {
    const files: PrFile[] = [
      { path: 'src/a.ts', status: 'added', patch: patchLines(60), changes: 60 },
      { path: 'src/b.ts', status: 'added', patch: patchLines(60), changes: 60 },
    ];
    const base = makeConfig();
    const { model, requests } = recorder();
    const result = await runReview({
      config: makeConfig({ review: { ...base.review, maxPromptTokens: 1, batchTokens: 500 }, budget: { perReviewUsd: 5, maxInputTokens: 500 } }),
      pr: { title: 'T', body: '' },
      files,
      rulesFiles: [],
      model,
      knownSecrets: [],
    });

    expect(result.status).toBe('skipped-budget');
    expect(requests).toHaveLength(0);
  });

  it('preserves leftOut context for an added file in a dropped batch instead of marking it shownAsPatch', async () => {
    const files: PrFile[] = [
      { path: 'src/a.ts', status: 'added', patch: patchLines(60), changes: 60 },
      { path: 'src/c.ts', status: 'added', patch: patchLines(60), changes: 60 },
      { path: 'src/d.ts', status: 'added', patch: patchLines(60), changes: 60 },
    ];
    const base = makeConfig();
    const review: MergePilotConfig['review'] = { ...base.review, maxPromptTokens: 1, batchTokens: 450, contextTokens: 10_000, batchContextTokens: 500 };
    const baseline = recorder();
    await runReview({
      config: makeConfig({ review, budget: { perReviewUsd: 5, maxInputTokens: 200_000 } }),
      pr: { title: 'Big PR', body: '' },
      files,
      rulesFiles: [],
      model: baseline.model,
      knownSecrets: [],
    });
    const oneBatchLimit = estimateTokens(baseline.requests[0]!.system + baseline.requests[0]!.user) + 80;

    // src/c.ts is an added file offered as import context for dropped src/d.ts: whole() must not hide it from leftOut.
    const contextFiles: RepositoryContextFile[] = [
      { path: 'src/c.ts', content: 'export const c = 1;', reason: 'import', kind: 'import', forPaths: ['src/d.ts'] },
    ];
    const bounded = recorder();
    const result = await runReview({
      config: makeConfig({ review, budget: { perReviewUsd: 5, maxInputTokens: oneBatchLimit } }),
      pr: { title: 'Big PR', body: '' },
      files,
      rulesFiles: [],
      contextFiles,
      model: bounded.model,
      knownSecrets: [],
    });

    expect(bounded.requests).toHaveLength(1);
    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.context?.leftOut).toContain('src/c.ts');
    }
  });

  it('re-verifies kept batches after dropped batches expand manifest text to not reviewed', async () => {
    const files: PrFile[] = Array.from({ length: 8 }, (_, i) => ({
      path: `src/m${i}.ts`,
      status: 'added' as const,
      patch: patchLines(60),
      changes: 60,
    }));
    const base = makeConfig();
    const review: MergePilotConfig['review'] = { ...base.review, maxPromptTokens: 1, batchTokens: 450 };
    const probe = recorder();
    await runReview({
      config: makeConfig({ review, budget: { perReviewUsd: 5, maxInputTokens: 200_000 } }),
      pr: { title: 'Manifest growth', body: '' },
      files,
      rulesFiles: [],
      model: probe.model,
      knownSecrets: [],
    });
    expect(probe.requests).toHaveLength(8);
    // Two batches fit under "batch N" labels, but changing 6 trailing entries to "not reviewed" adds ~15 tokens.
    const tightLimit = probe.requests.slice(0, 2).reduce((s, r) => s + estimateTokens(r.system + r.user), 0) + 1;

    const bounded = recorder();
    const result = await runReview({
      config: makeConfig({ review, budget: { perReviewUsd: 5, maxInputTokens: tightLimit } }),
      pr: { title: 'Manifest growth', body: '' },
      files,
      rulesFiles: [],
      model: bounded.model,
      knownSecrets: [],
    });

    const totalActualTokens = bounded.requests.reduce((s, r) => s + estimateTokens(r.system + r.user), 0);
    expect(totalActualTokens).toBeLessThanOrEqual(tightLimit);
    expect(bounded.requests).toHaveLength(1);
    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.complete).toBe(false);
      expect(result.result.incompleteReasons.some((r) => r.startsWith('batch 2 ('))).toBe(true);
    }
  });
});
