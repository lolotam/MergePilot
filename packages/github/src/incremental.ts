import { classifyFile, isGeneratedArtifactPath, isSensitivePath } from '@mergepilot/engine';
import type { CompareCommitsResult, GitHubClient } from './client.js';
import { MAIN_BOT_SLOT, markerBotSlot, parseMarker, type ReviewMarker } from './marker.js';
import { withoutBaseHunks } from './own-hunks.js';
import type { PullRequestFile } from './pr-files.js';
import { rebuildMissingPatches } from './rebuild-patch.js';
import type { ReviewScope } from './summary.js';

export interface FindLastReviewedHeadOptions {
  owner: string;
  repo: string;
  pull_number: number;
  publisherLogin: string;
  /** The reviewer-panel bot (ADR-0017), default 1: only its own reviews are a base. */
  botSlot?: number | undefined;
}

export interface SelectIncrementalFilesOptions {
  owner: string;
  repo: string;
  pull_number: number;
  headSha: string;
  publisherLogin: string;
  prFiles: PullRequestFile[];
  configHash?: string;
  /** The reviewer-panel bot (ADR-0017), default 1. */
  botSlot?: number | undefined;
  /**
   * The PR's base commit. When given, hunks a base-branch merge brought in since the last review
   * are left out (ADR-0012 amendment); without it every hunk of the range is reviewed.
   */
  baseSha?: string | undefined;
  /** `@mergepilot review` asked for it: the whole PR is reviewed, whatever was reviewed before. */
  force?: boolean | undefined;
  /** The paths the review excludes (`review.exclude`): incremental artifact rebuilds never read them. */
  exclude?: string[] | undefined;
}

/** The scope reason shown when a review was asked for with `@mergepilot review`. */
export const REVIEW_REQUESTED_REASON = 'review requested';
export const PREVIOUS_PARTIAL_REASON = 'previous review was incomplete';

export type SelectIncrementalFilesResult =
  | { mode: 'full'; files: PullRequestFile[]; reason: string }
  | { mode: 'incremental'; files: PullRequestFile[]; sinceSha: string; commitCount?: number };

const REVIEWS_PAGE_SIZE = 100;
const MAX_COMPARE_FILES = 300;

/** A drizzle migration snapshot: `packages/db/migrations/meta/0175_snapshot.json` or `drizzle/meta/0175_snapshot.json`. */
const SNAPSHOT_PATH_RE = /(^|\/)(?:migrations|drizzle)\/meta\/(\d+)_snapshot\.json$/;

/**
 * Finds the hidden MergePilot marker of the most recent review
 * authored by publisherLogin, or null if no such review exists.
 */
export async function findLastReviewedMarker(
  client: GitHubClient,
  options: FindLastReviewedHeadOptions,
): Promise<ReviewMarker | null> {
  return (await findReviewBase(client, options)).marker;
}

/** Finds the latest complete base and whether the same bot published any partial review. */
export async function findReviewBase(
  client: GitHubClient,
  { owner, repo, pull_number, publisherLogin, botSlot = MAIN_BOT_SLOT }: FindLastReviewedHeadOptions,
): Promise<{ marker: ReviewMarker | null; sawPartial: boolean }> {
  let page = 1;
  let lastMarker: ReviewMarker | null = null;
  let sawPartial = false;

  while (true) {
    const reviews = await client.listReviewsPage({
      owner,
      repo,
      pull_number,
      page,
      per_page: REVIEWS_PAGE_SIZE,
    });

    for (const review of reviews) {
      if (review.body && review.user?.login === publisherLogin) {
        const marker = parseMarker(review.body);
        // A partial (failed / budget-skipped) review did not cover its commits: never a base.
        if (marker?.headSha && markerBotSlot(marker) === botSlot) {
          if (marker.status === 'partial') sawPartial = true;
          else lastMarker = marker;
        }
      }
    }

    if (reviews.length < REVIEWS_PAGE_SIZE) {
      break;
    }
    page++;
  }

  return { marker: lastMarker, sawPartial };
}

/**
 * Finds the head SHA from the hidden MergePilot marker of the most recent review
 * authored by publisherLogin, or null if no such review exists.
 */
export async function findLastReviewedHead(
  client: GitHubClient,
  options: FindLastReviewedHeadOptions,
): Promise<string | null> {
  const marker = await findLastReviewedMarker(client, options);
  return marker ? marker.headSha : null;
}

/**
 * Determines whether to run a full or incremental review based on past review markers and git commit history.
 *
 * - No previous review: full ("first review")
 * - Only previous partial reviews: full ("previous review was incomplete")
 * - Config hash changed: full ("configuration changed since last review")
 * - Same head: incremental with 0 files (nothing new to review)
 * - Ahead: incremental with intersecting files between compare and prFiles, using the compare
 *   patch without the hunks proven to come from a base-branch merge (needs `baseSha`)
 * - Ahead, but a changed reviewable non-artifact file has no compare patch: full ("the new
 *   changes of <path> are too large for the compare API"). Excluded, generated, sensitive,
 *   removed files and generated artifacts stay incremental.
 * - Compare at GitHub's 300-file cap (possibly truncated): full ("comparison too large")
 * - Compare error: full ("comparison unavailable")
 * - Diverged, behind, or 404: full ("history rewritten since last review")
 * - Partial (failed / budget-skipped) reviews are never used as the base.
 */
