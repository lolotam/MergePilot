/**
 * Fits planned review batches within `budget.maxInputTokens` (ADR-0057): when a PR is split across
 * batches and the full batch plan exceeds `maxInputTokens`, reviews the batches that fit and
 * discloses the skipped batches rather than skipping the entire pull request silently.
 */
import { checkBudget, estimateTokens } from './budget.js';
import { buildBatchPrompt, type ExecuteBatchedReviewInput } from './batch-run.js';
import { describePaths } from './call.js';
import type { ReviewableFileWithPatch } from './split.js';

export type BatchBudgetFitResult =
  | {
      ok: true;
      batches: ReviewableFileWithPatch[][];
      callPromptTokens: number[];
      skippedReasons: string[];
    }
  | {
      ok: false;
      reason: string;
    };

export type BatchPromptArgs = Pick<
  ExecuteBatchedReviewInput,
  'config' | 'pr' | 'rulesFiles' | 'libraryDocs' | 'contextFor' | 'contextSent' | 'manifestFiles' | 'promptLimit'
>;

/**
 * Selects the planned batches that fit within `maxInputTokens` both individually and cumulatively.
 * Drops over-budget batches before `contextSent` is recorded so omitted batches' context never
 * counts as sent.
 */
export function fitBatchesToInputBudget(
  batches: ReviewableFileWithPatch[][],
  maxInputTokens: number,
  promptArgs: BatchPromptArgs,
): BatchBudgetFitResult {
  const keptBatches: ReviewableFileWithPatch[][] = [];
  const skippedReasons: string[] = [];
  let usedTokens = 0;
  let firstRejectReason: string | undefined;

  for (let index = 0; index < batches.length; index++) {
    const batch = batches[index]!;
    const measuredPrompt = buildBatchPrompt({ ...promptArgs, contextSent: undefined, batches }, index);
    const tokens = estimateTokens(measuredPrompt.system + measuredPrompt.user);
    const single = checkBudget({ promptTokens: tokens, maxInputTokens });
    const cumulative = checkBudget({ promptTokens: usedTokens + tokens, maxInputTokens });

    if (!single.ok) {
      firstRejectReason ??= single.reason;
      const label = `batch ${index + 1} (${describePaths(batch.map((file) => file.path))})`;
      skippedReasons.push(`${label}: skipped: ${single.reason}`);
      continue;
    }
    if (!cumulative.ok) {
      firstRejectReason ??= cumulative.reason;
      const label = `batch ${index + 1} (${describePaths(batch.map((file) => file.path))})`;
      skippedReasons.push(`${label}: skipped: ${cumulative.reason}`);
      continue;
    }

    keptBatches.push(batch);
    usedTokens += tokens;
  }

  if (keptBatches.length === 0) {
    return {
      ok: false,
      reason: firstRejectReason ?? `Estimated prompt tokens exceed maxInputTokens limit (${maxInputTokens}).`,
    };
  }

  // Re-build kept batches with `contextSent` and updated batch count so only retained context is tracked.
  const callPromptTokens = keptBatches.map((_, index) => {
    const prompt = buildBatchPrompt({ ...promptArgs, batches: keptBatches }, index);
    return estimateTokens(prompt.system + prompt.user);
  });

  return {
    ok: true,
    batches: keptBatches,
    callPromptTokens,
    skippedReasons,
  };
}
