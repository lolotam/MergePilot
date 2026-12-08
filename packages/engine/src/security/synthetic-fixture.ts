const TEST_PATH_RE =
  /(?:^|\/)(?:__tests__|__mocks__|__fixtures__|test|tests|fixtures)\/|\.(?:test|spec|fixtures?)\.[cm]?[jt]sx?$/i;
const REDACTED_MARKER_RE = /^\[REDACTED(?::[^\]]+)?\]$/i;
const STAR_REDACTED_RE = /^\*{3,}REDACTED\*{3,}$/i;
const ANGLE_PLACEHOLDER_RE = /^<[A-Za-z0-9_.:-]+>$/;
const ENV_PLACEHOLDER_RE =
  /^(?:\$\{[A-Za-z_][A-Za-z0-9_.]*\}|\$[A-Z][A-Z0-9_]{2,}|\{\{\s*[A-Za-z_][A-Za-z0-9_.]*\s*\}\})$/;
const MASK_RUN_RE = /^([*xX0#._-])\1{7,}$/;
const SAFE_TEMPLATE_EXPR_RE =
  /^\s*[A-Za-z_$][A-Za-z0-9_$.]*(?:\(\s*(?:[A-Za-z_$][A-Za-z0-9_$.]*(?:\s*,\s*[A-Za-z_$][A-Za-z0-9_$.]*)*)?\s*\))?\s*$/;
const FIXTURE_TOKEN_RE =
  /(test|testing|fake|mock|dummy|sample|example|placeholder|fixture|invalid|malformed|expired|revoked|synthetic)/gi;
const PLAIN_PROSE_RE = /^[a-z]+(?:\s+[a-z]+)+$/i;
const PEM_INNER_RE = /^-----BEGIN [A-Z0-9_ -]*PRIVATE KEY-----([\s\S]*?)[+ -]?-----END [A-Z0-9_ -]*PRIVATE KEY-----$/;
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

function hasAscendingRun(value: string, minRun: number): boolean {
  const lower = value.toLowerCase();
  for (let i = 0; i <= lower.length - minRun; i++) {
    if (ALPHANUM_SEQUENCE.includes(lower.slice(i, i + minRun))) return true;
  }
  return false;
}

/** True when a quoted generic assignment holds only safe identifiers or placeholders, never a secret. */
export function isNonSecretGenericValue(val: string, quote: string): boolean {
  if (quote === '`' && val.includes('${')) {
    const staticText = stripSafeTemplateExpressions(val);
    if (staticText === null) return false;
    const trimmedStatic = staticText.replace(/^\s*(?:Bearer|Basic)\s+/i, '');
    const staticAlnumCount = (trimmedStatic.match(/[A-Za-z0-9]/g) ?? []).length;
    if (staticAlnumCount < 8) return true;
  }
  const trimmed = val.trim();
  return (
    REDACTED_MARKER_RE.test(trimmed) ||
    STAR_REDACTED_RE.test(trimmed) ||
    ANGLE_PLACEHOLDER_RE.test(trimmed) ||
    ENV_PLACEHOLDER_RE.test(trimmed) ||
    MASK_RUN_RE.test(trimmed)
  );
}

/** True when a changed path lives in a test, mock, or fixture directory or filename. */
export function isTestOrFixturePath(path: string): boolean {
  return TEST_PATH_RE.test(path.replace(/\\/g, '/'));
}

/**
 * True when a redacted value is clearly synthetic fixture data rather than a real credential;
 * exact workspace `known` secrets are never treated as synthetic.
 */
export function isSyntheticSecretFixture(kind: string, rawValue: string): boolean {
  if (kind === 'known') return false;
  if (hasFixtureKeyword(rawValue)) return true;
  if (kind === 'generic' && PLAIN_PROSE_RE.test(rawValue.trim())) return true;
  if (kind === 'pem') {
    const inner = PEM_INNER_RE.exec(rawValue.trim())?.[1];
    if (!inner) return true;
    const compact = inner
      .split(/\r?\n/)
      .map((line) => line.replace(/^[+ -]/, '').trim())
      .join('');
    return compact.length < 44 || !/^[A-Za-z0-9+/=]+$/.test(compact);
  }
  const body = rawValue.replace(KNOWN_PREFIX_RE, '');
  if (/(.)\1{7,}/.test(body) || /^(?:(.{1,4})\1{3,})$/.test(body)) return true;
  return hasAscendingRun(body, 8);
}
