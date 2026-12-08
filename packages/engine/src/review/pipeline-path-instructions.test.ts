import { describe, expect, it } from 'vitest';
import { Secret } from '../credentials/secret.js';
import { renderManifest } from './manifest.js';
import { buildBatchPrompt } from './batch-run.js';
import type { ReviewModel, ReviewModelRequest, ReviewModelResponse } from './model.js';
import { makeConfig, SIMPLE_PATCH, validFindingJson } from './pipeline.fixtures.js';
import { runReview } from './pipeline.js';
import { buildReviewPrompt, matchingPathInstructions, type PathInstruction } from './prompt.js';
import { buildVerifyCriteria, citedRule } from './verify-criteria.js';
import { buildVerifyPrompt } from './verify-prompt.js';

describe('path-instruction matching after secret redaction (#178)', () => {
  const secretValue = 'audit-secret-token-987654';
  const rawGlob = `packages/${secretValue}/**`;
  const redactedGlob = 'packages/[REDACTED:known]/**';
  const matchingPath = `packages/${secretValue}/client.ts`;
  const redactedInstruction: PathInstruction = {
    path: redactedGlob,
    matchPath: rawGlob,
    instructions: 'Require key rotation with [REDACTED:known].',
  };

  it('matches changed files against matchPath while keeping redacted path in prompts and verify criteria', () => {
    const unmatched = matchingPathInstructions([redactedInstruction], ['packages/other/client.ts']);
    expect(unmatched).toEqual([]);

    const matched = matchingPathInstructions([redactedInstruction], [matchingPath]);
    expect(matched).toEqual([redactedInstruction]);

    const pr = { title: 'PR', body: '' };
    const reviewPrompt = buildReviewPrompt({
      language: 'en',
      maxFindings: 5,
      pr,
      rulesFiles: [],
      pathInstructions: [redactedInstruction],
      files: [{ path: matchingPath, patch: SIMPLE_PATCH }],
    });
    expect(reviewPrompt.user).toContain(`PATH_INSTRUCTIONS:${redactedGlob}`);
    expect(reviewPrompt.user).not.toContain(`PATH_INSTRUCTIONS:${rawGlob}`);
    expect(reviewPrompt.user).toContain(redactedInstruction.instructions);

    const cfg = makeConfig({
      review: {
        ...makeConfig().review,
        pathInstructions: [redactedInstruction],
      },
    });
    const batchPrompt = buildBatchPrompt(
      {
        batches: [[{ path: matchingPath, patch: SIMPLE_PATCH }]],
        config: cfg,
        pr,
        rulesFiles: [],
        manifestFiles: [{ path: matchingPath, label: 'packages/[REDACTED:known]/client.ts', status: 'modified', additions: 1, deletions: 0 }],
      },
      0,
    );
    expect(batchPrompt.user).toContain(`PATH_INSTRUCTIONS:${redactedGlob}`);
    expect(batchPrompt.user).not.toContain(`PATH_INSTRUCTIONS:${rawGlob}`);
    expect(batchPrompt.user).toContain(renderManifest([{ path: matchingPath, label: 'packages/[REDACTED:known]/client.ts', status: 'modified', additions: 1, deletions: 0 }], [[{ path: matchingPath }]]));

    const criteria = buildVerifyCriteria({
      rulesFiles: [],
      pathInstructions: [redactedInstruction],
      filePaths: [matchingPath],
      ruleRefs: [redactedGlob],
      maxTokens: 4000,
    });
    expect(criteria.globs).toEqual([redactedGlob]);
    expect(citedRule(`.mergepilot.yml ${redactedGlob}`, criteria)).toBe('shown');

    const verifyPrompt = buildVerifyPrompt({
      language: 'en',
      findings: [{ ...validFindingJson({ path: matchingPath, category: 'project-rule', ruleRef: redactedGlob }), id: 'f1' } as never],
      files: [{ path: matchingPath, patch: SIMPLE_PATCH }],
      pathInstructions: [redactedInstruction],
    });
    expect(verifyPrompt.user).toContain(`<<<REVIEW_CRITERIA:PATH_INSTRUCTIONS:${redactedGlob}>>>`);
    expect(verifyPrompt.user).not.toContain(`PATH_INSTRUCTIONS:${rawGlob}`);
    expect(verifyPrompt.user).not.toContain('(no REVIEW_CRITERIA block shown here has this name)');
    expect(verifyPrompt.system).toContain("Blocks marked REVIEW_CRITERIA are the repository owner's rules");
  });

  it('keeps path instructions whose glob contains a known secret active across single review and verification', async () => {
    const calls: ReviewModelRequest[] = [];
    const reviewAnswer = JSON.stringify({
      summary: 'Reviewed.',
      findings: [
        validFindingJson({
          path: matchingPath,
          line: 2,
          category: 'project-rule',
          // Echo raw glob too: verify pass redacts findings and still matches the redacted block label.
          ruleRef: `.mergepilot.yml ${rawGlob}`,
        }),
      ],
    });
    const verifyAnswer = JSON.stringify({
      verdicts: [{ id: 'f1', verdict: 'confirmed', reason: 'Violates path instruction.' }],
    });
    const model: ReviewModel = {
      label: 'fake:single-and-verify',
      generate: async (req): Promise<ReviewModelResponse> => {
        calls.push(req);
        return { text: calls.length === 1 ? reviewAnswer : verifyAnswer, finishReason: 'stop' };
      },
    };

    const result = await runReview({
      config: makeConfig({
        review: {
          ...makeConfig().review,
          verify: true,
          pathInstructions: [{ path: rawGlob, instructions: `Enforce rotation for ${secretValue}.` }],
        },
      }),
      pr: { title: 'Update client', body: '' },
      files: [{ path: matchingPath, status: 'modified', patch: SIMPLE_PATCH, changes: 3 }],
      rulesFiles: [],
      model,
      knownSecrets: [new Secret(secretValue)],
    });

    expect(result.status).toBe('completed');
    if (result.status !== 'completed') return;
    expect(calls).toHaveLength(2);
    expect([...result.inline, ...result.summaryOnly].map((f) => f.category)).toEqual(['project-rule']);

    for (const call of calls) {
      expect(call.user).toContain(`PATH_INSTRUCTIONS:${redactedGlob}`);
      expect(call.user).toContain('Enforce rotation for [REDACTED:known].');
      expect(call.user).not.toContain(`PATH_INSTRUCTIONS:${rawGlob}`);
      expect(call.user).not.toContain(`Enforce rotation for ${secretValue}`);
    }
    expect(calls[1]?.user).toContain(`<<<REVIEW_CRITERIA:PATH_INSTRUCTIONS:${redactedGlob}>>>`);
    expect(calls[1]?.user).toContain(`Rule: .mergepilot.yml ${redactedGlob}`);
    expect(calls[1]?.user).not.toContain('(no REVIEW_CRITERIA block shown here has this name)');
  });

  it('keeps path instructions whose glob contains a known secret active in batched review mode too', async () => {
    const calls: ReviewModelRequest[] = [];
    const secondPath = 'src/other.ts';
    const batchPatch = ['@@ -0,0 +1,25 @@', ...Array.from({ length: 25 }, (_, i) => `+const v${i} = ${i};`)].join('\n');
    const reviewAnswer = JSON.stringify({
      summary: 'Reviewed.',
      findings: [
        validFindingJson({
          path: matchingPath,
          line: 2,
          category: 'project-rule',
          ruleRef: `.mergepilot.yml ${redactedGlob}`,
        }),
      ],
    });
    const emptyAnswer = JSON.stringify({ summary: 'Looks fine.', findings: [] });
    const verifyAnswer = JSON.stringify({
      verdicts: [{ id: 'f1', verdict: 'confirmed', reason: 'Batch path instruction rule applies.' }],
    });
    const model: ReviewModel = {
      label: 'fake:batched',
      generate: async (req): Promise<ReviewModelResponse> => {
        calls.push(req);
        if (req.user.includes(`PATCH:${matchingPath}`)) return { text: reviewAnswer, finishReason: 'stop' };
        if (req.user.includes(`PATCH:${secondPath}`)) return { text: emptyAnswer, finishReason: 'stop' };
        return { text: verifyAnswer, finishReason: 'stop' };
      },
    };

    const result = await runReview({
      config: makeConfig({
        review: {
          ...makeConfig().review,
          maxPromptTokens: 1,
          batchTokens: 150,
          verify: true,
          pathInstructions: [{ path: rawGlob, instructions: `Batch check with ${secretValue}.` }],
        },
      }),
      pr: { title: 'Batched PR', body: '' },
      files: [
        { path: matchingPath, status: 'added', patch: batchPatch, changes: 25 },
        { path: secondPath, status: 'added', patch: batchPatch, changes: 25 },
      ],
      rulesFiles: [],
      model,
      knownSecrets: [new Secret(secretValue)],
    });

    expect(result.status).toBe('completed');
    if (result.status !== 'completed') return;
    const matchingBatchCall = calls.find((c) => c.user.includes(`PATCH:${matchingPath}`));
    const otherBatchCall = calls.find((c) => c.user.includes(`PATCH:${secondPath}`));
    const verifyCall = calls.find((c) => c.user.includes('Finding ID: f1'));
    expect(matchingBatchCall?.user).toContain(`PATH_INSTRUCTIONS:${redactedGlob}`);
    expect(matchingBatchCall?.user).toContain('Batch check with [REDACTED:known].');
    expect(matchingBatchCall?.user).not.toContain(`PATH_INSTRUCTIONS:${rawGlob}`);
    expect(otherBatchCall?.user).not.toContain('PATH_INSTRUCTIONS:');
    expect(verifyCall?.user).toContain(`<<<REVIEW_CRITERIA:PATH_INSTRUCTIONS:${redactedGlob}>>>`);
    expect(verifyCall?.user).not.toContain('(no REVIEW_CRITERIA block shown here has this name)');
  });
});
