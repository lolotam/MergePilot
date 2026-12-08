import type { CompareCommitsResult, GitHubClient, GitHubPullRequestFile, GitHubReviewComment } from './client.js';

/** Encoded folded member identity parsed from `<!-- mp:ff=... -->` in the trailing footer. */
export interface FoldedAnchor {
  fingerprint: string;
  line: number;
  path?: string | undefined;
  normalizedTitle?: string | undefined;
  side?: 'LEFT' | 'RIGHT' | undefined;
}

/** Matches only the renderer's trailing metadata footer (`mp:f=`, optional `mp:ff=`, optional `mergepilot:bot=`). */
export const TRAILING_FOOTER_REGEX =
  /(?:^|\n)<!--\s{0,8}mp:f=([a-f0-9]+)\s{0,8}-->(?:(?:\r?\n){1,4}<!--\s{0,8}mp:ff=([a-f0-9@,]+)\s{0,8}-->)?(?:(?:\r?\n){1,4}<!--\s{0,8}mergepilot:bot=\d{1,2}\s{0,8}-->)?[ \t\r\n]{0,32}$/i;

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const MAX_COMPARE_SHAS = 5;
const MAX_COMPARE_FILES = 300;

function encodeHex(value: string): string {
  return Buffer.from(value, 'utf8').toString('hex');
}

function decodeHex(encoded: string): string | null {
  if (encoded.length === 0) return '';
  if (encoded.length % 2 !== 0 || !/^[a-f0-9]+$/i.test(encoded)) return null;
  return Buffer.from(encoded, 'hex').toString('utf8');
}

function matchTrailingFooter(body: string | null | undefined): { trimmed: string; match: RegExpExecArray } | null {
  if (!body) return null;
  const trimmed = body.trimEnd();
  if (!trimmed.endsWith('-->')) return null;
  const match = TRAILING_FOOTER_REGEX.exec(trimmed);
  return match ? { trimmed, match } : null;
}

/** Encodes a folded member identity using lowercase hex compatible with `[a-f0-9@,]` footer readers. */
export function encodeFoldedAnchor(input: {
  fingerprint: string;
  line: number;
  path: string;
  normalizedTitle: string;
  side?: 'LEFT' | 'RIGHT' | undefined;
}): string {
  const sideHex = input.side === 'LEFT' ? '0' : '1';
  return `${input.fingerprint.toLowerCase()}@${input.line}@${encodeHex(input.path)}@${encodeHex(input.normalizedTitle)}@${sideHex}`;
}

/** Extracts `<!-- mp:f=... -->` exclusively from the trailing comment metadata footer. */
export function parseTrailingFingerprint(body: string | null | undefined): string | null {
  return matchTrailingFooter(body)?.match[1]?.toLowerCase() ?? null;
}

/** Strips the trailing metadata footer from a published comment body for semantic comparison. */
export function stripTrailingFooter(body: string | null | undefined): string {
  if (!body) return '';
  const hit = matchTrailingFooter(body);
  return hit ? hit.trimmed.slice(0, hit.match.index).trim() : body.trim();
}

/** Parses folded member tokens (5-part hex with side or legacy `fp@line`) from the trailing footer only. */
export function parseFoldedAnchors(body: string | null | undefined): FoldedAnchor[] {
  const rawList = matchTrailingFooter(body)?.match[2];
  if (!rawList) return [];
  const anchors: FoldedAnchor[] = [];
  for (const token of rawList.split(',')) {
    const parts = token.split('@');
    const fp = parts[0]?.toLowerCase();
    const line = Number(parts[1]);
    if (!fp || !/^[a-f0-9]+$/.test(fp) || !Number.isInteger(line) || line <= 0) continue;
    if (parts.length === 2) {
      anchors.push({ fingerprint: fp, line });
      continue;
    }
    if (parts.length === 5) {
      const path = decodeHex(parts[2]!);
      const normalizedTitle = decodeHex(parts[3]!);
      const side = parts[4] === '1' ? 'RIGHT' : parts[4] === '0' ? 'LEFT' : null;
      if (!side || !path || normalizedTitle === null) continue;
      anchors.push({
        fingerprint: fp,
        line,
        path,
        side,
        ...(normalizedTitle ? { normalizedTitle } : {}),
      });
    }
  }
  return anchors;
}

