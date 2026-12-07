# ADR-0057: Partial Batch Coverage Under Input Token Budget and Root Rules Supply

Status: accepted.

## Context

Three structural gaps caused preventable missed or unreviewed pull requests:

1. **All-or-nothing `budget.maxInputTokens` batch rejection ([ADR-0045](0045-rebuilding-missing-patches.md) rule 3):** When a large PR exceeded `budget.maxInputTokens` across all planned batches combined, or had `maxInputTokens < review.maxPromptTokens`, the pipeline returned `skipped-budget` before sending a single batch, leaving the PR head unreviewed.
2. **Root `AGENTS.md` / `CLAUDE.md` omission on repositories without `.mergepilot.yml` ([ADR-0028](0028-nested-rules-and-verify-disclosure.md)):** The SaaS worker uses empty initial `rulesFiles` when `.mergepilot.yml` is absent and relies on `withNestedRulesFiles`, which only scanned changed subdirectories (`ancestorDirectories`) and omitted the repository root.
3. **Unrecognized `drizzle/meta/` snapshots and unexcluded predecessor reads ([ADR-0045](0045-rebuilding-missing-patches.md), [ADR-0055](0055-skip-patchless-generated-artifacts.md)):** Repositories configured with Drizzle's `drizzle/meta/NNNN_snapshot.json` layout did not match the `migrations/meta/` pattern, and `readSnapshotContents` did not enforce `review.exclude` on discovered predecessor snapshot paths before reading them.

## Decision

1. **Partial batch review over `budget.maxInputTokens`:** Multi-file or splittable PRs whose unbatched prompt exceeds `budget.maxInputTokens` enter capped batching, shrinking the batch cap against `budget.maxInputTokens` when needed. Each planned batch is measured individually and cumulatively against `budget.maxInputTokens` via `fitBatchesToInputBudget`. Only the batches that fit are kept and mark their repository context as sent; over-budget batches are disclosed in `incompleteReasons` (leaving `complete: false` / `status=partial`). Only when zero batches fit does the review return `skipped-budget`.
2. **Always supply root `AGENTS.md` / `CLAUDE.md` from `baseSha`:** `gatherReviewInputs` passes `configuredPaths: config.review.rulesFiles` and `includeRoot: true` to `withNestedRulesFiles`, loading any missing configured rules paths and repository-root `AGENTS.md` / `CLAUDE.md` from `baseSha` (at depth `0`, ahead of nested subdirectories) and disclosing 100 KB truncations or cap overflow in `rulesLeftOut`.
3. **Drizzle snapshot paths & predecessor exclusions:** `isGeneratedArtifactPath` and `SNAPSHOT_PATH_RE` recognize both `migrations/meta/NNNN_snapshot.json` and `drizzle/meta/NNNN_snapshot.json`. `readSnapshotContents` checks `isSensitivePath` and `review.exclude` on the discovered predecessor snapshot path before reading its contents.
