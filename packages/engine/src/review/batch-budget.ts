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
> & {
  resetContext?: (() => void) | undefined;
};

/**
 * Selects the planned batches that fit within `maxInputTokens` both individually and cumulatively,
 * re-verifies the kept set under its updated manifest (`not reviewed` for dropped batches), and
 * resets dry-run context markers before recording only the context of kept batches.
 */
export function fitBatchesToInputBudget(
  batches: ReviewableFileWithPatch[][],
  maxInputTokens: number,
  promptArgs: BatchPromptArgs,
): BatchBudgetFitResult {
  const keptEntries: Array<{ index: number; batch: ReviewableFileWithPatch[] }> = [];
  const skippedByIndex = new Map<number, string>();
  let usedTokens = 0;
  let firstRejectReason: string | undefined;

  const recordSkip = (index: number, batch: ReviewableFileWithPatch[], reason: string) => {
    firstRejectReason ??= reason;
    const label = `batch ${index + 1} (${describePaths(batch.map((file) => file.path))})`;
    skippedByIndex.set(index, `${label}: skipped: ${reason}`);
  };

  for (let index = 0; index < batches.length; index++) {
    const batch = batches[index]!;
    promptArgs.resetContext?.();
    const measuredPrompt = buildBatchPrompt({ ...promptArgs, contextSent: undefined, batches }, index);
    const tokens = estimateTokens(measuredPrompt.system + measuredPrompt.user);
    const single = checkBudget({ promptTokens: tokens, maxInputTokens });
    if (!single.ok) {
      recordSkip(index, batch, single.reason);
      continue;
    }
    const cumulative = checkBudget({ promptTokens: usedTokens + tokens, maxInputTokens });
    if (!cumulative.ok) {
      recordSkip(index, batch, cumulative.reason);
      continue;
    }

    keptEntries.push({ index, batch });
    usedTokens += tokens;
  }

  // Re-verify kept batches using the kept manifest ("not reviewed" can expand slightly over "batch N").
  while (keptEntries.length > 0) {
    promptArgs.resetContext?.();
    const keptOnly = keptEntries.map((entry) => entry.batch);
    let runningTokens = 0;
    let overflowReason: string | undefined;

    for (let idx = 0; idx < keptOnly.length; idx++) {
      const prompt = buildBatchPrompt({ ...promptArgs, contextSent: undefined, batches: keptOnly }, idx);
      const tokens = estimateTokens(prompt.system + prompt.user);
      const single = checkBudget({ promptTokens: tokens, maxInputTokens });
      if (!single.ok) {
        overflowReason = single.reason;
        break;
      }
      const cumulative = checkBudget({ promptTokens: runningTokens + tokens, maxInputTokens });
      if (!cumulative.ok) {
        overflowReason = cumulative.reason;
        break;
      }
      runningTokens += tokens;
    }

    if (!overflowReason) {
      promptArgs.resetContext?.();
      const callPromptTokens = keptOnly.map((_, index) => {
        const prompt = buildBatchPrompt({ ...promptArgs, batches: keptOnly }, index);
        return estimateTokens(prompt.system + prompt.user);
      });
      const skippedReasons = [...skippedByIndex.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, message]) => message);
      return {
        ok: true,
        batches: keptOnly,
        callPromptTokens,
        skippedReasons,
      };
    }

    const dropped = keptEntries.pop()!;
    recordSkip(dropped.index, dropped.batch, overflowReason);
  }

  promptArgs.resetContext?.();
  return {
    ok: false,
    reason: firstRejectReason ?? `Estimated prompt tokens exceed maxInputTokens limit (${maxInputTokens}).`,
  };
}
