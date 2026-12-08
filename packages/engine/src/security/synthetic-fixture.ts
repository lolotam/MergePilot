const TEST_PATH_RE =
  /(?:^|\/)(?:__tests__|__mocks__|__fixtures__|test|tests|e2e|spec|specs|testdata|fixtures)\/|(?:\.(?:test|spec|fixtures?)\.[^./]+$|\/test_[^/]+\.py$|^test_[^/]+\.py$|_test\.(?:py|go|rs)$|(?:^|\/)conftest\.py$)/i;
const EXACT_REDACTED_MARKER_RE =
  /^\[REDACTED(?::(?:known|anthropic|openai|google|github|aws|pem|generic(?:#\d{1,3})?|entropy(?:#\d{1,3})?))?\]$/;
const SCHEME_ONLY_STATIC_RE = /^\s*(?:(?:Bearer|Basic)\s+)?$/i;
const SAFE_TEMPLATE_EXPR_RE =
  /^\s*[A-Za-z_$][A-Za-z0-9_$.]*(?:\(\s*(?:[A-Za-z_$][A-Za-z0-9_$.]*(?:\s*,\s*[A-Za-z_$][A-Za-z0-9_$.]*)*)?\s*\))?\s*$/;
const ANGLE_PLACEHOLDER_RE = /^<[A-Z][A-Z0-9_]{2,}>$/;
const ENV_PLACEHOLDER_RE =
  /^(?:\$\{[A-Za-z_][A-Za-z0-9_.]*\}|\$[A-Z][A-Z0-9]*_[A-Z0-9_]+|\{\{\s*[A-Za-z_][A-Za-z0-9_.]*\s*\}\})$/;
const MASK_RUN_RE = /^([*#xX-])\1{7,}$/;
// Longer alternatives precede prefixes (`testing` before `test`, plurals before singulars).
const FIXTURE_TOKEN_RE =
  /(testing|test|placeholders|placeholder|examples|example|fixtures|fixture|samples|sample|dummies|dummy|fakes|fake|mocks|mock|invalid|malformed|expired|revoked|synthetic)/gi;
const VENDOR_SYNTHETIC_WORDS: readonly string[] = [
  'testing', 'test', 'fake', 'fakes', 'mock', 'mocks', 'dummy', 'dummies',
  'sample', 'samples', 'example', 'examples', 'placeholder', 'placeholders',
  'fixture', 'fixtures', 'invalid', 'malformed', 'expired', 'revoked',
  'synthetic', 'key', 'keys', 'token', 'tokens', 'secret', 'secrets',
  'password', 'passwords', 'cred', 'creds', 'value', 'values',
  'user', 'users', 'admin', 'admins', 'auth', 'api',
];
const GENERIC_SYNTHETIC_WORDS: readonly string[] = [
  ...VENDOR_SYNTHETIC_WORDS,
  'my', 'our', 'your', 'the', 'for', 'new', 'old', 'raw', 'bad', 'valid',
  'local', 'unit', 'dev', 'access', 'refresh', 'session', 'client', 'server',
  'service', 'app', 'bearer', 'basic', 'header', 'private', 'public',
  'passwd', 'apikey', 'credential', 'credentials', 'data', 'base', 'pem', 'rsa',
];
const GENERIC_LABEL_WORDS = new Set([
  'token', 'secret', 'password', 'passwd', 'key', 'apikey', 'credential', 'value',
  'dummy', 'fake', 'mock', 'test', 'testing', 'sample', 'example', 'placeholder',
  'fixture', 'raw', 'private',
]);
const GENERIC_PROSE_WORDS = new Set<string>([...GENERIC_LABEL_WORDS, ...GENERIC_SYNTHETIC_WORDS]);
const SIMPLE_GENERIC_SHAPE_RE = /^[A-Za-z0-9_.:/-]+$/;
const PEM_INNER_RE = /^-----BEGIN [A-Z0-9_ -]*PRIVATE KEY-----([\s\S]*?)-----END [A-Z0-9_ -]*PRIVATE KEY-----$/;
const PEM_TAIL_BOUNDARY_RE = /^(?:\\[rnt])*['"`]\s*[+,]?$/;
const PEM_HEAD_BOUNDARY_RE = /^[+,]?\s*[bBrR]?['"`](?:\\[rnt])*$/;
const PEM_QUOTED_LINE_RE = /^(?:\+\s*)?[bBrR]?(['"`])([A-Za-z0-9+/=_.:\\ -]*)\1(?:\s*[+,])?$/;
const KNOWN_PREFIX_RE = /^(?:sk-ant-(?:api\d+-|oat\d+-)?|sk-proj-|sk-|AIza(?:Sy)?|(?:gh[posu]|github_pat)_|AKIA)/;
const ALPHANUM_SEQUENCE = '0123456789abcdefghijklmnopqrstuvwxyz';

function isAsciiLetter(ch: string | undefined): boolean {
  return ch !== undefined && ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z'));
}

function isUpperAscii(ch: string | undefined): boolean {
  return ch !== undefined && ch >= 'A' && ch <= 'Z';
}

function stripSafeTemplateExpressions(raw: string): string | null {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === '$' && raw[i + 1] === '{') {
      const exprStart = i + 2;
      let depth = 1;
      i = exprStart;
      while (i < raw.length && depth > 0) {
        if (raw[i] === '{') depth++;
        else if (raw[i] === '}') depth--;
        i++;
      }
      if (depth !== 0) return null;
      const expr = raw.slice(exprStart, i - 1);
      if (!SAFE_TEMPLATE_EXPR_RE.test(expr)) return null;
      continue;
    }
    out += raw[i]!;
    i++;
  }
  return out;
}

function hasFixtureKeyword(rawValue: string): boolean {
  for (const match of rawValue.matchAll(FIXTURE_TOKEN_RE)) {
    const word = match[1]!;
    const start = match.index;
    const prev = start > 0 ? rawValue[start - 1] : undefined;
    const next = rawValue[start + word.length];
    const leftOk = !isAsciiLetter(prev) || (prev! >= 'a' && prev! <= 'z' && isUpperAscii(word[0]));
    const rightOk = !isAsciiLetter(next) || isUpperAscii(next);
    const consistentCase =
      word === word.toLowerCase() ||
      word === word.toUpperCase() ||
      (isUpperAscii(word[0]) && word.slice(1) === word.slice(1).toLowerCase());
    if (leftOk && rightOk && consistentCase) return true;
  }
  return false;
}

function ascendingRunCoverage(value: string, minRun: number): number {
  const lower = value.toLowerCase();
  let covered = 0;
  let i = 0;
  while (i <= lower.length - minRun) {
    if (!ALPHANUM_SEQUENCE.includes(lower.slice(i, i + minRun))) {
      i++;
      continue;
    }
    let len = minRun;
    while (i + len < lower.length && ALPHANUM_SEQUENCE.includes(lower.slice(i, i + len + 1))) {
      len++;
    }
    covered += len;
    i += len;
  }
  return covered;
}

function isSyntheticDigitRun(digits: string): boolean {
  if (digits.length <= 8 || /^(\d{1,2})\1+$/.test(digits)) return true;
  return ascendingRunCoverage(digits, 4) >= Math.ceil(digits.length * 0.8);
}

function canSegmentWords(lowerWord: string, words: readonly string[]): boolean {
  const dp = new Uint8Array(lowerWord.length + 1);
  dp[0] = 1;
  for (let i = 0; i < lowerWord.length; i++) {
    if (dp[i] !== 1) continue;
    for (const word of words) {
      if (lowerWord.startsWith(word, i)) {
        dp[i + word.length] = 1;
      }
    }
  }
  return dp[lowerWord.length] === 1;
}

function isStructuredSyntheticValue(
  value: string,
  shapeRe: RegExp,
  splitRe: RegExp,
  words: readonly string[],
): boolean {
  if (!shapeRe.test(value) || !hasFixtureKeyword(value)) return false;
  for (const numMatch of value.matchAll(/[0-9]+/g)) {
    if (!isSyntheticDigitRun(numMatch[0])) return false;
  }
  for (const alphaRun of value.split(splitRe)) {
    if (!alphaRun) continue;
    const tokens = alphaRun.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g);
    if (!tokens || !tokens.every((token) => canSegmentWords(token.toLowerCase(), words))) {
      return false;
    }
  }
  return true;
}

/**
 * Exempts only exact MergePilot `[REDACTED...]` markers and dynamic template expressions whose
 * static text is empty or solely an auth scheme (`Bearer`/`Basic`), keeping real values redacted.
 */
export function isNonSecretGenericValue(val: string, quote: string): boolean {
  const trimmed = val.trim();
  if (EXACT_REDACTED_MARKER_RE.test(trimmed)) return true;
  if (quote === '`' && val.includes('${')) {
    const staticText = stripSafeTemplateExpressions(val);
    if (staticText !== null && SCHEME_ONLY_STATIC_RE.test(staticText)) return true;
  }
  return false;
}

/** True when a changed path matches canonical test, mock, spec, e2e, or fixture layouts. */
export function isTestOrFixturePath(path: string): boolean {
  return TEST_PATH_RE.test(path.replace(/\\/g, '/'));
}

function isSyntheticPem(rawValue: string): boolean {
  const inner = PEM_INNER_RE.exec(rawValue.trim())?.[1];
  if (!inner) return false;
  const rawLines = inner.split(/\r?\n/);
  const lastRaw = rawLines[rawLines.length - 1] ?? '';
  const hasDiffPrefix =
    rawLines.length >= 2 &&
    lastRaw.length > 0 &&
    /^[+ -]/.test(lastRaw) &&
    rawLines.slice(1).every((l) => l.length === 0 || /^[+ -]/.test(l));
  const trimmedLines = rawLines.map((line, idx) =>
    (hasDiffPrefix && idx > 0 && line.length > 0 ? line.slice(1) : line).trim(),
  );
  const firstLine = trimmedLines[0] ?? '';
  const lastLine = trimmedLines[trimmedLines.length - 1] ?? '';
  const quotedBlock =
    trimmedLines.length >= 2 &&
    (PEM_TAIL_BOUNDARY_RE.test(firstLine) || PEM_HEAD_BOUNDARY_RE.test(lastLine));

  const unwrappedLines: string[] = [];
  if (quotedBlock) {
    if (!PEM_TAIL_BOUNDARY_RE.test(firstLine) || !PEM_HEAD_BOUNDARY_RE.test(lastLine)) {
      return false;
    }
    for (let i = 1; i < trimmedLines.length - 1; i++) {
      const line = trimmedLines[i]!;
      if (!line) continue;
      const quoted = PEM_QUOTED_LINE_RE.exec(line);
      if (!quoted) return false;
      unwrappedLines.push(quoted[2]!);
    }
  } else {
    unwrappedLines.push(...trimmedLines);
  }

  const pieces: string[] = [];
  for (const entry of unwrappedLines) {
    for (const part of entry.replace(/\\r\\n|\\[rnt]/g, '\n').split('\n')) {
      const clean = part.trim();
      if (!clean || /^(?:Proc-Type|DEK-Info):\s/i.test(clean)) continue;
      if (!/^[A-Za-z0-9+/=_.-]+$/.test(clean)) return false;
      pieces.push(clean);
    }
  }

  const compact = pieces.join('');
  if (!compact) return inner.trim().length === 0;
  if (compact.includes('.')) {
    return /^[A-Za-z0-9+/=_-]{0,24}\.{3}[A-Za-z0-9+/=_-]{0,24}$/.test(compact);
  }
  if (compact.length <= 16) {
    return (
      /^[A-Za-z0-9+/=]+$/.test(compact) ||
      isStructuredSyntheticValue(compact, /^[A-Za-z0-9_-]+$/, /[0-9_-]+/, GENERIC_SYNTHETIC_WORDS)
    );
  }
  if (!/^[A-Za-z0-9+/=]+$/.test(compact)) {
    return isStructuredSyntheticValue(compact, /^[A-Za-z0-9_-]+$/, /[0-9_-]+/, GENERIC_SYNTHETIC_WORDS);
  }
  return (
    /^(.{1,4})\1{3,}$/.test(compact) ||
    isStructuredSyntheticValue(compact, /^[A-Za-z0-9_-]+$/, /[0-9_-]+/, VENDOR_SYNTHETIC_WORDS)
  );
}

function isSyntheticGeneric(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (/^\d+$/.test(trimmed)) return false;
  if (
    ANGLE_PLACEHOLDER_RE.test(trimmed) ||
    ENV_PLACEHOLDER_RE.test(trimmed) ||
    MASK_RUN_RE.test(trimmed)
  ) {
    return true;
  }
  if (trimmed.includes('${')) {
    const staticText = stripSafeTemplateExpressions(trimmed);
    if (staticText !== null) {
      const bare = staticText.replace(/^\s*(?:Bearer|Basic)\s+/i, '');
      if (!/[A-Za-z]/.test(bare) && !/\d{5,}/.test(bare) && bare.length <= 8) return true;
    }
  }
  if (trimmed.length <= 24 && /^[a-z]+(?:\s+[a-z]+){1,2}$/i.test(trimmed)) {
    const words = trimmed.toLowerCase().split(/\s+/);
    if (words.some((w) => GENERIC_LABEL_WORDS.has(w)) && words.every((w) => GENERIC_PROSE_WORDS.has(w))) {
      return true;
    }
  }
  if (/^([A-Za-z*#_-])\1{7,}$/.test(trimmed)) return true;
  if (/[A-Za-z]/.test(trimmed)) {
    if (/^(.{1,4})\1{3,}$/.test(trimmed)) return true;
    if (ascendingRunCoverage(trimmed, 8) >= Math.max(8, Math.ceil(trimmed.length * 0.75))) return true;
  }
  return isStructuredSyntheticValue(trimmed, SIMPLE_GENERIC_SHAPE_RE, /[0-9_.:/-]+/, GENERIC_SYNTHETIC_WORDS);
}

/**
 * True only when a redacted value in a test file is unmistakably synthetic fixture data rather than
 * a live credential or weak numeric secret; `known` workspace secrets are never treated as synthetic.
 */
export function isSyntheticSecretFixture(kind: string, rawValue: string): boolean {
  if (kind === 'known') return false;
  if (kind === 'pem') return isSyntheticPem(rawValue);
  if (kind === 'generic') return isSyntheticGeneric(rawValue);

  const body = rawValue.replace(KNOWN_PREFIX_RE, '');
  if (!body) return false;
  if (kind === 'aws' && body.endsWith('EXAMPLE')) return true;
  if (/^(.{1,4})\1{3,}$/.test(body)) return true;
  if (ascendingRunCoverage(body, 8) >= Math.max(8, Math.ceil(body.length * 0.75))) return true;
  return isStructuredSyntheticValue(body, /^[A-Za-z0-9_-]+$/, /[0-9_-]+/, VENDOR_SYNTHETIC_WORDS);
}
