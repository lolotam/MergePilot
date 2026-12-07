import { describe, expect, it, vi } from 'vitest';
import type { Finding } from '@mergepilot/engine';
import type { GitHubClient, GitHubReviewComment } from './client.js';
import {
  computeFindingFingerprint,
  deduplicateFindings,
  normalizeTitle,
  parseFingerprintFromComment,
} from './dedupe.js';
import { encodeFoldedAnchor, remapLineAcrossPatch } from './folded-anchors.js';

const PUBLISHER = 'mergepilot[bot]';

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: overrides.id ?? 'f-1',
    path: overrides.path ?? 'src/b.ts',
    line: overrides.line ?? 50,
    side: 'RIGHT',
    title: overrides.title ?? 'Missing null guard',
    body: 'Check for null before dereference.',
    severity: 'high',
    category: 'correctness',
    evidence: 'val.trim()',
    confidence: 0.9,
    ...overrides,
  };
}

describe('trailing-footer fingerprint parsing and safe anchor encoding (#221)', () => {
  it('ignores quoted mp:f markers inside evidence fences and parses only the trailing footer', () => {
    const withQuotedOnly = [
      '### Quoted marker',
      '',
      '**Evidence:**',
      '```md',
      '<!-- mp:f=0000000000000000 -->',
      '```',
    ].join('\n');
    expect(parseFingerprintFromComment(withQuotedOnly)).toBeNull();

    const withQuotedAndFooter = `${withQuotedOnly}\n\n<!-- mp:f=abcdef1234567890 -->\n\n<!-- mergepilot:bot=2 -->`;
    expect(parseFingerprintFromComment(withQuotedAndFooter)).toBe('abcdef1234567890');
  });

  it('never emits double hyphens in encoded mp:ff anchor tokens even for titles containing dashes', () => {
    const finding = makeFinding({ path: 'src/a--b.ts', title: 'Avoid foo--bar -- race condition' });
    const token = encodeFoldedAnchor({
      fingerprint: computeFindingFingerprint(finding),
      line: finding.line,
      path: finding.path,
      normalizedTitle: normalizeTitle(finding.title),
    });
    expect(token).not.toContain('--');
    expect(token.split('@')).toHaveLength(4);
  });

  it('deduplicates reworded repeats at a folded anchor via per-anchor path + line + title without cross-matching', async () => {
    const original = makeFinding({
      id: 'orig',
      path: 'src/folded.ts',
      line: 80,
      title: 'Missing authorization check before deleting workspace',
    });
    const otherPlace = makeFinding({
      id: 'other',
      path: 'src/other.ts',
      line: 12,
      title: 'Use constant time comparison for tokens',
    });

    const tokenFolded = encodeFoldedAnchor({
      fingerprint: computeFindingFingerprint(original),
      line: original.line,
      path: original.path,
      normalizedTitle: normalizeTitle(original.title),
    });
    const tokenOther = encodeFoldedAnchor({
      fingerprint: computeFindingFingerprint(otherPlace),
      line: otherPlace.line,
      path: otherPlace.path,
      normalizedTitle: normalizeTitle(otherPlace.title),
    });

    const existingComment: GitHubReviewComment = {
      id: 1,
      path: 'src/primary.ts',
      line: 10,
      commit_id: 'sha-1',
      user: { login: PUBLISHER },
      body: [
        '### Primary issue',
        '',
        'Body.',
        '',
        '<!-- mp:f=1111111111111111 -->',
        '',
        `<!-- mp:ff=${tokenFolded},${tokenOther} -->`,
      ].join('\n'),
    };

    const client = {
      listReviewCommentsPage: async () => [existingComment],
    } as unknown as GitHubClient;

    // Slightly reworded title at (src/folded.ts, 80) matches per-anchor metadata; same title on src/other.ts:12 does NOT.
    const rewordedSameAnchor = makeFinding({
      id: 'c-1',
      path: 'src/folded.ts',
      line: 81,
      title: 'Missing authorization check before workspace',
    });
    const crossProductMismatch = makeFinding({
      id: 'c-2',
      path: 'src/other.ts',
      line: 12,
      title: 'Missing authorization check before deleting workspace',
    });

    const result = await deduplicateFindings(client, {
      owner: 'o',
      repo: 'r',
      pull_number: 1,
      headSha: 'sha-1',
      publisherLogin: PUBLISHER,
      findings: [rewordedSameAnchor, crossProductMismatch],
    });

    expect(result.dropped).toEqual([rewordedSameAnchor]);
    expect(result.kept).toEqual([crossProductMismatch]);
  });
});

