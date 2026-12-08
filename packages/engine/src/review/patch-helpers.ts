import type { Secret } from '../credentials/secret.js';
import { parsePatch, type ParsedPatch } from '../diff/parse-patch.js';
import { redactSecrets, type RedactionDetail } from '../security/redact.js';
import { isSyntheticSecretFixture, isTestOrFixturePath } from '../security/synthetic-fixture.js';
import { anchorFindings } from '../validate/anchor.js';
import { SEVERITY_RANK, type Finding, type Severity } from './types.js';
import type { RejectedFinding } from './verify.js';

export type PlacedRejectedFinding = RejectedFinding & { kind: 'inline' | 'summaryOnly' };

/** Rejections may vote only when the bot's own severity and anchor policy allows them. */
export function placeRejectedFindings(
  rejected: readonly RejectedFinding[],
  patchIndex: Map<string, ParsedPatch>,
  minSeverity: Severity,
): PlacedRejectedFinding[] {
  const eligible = rejected.filter(({ finding }) => SEVERITY_RANK[finding.severity] <= SEVERITY_RANK[minSeverity]);
  const inline = new Set(anchorFindings(eligible.map(({ finding }) => finding), patchIndex).inline);
  return eligible.map((rejection) => ({
    ...rejection,
    kind: inline.has(rejection.finding) ? 'inline' : 'summaryOnly',
  }));
}

/** Builds a security Finding for a redacted secret on an added line. */
export function makeRedactionFinding(
  path: string,
  line: number,
  kind: string,
  idIndex: number,
  evidence = `[REDACTED:${kind}]`,
): Finding {
  return {
    id: `sec${idIndex}`,
    path,
    line,
    side: 'RIGHT',
    title: 'Secret detected in patch',
    body: `A secret of kind "${kind}" was detected in this added line and redacted before review.`,
    severity: 'high',
    category: 'security',
    evidence,
    confidence: 1,
  };
}

/**
 * Builds a map from 1-based patch-text line number → new-side file line number
 * for every added or context line in the patch. Used to correlate `redactSecrets`
 * findings (which use patch-text line numbers) with file line numbers.
 */
export function buildPatchLineToNewLineMap(patch: string): Map<number, number> {
  const result = new Map<number, number>();
  const lines = patch.split('\n');
  let patchLineNum = 1;
  let newLine = 0;
  const HUNK_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

  for (const line of lines) {
    if (line.startsWith('@@')) {
      const m = line.match(HUNK_RE);
      if (m) {
        newLine = parseInt(m[1] ?? '1', 10);
      }
      patchLineNum++;
      continue;
    }
    if (line.startsWith('+')) {
      result.set(patchLineNum, newLine);
      newLine++;
    } else if (line.startsWith('-')) {
      // removed lines don't have a new-side line number
    } else if (line.startsWith(' ')) {
      result.set(patchLineNum, newLine);
      newLine++;
    }
    patchLineNum++;
  }
  return result;
}

/**
 * Redacts every patch before any model call and turns each real secret found on an added line into
 * a security finding (secrets on context/removed lines or clearly synthetic test-fixture values
 * are redacted without emitting noisy high-severity findings).
 */
export function redactPatches(
  files: ReadonlyArray<{ path: string; patch: string }>,
  knownSecrets: Secret[],
): { files: Array<{ path: string; patch: string }>; securityFindings: Finding[]; genericOrdinals: Map<string, number> } {
  const redacted: Array<{ path: string; patch: string }> = [];
  const securityFindings: Finding[] = [];
  const genericOrdinals = new Map<string, number>();
  for (const file of files) {
    const details: RedactionDetail[] = [];
    const result = redactSecrets(file.patch, knownSecrets, {
      genericOrdinals,
      onRedaction: (detail) => details.push(detail),
    });
    redacted.push({ path: file.path, patch: result.text });
    // redactSecrets reports patch-text line numbers; map them to new-side file lines.
    const patchLineToNewLine = buildPatchLineToNewLineMap(file.patch);
    const parsed = parsePatch(file.patch);
    const testOrFixture = isTestOrFixturePath(file.path);
    for (const detail of details) {
      const newSideLine = patchLineToNewLine.get(detail.line);
      if (newSideLine === undefined || !parsed.addedLines.has(newSideLine)) continue;
      if (testOrFixture && isSyntheticSecretFixture(detail.kind, detail.rawValue)) continue;
      securityFindings.push(
        makeRedactionFinding(file.path, newSideLine, detail.kind, securityFindings.length + 1, detail.replacement),
      );
    }
  }
  return { files: redacted, securityFindings, genericOrdinals };
}

/**
 * The patches inline findings may anchor to. An incremental review passes the full PR diff as
 * `anchorFiles`: a comment must land on a line of the PR's own patch, RIGHT side only (the reviewed
 * patch's LEFT lines belong to the previous head, not the PR base), and only in a file this run
 * reviewed: the rest of the PR is context for a follow-up review, never a place for a finding
 * (ADR-0012, ADR-0030). A finding elsewhere is kept in the summary only.
 */
export function anchorIndexOf(
  reviewed: ReadonlyArray<{ path: string; patch: string }>,
  anchorFiles?: ReadonlyArray<{ path: string; patch?: string | undefined }>,
): Map<string, ParsedPatch> {
  const index = new Map<string, ParsedPatch>();
  if (!anchorFiles) {
    for (const f of reviewed) index.set(f.path, parsePatch(f.patch));
    return index;
  }
  const reviewedPaths = new Set(reviewed.map((f) => f.path));
  for (const f of anchorFiles) {
    if (!f.patch || !reviewedPaths.has(f.path)) continue;
    index.set(f.path, { ...parsePatch(f.patch), leftLines: new Set<number>() });
  }
  return index;
}