export async function selectIncrementalFiles(
  client: GitHubClient,
  {
    owner,
    repo,
    pull_number,
    headSha,
    publisherLogin,
    prFiles,
    configHash,
    botSlot,
    baseSha,
    force,
    exclude,
  }: SelectIncrementalFilesOptions,
): Promise<SelectIncrementalFilesResult> {
  if (force) return { mode: 'full', files: prFiles, reason: REVIEW_REQUESTED_REASON };

  const { marker: lastMarker, sawPartial } = await findReviewBase(client, {
    owner,
    repo,
    pull_number,
    publisherLogin,
    botSlot,
  });

  if (lastMarker === null) {
    return {
      mode: 'full',
      files: prFiles,
      reason: sawPartial ? PREVIOUS_PARTIAL_REASON : 'first review',
    };
  }

  if (configHash && lastMarker.configHash !== configHash) {
    return {
      mode: 'full',
      files: prFiles,
      reason: 'configuration changed since last review',
    };
  }

  if (lastMarker.headSha === headSha) {
    return {
      mode: 'incremental',
      files: [],
      sinceSha: headSha,
    };
  }

  let comparison: CompareCommitsResult | null;
  try {
    comparison = await client.compareCommits({
      owner,
      repo,
      base: lastMarker.headSha,
      head: headSha,
    });
  } catch {
    // Any compare failure (timeout, 5xx, diff too large to compute) falls back to a full review.
    return { mode: 'full', files: prFiles, reason: 'comparison unavailable' };
  }

  if (!comparison || comparison.status !== 'ahead') {
    return {
      mode: 'full',
      files: prFiles,
      reason: 'history rewritten since last review',
    };
  }

  // GitHub's compare returns at most 300 files: a response at the cap may be truncated.
  if (comparison.files.length >= MAX_COMPARE_FILES) {
    return {
      mode: 'full',
      files: prFiles,
      reason: 'comparison too large',
    };
  }

  const prFileMap = new Map(prFiles.map((file) => [file.path, file]));
  const basePatches = await baseBranchPatches(client, { owner, repo, since: lastMarker.headSha, baseSha, ...(exclude ? { exclude } : {}) }, comparison, prFileMap);
  const files: PullRequestFile[] = [];
  const artifactRebuilds: PullRequestFile[] = [];

  for (const compareFile of comparison.files) {
    const prFile = prFileMap.get(compareFile.filename);
    if (!prFile) {
      continue;
    }

    const status = compareFile.status ?? prFile.status;
    const isSnapshot = status === 'added' && SNAPSHOT_PATH_RE.test(compareFile.filename);
    const mapped: PullRequestFile = {
      path: compareFile.filename,
      status,
      // A snapshot's counters come from the rebuilt result, not from the comparison: the
      // comparison counts the whole new file, so a snapshot that did not change would reach the
      // engine with changes and no patch, and be disclosed as an unreviewed artifact.
      additions: isSnapshot ? prFile.additions : compareFile.additions ?? prFile.additions,
      deletions: isSnapshot ? prFile.deletions : compareFile.deletions ?? prFile.deletions,
      changes: isSnapshot ? prFile.changes : compareFile.changes ?? prFile.changes,
    };
    const previousPath = compareFile.previous_filename ?? prFile.previousPath;
    if (previousPath !== undefined) {
      mapped.previousPath = previousPath;
    }

    if (isSnapshot) {
      // A snapshot's patch is the diff against its previous snapshot (ADR-0045, rule 5): the
      // compare API's patch is the whole new file, so it is never used. Without a rebuilt patch
      // (its diff failed and was dropped) the snapshot stays without one.
      if (prFile.patch !== undefined) mapped.patch = prFile.patch;
    } else if (compareFile.patch !== undefined) {
      // A base-branch merge brings in changes the PR did not make: those hunks are left out.
      const own = withoutBaseHunks(compareFile.patch, basePatches.get(compareFile.filename), prFile.patch);
      if (own === undefined) continue;
      mapped.patch = own;
    } else if ((compareFile.changes ?? 0) > 0) {
      const classification = classifyFile(
        { path: compareFile.filename, status, patch: '+', changes: compareFile.changes ?? 1 },
        { exclude: [...(exclude ?? [])], isSensitivePath },
      );
      if (classification === 'review') {
        if (!isGeneratedArtifactPath(compareFile.filename)) {
          // The compare API left the patch of a changed text file out (its diff was too big for it).
          // The pull request's own patch covers the changes from before the last reviewed commit too,
          // so it is not shown as new: the whole pull request is reviewed instead. A binary file, a
          // pure rename, a mode change, or a file skipped by review classification stays incremental.
          return {
            mode: 'full',
            files: prFiles,
            reason: `the new changes of ${compareFile.filename} are too large for the compare API`,
          };
        }
        // Rebuild the incremental diff for patchless generated artifacts so reviewable updates are
        // still reviewed; if rebuilding fails, the file stays patchless and is disclosed without
        // forcing a full review or marking the review partial. Only the incremental comparison's
        // rename path applies at `lastMarker.headSha`, never the whole-PR rename path.
        const { previousPath: _prPreviousPath, ...candidate } = mapped;
        artifactRebuilds.push(
          compareFile.previous_filename !== undefined
            ? { ...candidate, previousPath: compareFile.previous_filename }
            : candidate,
        );
      }
    }

    files.push(mapped);
  }

  const finalFiles = await attachIncrementalArtifactPatches(
    client,
    files,
    artifactRebuilds,
    basePatches,
    prFileMap,
    { owner, repo, baseSha: lastMarker.headSha, headSha, ...(exclude ? { exclude } : {}) },
  );

  return {
    mode: 'incremental',
    files: finalFiles,
    sinceSha: lastMarker.headSha,
    ...(comparison.totalCommits !== undefined ? { commitCount: comparison.totalCommits } : {}),
  };
}

