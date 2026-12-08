import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import type { Finding } from '@mergepilot/engine';
import type { CompareCommitsResult, GitHubClient, GitHubReviewComment } from './client.js';
import { computeFindingFingerprint, deduplicateFindings, normalizeTitle } from './dedupe.js';
import {
  encodeFoldedAnchor,
  parseFoldedAnchors,
  parseTrailingFingerprint,
  resolveFoldedAnchorsForComment,
  stripTrailingFooter,
} from './folded-anchors.js';
import { attachFoldedFingerprints, renderFindingComment } from './render.js';

const PUBLISHER = 'mergepilot[bot]';
// Legacy footer regex from origin/main before #224, used to verify mixed-version rollout compatibility.
const LEGACY_FOLDED_FOOTER_RE =
  /\n\n<!-- mp:f=[a-f0-9]+ -->\n\n<!-- mp:ff=([a-f0-9@,]+) -->(?:\n\n<!-- mergepilot:bot=\d+ -->)?\s*$/i;

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: overrides.id ?? 'f-1',
    path: overrides.path ?? 'src/a.ts',
    line: overrides.line ?? 50,
    side: 'RIGHT',
    title: overrides.title ?? 'Unsafe state update',
    body: 'Validate transition before saving.',
    severity: 'high',
    category: 'correctness',
    evidence: 'state.save()',
    confidence: 0.9,
    ...overrides,
  };
}