describe('cross-commit folded anchor scoping and line remapping (#220)', () => {
  it('remaps single and multi-hunk unified diff shifts accurately', () => {
    const insertedAbove = [
      '@@ -3,0 +4,20 @@',
      ...Array.from({ length: 20 }, (_, i) => `+const pad${i} = ${i};`),
    ].join('\n');
    expect(remapLineAcrossPatch(insertedAbove, 50)).toBe(70);
    expect(remapLineAcrossPatch(insertedAbove, 2)).toBe(2);

    const deletedTarget = ['@@ -10,3 +10,1 @@', ' keep', '-removed', ' keep2'].join('\n');
    expect(remapLineAcrossPatch(deletedTarget, 11)).toBeNull();
    expect(remapLineAcrossPatch(deletedTarget, 12)).toBe(11);
  });

  it('remaps folded anchor lines across commits so shifted repeats drop while new issues at old lines stay', async () => {
    const folded = makeFinding({ id: 'old-folded', path: 'src/target.ts', line: 50, title: 'SQL injection risk' });
    const token = encodeFoldedAnchor({
      fingerprint: computeFindingFingerprint(folded),
      line: 50,
      path: 'src/target.ts',
      normalizedTitle: normalizeTitle(folded.title),
    });

    const existingComment: GitHubReviewComment = {
      id: 77,
      path: 'src/entry.ts',
      line: 12,
      original_commit_id: 'sha-old',
      user: { login: PUBLISHER },
      body: `### Primary\n\nBody.\n\n<!-- mp:f=2222222222222222 -->\n\n<!-- mp:ff=${token} -->`,
    };

    const compareCommits = vi.fn(async () => ({
      status: 'ahead' as const,
      files: [
        {
          filename: 'src/target.ts',
          status: 'modified',
          additions: 20,
          deletions: 0,
          changes: 20,
          patch: `@@ -5,0 +6,20 @@\n${Array.from({ length: 20 }, () => '+// shift').join('\n')}`,
        },
      ],
    }));

    const client = {
      listReviewCommentsPage: async () => [existingComment],
      compareCommits,
    } as unknown as GitHubClient;

    const shiftedRepeat = makeFinding({ id: 'new-1', path: 'src/target.ts', line: 70, title: 'SQL injection risk' });
    const unrelatedAtOldLine = makeFinding({ id: 'new-2', path: 'src/target.ts', line: 50, title: 'SQL injection risk' });

    const res = await deduplicateFindings(client, {
      owner: 'o',
      repo: 'r',
      pull_number: 9,
      headSha: 'sha-new',
      publisherLogin: PUBLISHER,
      findings: [shiftedRepeat, unrelatedAtOldLine],
    });

    expect(compareCommits).toHaveBeenCalledTimes(1);
    expect(res.dropped).toEqual([shiftedRepeat]);
    expect(res.kept).toEqual([unrelatedAtOldLine]);
  });

  it('scopes out folded anchors safely when commits differ and compareCommits fails or is unavailable', async () => {
    const folded = makeFinding({ id: 'old-folded', path: 'src/target.ts', line: 50, title: 'Leak' });
    const token = encodeFoldedAnchor({
      fingerprint: computeFindingFingerprint(folded),
      line: 50,
      path: 'src/target.ts',
      normalizedTitle: normalizeTitle(folded.title),
    });
    const client = {
      listReviewCommentsPage: async () => [
        {
          id: 88,
          path: 'src/entry.ts',
          line: 10,
          commit_id: 'sha-old',
          user: { login: PUBLISHER },
          body: `### Primary\n\n<!-- mp:f=3333333333333333 -->\n\n<!-- mp:ff=${token} -->`,
        },
      ],
    } as unknown as GitHubClient;

    const res = await deduplicateFindings(client, {
      owner: 'o',
      repo: 'r',
      pull_number: 10,
      headSha: 'sha-new',
      publisherLogin: PUBLISHER,
      findings: [folded],
    });

    expect(res.kept).toEqual([folded]);
    expect(res.dropped).toEqual([]);
  });

  it('scopes out folded anchors when compareCommits reports non-ahead status after a force-push (#224)', async () => {
    const folded = makeFinding({ id: 'old-folded', path: 'src/target.ts', line: 50, title: 'SQL injection risk' });
    const token = encodeFoldedAnchor({
      fingerprint: computeFindingFingerprint(folded),
      line: 50,
      path: 'src/target.ts',
      normalizedTitle: normalizeTitle(folded.title),
    });

    const client = {
      listReviewCommentsPage: async () => [
        {
          id: 99,
          path: 'src/entry.ts',
          line: 10,
          commit_id: 'sha-rewritten-old',
          user: { login: PUBLISHER },
          body: `### Primary\n\n<!-- mp:f=4444444444444444 -->\n\n<!-- mp:ff=${token} -->`,
        },
      ],
      compareCommits: async () => ({
        status: 'diverged' as const,
        files: [
          {
            filename: 'src/target.ts',
            status: 'modified',
            additions: 20,
            deletions: 0,
            changes: 20,
            patch: `@@ -5,0 +6,20 @@\n${Array.from({ length: 20 }, () => '+// shift from merge base').join('\n')}`,
          },
        ],
      }),
    } as unknown as GitHubClient;

    // Applying merge-base patch (+20 -> line 70) onto line 50 would wrongly drop a fresh finding at 70 and keep 60.
    const candidateAtShiftedLine = makeFinding({ id: 'fresh-70', path: 'src/target.ts', line: 70, title: 'SQL injection risk' });
    const res = await deduplicateFindings(client, {
      owner: 'o',
      repo: 'r',
      pull_number: 11,
      headSha: 'sha-force-pushed-head',
      publisherLogin: PUBLISHER,
      findings: [candidateAtShiftedLine],
    });

    expect(res.kept).toEqual([candidateAtShiftedLine]);
    expect(res.dropped).toEqual([]);
  });
});