/** Rebuilds incremental diffs for generated artifacts whose compare patch GitHub omitted. */
async function attachIncrementalArtifactPatches(
  client: GitHubClient,
  files: PullRequestFile[],
  candidates: PullRequestFile[],
  basePatches: ReadonlyMap<string, string>,
  prFileMap: ReadonlyMap<string, PullRequestFile>,
  opts: { owner: string; repo: string; baseSha: string; headSha: string; exclude?: string[] },
): Promise<PullRequestFile[]> {
  if (candidates.length === 0) return files;
  const rebuilt = await rebuildMissingPatches(client, candidates, { ...opts, baseIsMergeBase: true });
  const rebuiltByPath = new Map(rebuilt.files.map((file) => [file.path, file.patch]));
  const result: PullRequestFile[] = [];
  for (const file of files) {
    const patch = rebuiltByPath.get(file.path);
    if (patch !== undefined) {
      const prPatch = prFileMap.get(file.path)?.patch;
      if (prPatch === undefined) {
        // Without a whole-PR patch, `withoutBaseHunks` treats the PR diff as empty and would
        // falsely drop genuine PR hunks whose lines also appear in the base branch; keep unfiltered.
        result.push({ ...file, patch });
      } else {
        const own = withoutBaseHunks(patch, basePatches.get(file.path), prPatch);
        if (own === undefined) continue;
        result.push({ ...file, patch: own });
      }
    } else {
      result.push(file);
    }
  }
  return result;
}

/**
 * The base branch's own patch per file since the last reviewed head (`since...baseSha`: what a
 * merge of the base branch can bring in), for the PR files the range touches. Empty when there is
 * no base commit, nothing to check, or the comparison fails: then no hunk is left out.
 */
async function baseBranchPatches(
  client: GitHubClient,
  { owner, repo, since, baseSha, exclude }: { owner: string; repo: string; since: string; baseSha: string | undefined; exclude?: string[] },
  comparison: CompareCommitsResult,
  prFileMap: ReadonlyMap<string, PullRequestFile>,
): Promise<Map<string, string>> {
  const patches = new Map<string, string>();
  const needsCheck = comparison.files.some((f) => {
    const prFile = prFileMap.get(f.filename);
    if (!prFile) return false;
    return f.patch !== undefined
      || (prFile.patch !== undefined
        && (f.changes ?? 0) > 0
        && isGeneratedArtifactPath(f.filename)
        && classifyFile({ path: f.filename, status: f.status ?? prFile.status, patch: '+', changes: f.changes ?? 1 }, { exclude: [...(exclude ?? [])], isSensitivePath }) === 'review');
  });
  if (!baseSha || !needsCheck) return patches;
  let base: CompareCommitsResult | null;
  try {
    base = await client.compareCommits({ owner, repo, base: since, head: baseSha });
  } catch {
    return patches;
  }
  for (const file of base?.files ?? []) {
    if (file.patch !== undefined) patches.set(file.filename, file.patch);
  }
  return patches;
}

/** The scope line shown in the review summary for a file selection. */
export function reviewScopeOf(selection: SelectIncrementalFilesResult): ReviewScope {
  if (selection.mode === 'incremental') {
    return {
      mode: 'incremental',
      sinceSha: selection.sinceSha,
      ...(selection.commitCount !== undefined ? { commitCount: selection.commitCount } : {}),
    };
  }
  return { mode: 'full', reason: selection.reason };
}

/**
 * True when an incremental selection has nothing to review: the head was already reviewed, or
 * the new commits touch no file of the PR diff (e.g. a base-branch merge). No model is called and
 * nothing is published; the next push is compared against the same reviewed head.
 */
export function hasNothingNewToReview(selection: SelectIncrementalFilesResult): boolean {
  return selection.mode === 'incremental' && selection.files.length === 0;
}

export const NOTHING_NEW_DETAIL = 'no new changes since the last review';