/** Remaps a 1-based line number from a commit before `patch` onto the commit after `patch`, or null if deleted. */
export function remapLineAcrossPatch(patch: string, oldLine: number): number | null {
  const lines = patch.split(/\r?\n/);
  let delta = 0;
  let idx = 0;

  while (idx < lines.length) {
    const header = HUNK_HEADER_RE.exec(lines[idx]!);
    if (!header) {
      idx++;
      continue;
    }
    idx++;

    const oldStart = Number(header[1]);
    const oldCount = header[2] !== undefined ? Number(header[2]) : 1;
    const newStart = Number(header[3]);
    const newCount = header[4] !== undefined ? Number(header[4]) : 1;

    if (oldCount === 0) {
      if (oldLine <= oldStart) return oldLine + delta;
      delta += newCount;
      while (idx < lines.length && !HUNK_HEADER_RE.test(lines[idx]!)) idx++;
      continue;
    }

    if (oldLine < oldStart) return oldLine + delta;
    if (oldLine >= oldStart + oldCount) {
      // Pure-deletion hunks (`newCount === 0`) anchor `newStart` at the line before the deletion.
      delta = (newCount === 0 ? newStart + 1 : newStart + newCount) - (oldStart + oldCount);
      while (idx < lines.length && !HUNK_HEADER_RE.test(lines[idx]!)) idx++;
      continue;
    }

    let oldCur = oldStart;
    let newCur = newStart;
    while (idx < lines.length && !HUNK_HEADER_RE.test(lines[idx]!)) {
      const line = lines[idx]!;
      idx++;
      if (line.startsWith('\\')) continue;
      if (oldCur >= oldStart + oldCount && newCur >= newStart + newCount) continue;
      if (line.startsWith('+')) {
        newCur++;
      } else if (line.startsWith('-')) {
        if (oldCur === oldLine) return null;
        oldCur++;
      } else {
        if (oldCur === oldLine) return newCur;
        oldCur++;
        newCur++;
      }
    }
    return null;
  }

  return oldLine + delta;
}

function findComparedFile(
  files: readonly GitHubPullRequestFile[],
  anchorPath: string,
): GitHubPullRequestFile | 'replaced' | undefined {
  const renamedFromAnchor = files.find(
    (file) => file.status === 'renamed' && file.previous_filename === anchorPath,
  );
  if (renamedFromAnchor) return renamedFromAnchor;
  const samePath = files.find(
    (file) => file.status !== 'renamed' && file.status !== 'copied' && file.filename === anchorPath,
  );
  if (samePath) return samePath;
  if (files.some((file) => file.filename === anchorPath)) return 'replaced';
  return undefined;
}

/** Resolves a comment's folded anchors onto `headSha` via cached `compareCommits`, or scopes them out when unmappable. */
export async function resolveFoldedAnchorsForComment(
  comment: GitHubReviewComment,
  anchors: readonly FoldedAnchor[],
  params: {
    client: GitHubClient;
    owner: string;
    repo: string;
    headSha?: string | undefined;
    compareCache: Map<string, CompareCommitsResult | null>;
    legacyPathByFp?: ReadonlyMap<string, string> | undefined;
  },
): Promise<FoldedAnchor[]> {
  if (anchors.length === 0) return [];
  const pubSha = comment.original_commit_id ?? comment.commit_id ?? undefined;
  const { headSha, client, owner, repo, compareCache } = params;

  if (!headSha) return [...anchors];
  if (!pubSha) {
    // Without commit metadata, treat a GitHub-outdated primary comment (`line === null`) as unmappable.
    return comment.original_line != null && comment.line === null ? [] : [...anchors];
  }
  if (pubSha === headSha) return [...anchors];

  let compare = compareCache.get(pubSha);
  if (compare === undefined && !compareCache.has(pubSha)) {
    if (compareCache.size >= MAX_COMPARE_SHAS || !client.compareCommits) {
      compare = null;
    } else {
      compare = await client.compareCommits({ owner, repo, base: pubSha, head: headSha }).catch(() => null);
    }
    compareCache.set(pubSha, compare);
  }
  // `compareCommits` uses three-dot `base...head` (from merge-base to head): only linear `ahead`
  // comparisons start their patches at `pubSha` (matching `incremental.ts`).
  if (!compare || compare.status !== 'ahead') return [];

  const resolved: FoldedAnchor[] = [];
  for (const anchor of anchors) {
    if (anchor.side === 'LEFT') continue;
    const sourcePath = anchor.path ?? (anchor.side === undefined ? params.legacyPathByFp?.get(anchor.fingerprint) : undefined);
    if (!sourcePath) {
      if (anchor.side === undefined && compare.files.length === 0) {
        resolved.push({ ...anchor, side: 'RIGHT' });
      }
      continue;
    }
    const baseAnchor: FoldedAnchor = { ...anchor, path: sourcePath, side: 'RIGHT' };
    const changed = findComparedFile(compare.files, sourcePath);
    if (!changed) {
      if (compare.files.length < MAX_COMPARE_FILES) resolved.push(baseAnchor);
      continue;
    }
    if (changed === 'replaced' || changed.status === 'removed' || changed.status === 'added') continue;
    const nextPath = changed.filename;
    if (!changed.patch) {
      if (changed.status === 'renamed' && changed.changes === 0) {
        resolved.push({ ...baseAnchor, path: nextPath });
      }
      continue;
    }
    const nextLine = remapLineAcrossPatch(changed.patch, anchor.line);
    if (nextLine === null) continue;
    resolved.push({ ...baseAnchor, path: nextPath, line: nextLine });
  }
  return resolved;
}