describe('folded-anchors compatibility, renames, side scoping, and regex linearity (#224)', () => {
  it('emits lowercase hex mp:ff tokens readable by legacy [a-f0-9@,] footer readers', () => {
    const primary = makeFinding({ id: 'p', path: 'src/Main.ts', line: 10 });
    const folded = makeFinding({
      id: 'f',
      path: 'src/Dir--Sub/File Name.ts',
      line: 42,
      title: 'Fix UTF-8 خطأ -- upper CASE',
    });
    const encoded = encodeFoldedAnchor({
      fingerprint: computeFindingFingerprint(folded),
      line: folded.line,
      path: folded.path,
      normalizedTitle: normalizeTitle(folded.title),
      side: folded.side,
    });
    attachFoldedFingerprints(primary, [encoded]);
    const body = renderFindingComment(primary, { language: 'en', suggestionsAsCode: false, botSlot: 2 });

    const match = LEGACY_FOLDED_FOOTER_RE.exec(body);
    expect(match?.[1]).toBe(encoded);
    const [fp, lineText] = match![1]!.split('@');
    expect(fp).toBe(computeFindingFingerprint(folded));
    expect(Number(lineText)).toBe(42);
    expect(parseFoldedAnchors(body)).toEqual([
      {
        fingerprint: computeFindingFingerprint(folded),
        line: 42,
        path: 'src/Dir--Sub/File Name.ts',
        normalizedTitle: normalizeTitle(folded.title),
        side: 'RIGHT',
      },
    ]);
  });

  it('disambiguates rename+replacement, copied files, added files, and overwritten paths', async () => {
    const folded = makeFinding({ path: 'src/a.ts', line: 50 });
    const anchor = {
      fingerprint: computeFindingFingerprint(folded),
      line: 50,
      path: 'src/a.ts',
      normalizedTitle: normalizeTitle(folded.title),
      side: 'RIGHT' as const,
    };
    const comment: GitHubReviewComment = {
      id: 1,
      path: 'src/entry.ts',
      line: 5,
      commit_id: 'sha-old',
      user: { login: PUBLISHER },
      body: '### Primary',
    };
    const runWithFiles = async (files: CompareCommitsResult['files']) => {
      const client = {
        compareCommits: async () => ({ status: 'ahead' as const, files }),
      } as unknown as GitHubClient;
      return resolveFoldedAnchorsForComment(comment, [anchor], {
        client,
        owner: 'o',
        repo: 'r',
        headSha: 'sha-new',
        compareCache: new Map(),
      });
    };

    // Rename a -> b alongside newly added replacement a.ts (ordered first): resolves to b.ts, not added a.ts.
    const renameAndReplace = await runWithFiles([
      {
        filename: 'src/a.ts',
        status: 'added',
        additions: 40,
        deletions: 0,
        changes: 40,
        patch: `@@ -0,0 +1,40 @@\n${Array.from({ length: 40 }, () => '+// new').join('\n')}`,
      },
      {
        filename: 'src/b.ts',
        previous_filename: 'src/a.ts',
        status: 'renamed',
        additions: 0,
        deletions: 0,
        changes: 0,
      },
    ]);
    expect(renameAndReplace).toEqual([{ ...anchor, path: 'src/b.ts', line: 50 }]);

    // Copy a -> copy.ts: anchor stays on untouched src/a.ts rather than redirecting to src/copy.ts.
    const copied = await runWithFiles([
      { filename: 'src/copy.ts', previous_filename: 'src/a.ts', status: 'copied', additions: 0, deletions: 0, changes: 0 },
    ]);
    expect(copied).toEqual([anchor]);

    // Standalone added or another file renamed over src/a.ts: scopes out instead of shifting unrelated lines.
    expect(await runWithFiles([
      { filename: 'src/a.ts', status: 'added', additions: 10, deletions: 0, changes: 10, patch: '@@ -0,0 +1,10 @@' },
    ])).toEqual([]);
    expect(await runWithFiles([
      { filename: 'src/a.ts', previous_filename: 'src/other.ts', status: 'renamed', additions: 1, deletions: 0, changes: 1, patch: '@@ -1,0 +2,1 @@\n+x' },
    ])).toEqual([]);
  });

  it('matches side on same commit, remaps legacy 2-part RIGHT anchors across commits, and scopes out LEFT anchors', async () => {
    const leftOrig = makeFinding({ id: 'orig-left', path: 'src/target.ts', line: 50, side: 'LEFT' });
    const leftEncoded = encodeFoldedAnchor({
      fingerprint: computeFindingFingerprint(leftOrig),
      line: 50,
      path: 'src/target.ts',
      normalizedTitle: normalizeTitle(leftOrig.title),
      side: 'LEFT',
    });
    const rightOrig = makeFinding({ id: 'orig-right', path: 'src/right.ts', line: 50, side: 'RIGHT' });
    const legacyEntry = [computeFindingFingerprint(rightOrig), '50'].join('@');
    const makeClient = (commitId: string) =>
      ({
        listReviewCommentsPage: async () => [
          {
            id: 10,
            path: 'src/entry.ts',
            line: 5,
            commit_id: commitId,
            user: { login: PUBLISHER },
            body: `### Primary\n\n<!-- mp:f=1111111111111111 -->\n\n<!-- mp:ff=${leftEncoded},${legacyEntry} -->`,
          },
        ],
        compareCommits: async () => ({
          status: 'ahead' as const,
          files: [
            {
              filename: 'src/right.ts',
              status: 'modified',
              additions: 20,
              deletions: 0,
              changes: 20,
              patch: `@@ -5,0 +6,20 @@\n${Array.from({ length: 20 }, () => '+// shift').join('\n')}`,
            },
          ],
        }),
      }) as unknown as GitHubClient;

    const repeatLeft = makeFinding({ id: 'new-left', path: 'src/target.ts', line: 50, side: 'LEFT' });
    const freshRight = makeFinding({ id: 'new-right', path: 'src/target.ts', line: 50, side: 'RIGHT' });
    const sameCommit = await deduplicateFindings(makeClient('sha-1'), {
      owner: 'o',
      repo: 'r',
      pull_number: 1,
      headSha: 'sha-1',
      publisherLogin: PUBLISHER,
      findings: [repeatLeft, freshRight],
    });
    expect(sameCommit.dropped).toEqual([repeatLeft]);
    expect(sameCommit.kept).toEqual([freshRight]);

    const shiftedLegacyRight = makeFinding({ id: 'leg-shift', path: 'src/right.ts', line: 70, side: 'RIGHT' });
    const freshAtOldLegacyLine = makeFinding({ id: 'leg-old', path: 'src/right.ts', line: 50, side: 'RIGHT' });
    const crossCommit = await deduplicateFindings(makeClient('sha-1'), {
      owner: 'o',
      repo: 'r',
      pull_number: 1,
      headSha: 'sha-2',
      publisherLogin: PUBLISHER,
      findings: [repeatLeft, shiftedLegacyRight, freshAtOldLegacyLine],
    });
    expect(crossCommit.dropped).toEqual([shiftedLegacyRight]);
    expect(crossCommit.kept).toEqual([repeatLeft, freshAtOldLegacyLine]);
  });

  it('requires word-set containment across adjacent lines so templated sibling titles are kept', async () => {
    const foldedOrig = makeFinding({
      id: 'orig-service',
      path: 'src/service.ts',
      line: 50,
      title: 'Missing null pointer validation check in foo',
    });
    const encoded = encodeFoldedAnchor({
      fingerprint: computeFindingFingerprint(foldedOrig),
      line: 50,
      path: 'src/service.ts',
      normalizedTitle: normalizeTitle(foldedOrig.title),
      side: 'RIGHT',
    });
    const client = {
      listReviewCommentsPage: async () => [
        {
          id: 11,
          path: 'src/entry.ts',
          line: 5,
          commit_id: 'sha-1',
          user: { login: PUBLISHER },
          body: `### Primary\n\n<!-- mp:f=2222222222222222 -->\n\n<!-- mp:ff=${encoded} -->`,
        },
      ],
    } as unknown as GitHubClient;

    const sibling = makeFinding({
      id: 'sib',
      path: 'src/service.ts',
      line: 52,
      title: 'Missing null pointer validation check in bar',
    });
    const shortenedRepeat = makeFinding({
      id: 'rep',
      path: 'src/service.ts',
      line: 51,
      title: 'Missing null pointer check in foo',
    });
    const res = await deduplicateFindings(client, {
      owner: 'o',
      repo: 'r',
      pull_number: 1,
      headSha: 'sha-1',
      publisherLogin: PUBLISHER,
      findings: [sibling, shortenedRepeat],
    });
    expect(res.kept).toEqual([sibling]);
    expect(res.dropped).toEqual([shortenedRepeat]);
  });

  it('rejects 65k-newline bodies without quadratic backtracking', () => {
    const manyNewlines = '\n'.repeat(65_000);
    const trailingArrows = `${manyNewlines}-->`;
    const start = performance.now();
    expect(parseTrailingFingerprint(manyNewlines)).toBeNull();
    expect(parseFoldedAnchors(trailingArrows)).toEqual([]);
    expect(stripTrailingFooter(trailingArrows)).toBe('-->');
    expect(performance.now() - start).toBeLessThan(200);
  });
});
