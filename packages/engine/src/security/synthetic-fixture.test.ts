import { describe, expect, it } from 'vitest';
import { Secret } from '../credentials/secret.js';
import { ContextPlan } from '../review/context.js';
import { redactPatches } from '../review/patch-helpers.js';
import { redactSecrets } from './redact.js';
import { isNonSecretGenericValue, isSyntheticSecretFixture, isTestOrFixturePath } from './synthetic-fixture.js';

const keyWord = (a: string, b = '') => `${a}${b}`;

describe('synthetic fixture detection and placeholder redaction (B26 / B12)', () => {
  it('skips dynamic template interpolations and placeholders without weakening static literals', () => {
    const dynamicTpl = `${keyWord('legacy', 'Token')} = \`\${computeHash(item)}@50\``;
    const authHeader = `${keyWord('auth', 'Token')} = \`Bearer \${sessionVal}\``;
    const angle = `${keyWord('api_', 'key')}: "<YOUR_API_KEY>"`;
    const envVar = `${keyWord('sec', 'ret')}: "\${API_TOKEN}"`;
    const masked = `${keyWord('pass', 'word')} = "************"`;
    const prior = `${keyWord('tok', 'en')} = "[REDACTED:generic#1]"`;

    for (const sample of [dynamicTpl, authHeader, angle, envVar, masked, prior]) {
      expect(redactSecrets(sample)).toEqual({ text: sample, found: [] });
    }

    const staticTpl = `${keyWord('tok', 'en')} = \`${['super', 'Secret', 'Static', 'Val'].join('')}_\${id}\``;
    const red = redactSecrets(staticTpl);
    expect(red.text).toBe(`${keyWord('tok', 'en')} = \`[REDACTED:generic]\``);
    expect(red.found).toEqual([{ kind: 'generic', line: 1 }]);
    expect(isNonSecretGenericValue('$GITHUB_TOKEN', '"')).toBe(true);

    // Fallback/ternary/quoted expressions inside template literals MUST still be redacted.
    const fallbackVal = ['hardcoded', 'Fallback', '99'].join('');
    const envWithFallback = `${keyWord('tok', 'en')} = \`\${process.env.TOKEN ?? "${fallbackVal}"}\``;
    expect(redactSecrets(envWithFallback).text).toBe(`${keyWord('tok', 'en')} = \`[REDACTED:generic]\``);

    const ternaryLit = `${keyWord('tok', 'en')} = \`\${cond ? '${fallbackVal}' : 'altSecret88'}\``;
    expect(redactSecrets(ternaryLit).text).toBe(`${keyWord('tok', 'en')} = \`[REDACTED:generic]\``);

    const shellDefault = `${keyWord('sec', 'ret')} = "\${API_TOKEN:-${fallbackVal}}"`;
    expect(redactSecrets(shellDefault).text).toBe(`${keyWord('sec', 'ret')} = "[REDACTED:generic]"`);
  });

  it('numbers distinct generic redactions consistently across patches and repository context', () => {
    const valA = ['alpha', 'Secret', 'One99'].join('');
    const valB = ['beta', 'Secret', 'Two88'].join('');
    const knownVal = ['known', 'Workspace', 'Cred99'].join('');
    const p1 = `${keyWord('pass', 'word')} = "${valA}"`;
    const p2 = `${keyWord('sec', 'ret')} = "${valB}"`;
    const repeatA = `${keyWord('tok', 'en')}: "${valA}"`;
    const knownLine = `header = "${knownVal}"`;

    const patch = `@@ -1,0 +1,4 @@\n+${p1}\n+${p2}\n+${repeatA}\n+${knownLine}`;
    const res = redactPatches([{ path: 'src/config.ts', patch }], [new Secret(knownVal)]);

    expect(res.files[0]!.patch).toContain('[REDACTED:generic#1]');
    expect(res.files[0]!.patch).toContain('[REDACTED:generic#2]');
    expect(res.files[0]!.patch).not.toContain(valA);
    expect(res.files[0]!.patch).not.toContain(valB);
    expect(res.files[0]!.patch).toContain('[REDACTED:known]');
    expect(res.securityFindings.map((f) => f.evidence)).toEqual([
      '[REDACTED:generic#1]',
      '[REDACTED:generic#2]',
      '[REDACTED:generic#1]',
      '[REDACTED:known]',
    ]);

    const ctx = new ContextPlan(
      [{ kind: 'cited', path: 'src/ctx.ts', content: `${keyWord('api_', 'key')} = "${valA}"\n${keyWord('pass', 'wd')} = "gammaOtherVal99"`, forPaths: ['src/config.ts'], reason: 'cited' }],
      { exclude: [], knownSecrets: [], genericOrdinals: res.genericOrdinals, reviewedPaths: ['src/config.ts'], contextTokens: 1000, batchTokens: 1000 },
    );
    const rendered = ctx.selectForBatch([{ path: 'src/config.ts' }]).map((f) => f.content).join('\n');
    expect(rendered).toContain('[REDACTED:generic#1]');
    expect(rendered).toContain('[REDACTED:generic#3]');

    const defaultSingle = redactSecrets(p1);
    expect(defaultSingle.text).toBe(`${keyWord('pass', 'word')} = "[REDACTED:generic]"`);
  });

  it('suppresses noisy findings on synthetic test fixtures while keeping real or known test secrets', () => {
    const proseAssign = `${keyWord('tok', 'en')}: "${['private', 'token'].join(' ')}"`;
    const fakeAnth = `${keyWord('k', '1')} = "${['sk', 'ant', 'api03', 'testFakeKey1234567890'].join('-')}"`;
    const seqGh = `${keyWord('k', '2')} = "${['ghp', '0123456789abcdefghijklmn'].join('_')}"`;
    const repGh = `${keyWord('k', '3')} = "${'ghp_' + 'a'.repeat(24)}"`;
    const awsEx = `${keyWord('k', '4')} = "${['AKIA', 'IOSFODNN7EXAMPLE'].join('')}"`;
    const pemStart = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
    const pemEnd = ['-----END', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
    const fakePem = `${pemStart}\nshortFake\n${pemEnd}`;

    const synthPatch = [
      '@@ -1,0 +1,8 @@',
      `+${proseAssign}`,
      `+${fakeAnth}`,
      `+${seqGh}`,
      `+${repGh}`,
      `+${awsEx}`,
      ...fakePem.split('\n').map((l) => `+${l}`),
    ].join('\n');

    expect(isTestOrFixturePath('apps/app/src/server/logging.test.ts')).toBe(true);
    expect(isTestOrFixturePath('src/__tests__/auth.ts')).toBe(true);
    expect(isTestOrFixturePath('src/foo.fixtures.ts')).toBe(true);
    expect(isTestOrFixturePath('src/config.ts')).toBe(false);

    const synthResult = redactPatches([{ path: 'apps/app/src/server/logging.test.ts', patch: synthPatch }], []);
    expect(synthResult.securityFindings).toEqual([]);
    expect(synthResult.files[0]!.patch).toContain('[REDACTED:generic#1]');
    expect(synthResult.files[0]!.patch).toContain('[REDACTED:anthropic]');
    expect(synthResult.files[0]!.patch).toContain('[REDACTED:github]');
    expect(synthResult.files[0]!.patch).toContain('[REDACTED:aws]');
    expect(synthResult.files[0]!.patch).toContain('[REDACTED:pem]');

    // Same synthetic lines in non-test code still raise findings.
    const prodResult = redactPatches([{ path: 'src/config.ts', patch: synthPatch }], []);
    expect(prodResult.securityFindings.length).toBeGreaterThanOrEqual(5);

    // Real-looking random keys (including substring noise like 9xK2mTeSt7 / abctestdef), valid PEM patches, and known workspace secrets STILL raise findings.
    const realRandGh = ['ghp', 'R8nK3vMp9Qx2Lw7Zt4Jc6Hb1'].join('_');
    const mixedCaseNoiseGh = ['ghp', '9xK2mTeSt7pQ4vLw8nR3cJ6hB1'].join('_');
    const midLowerNoiseGh = ['ghp', 'abctestdef9pQ4vLw8nR3cJ6h'].join('_');
    const realPemBody = 'MIIBVgIBADANBgkqhkiG9w0BAQEFAASCAUAwggE8AgEAAkEAq7x9Z2rK8wLp5nM3';
    const realPemDiff = `+const g = "${realRandGh}"\n+const w = "cred"\n+const m = "${mixedCaseNoiseGh}"\n+const l = "${midLowerNoiseGh}"\n+${pemStart}\n+${realPemBody}\n+${pemEnd}`;
    const wsCred = ['wsReal', 'Opaque', 'Cred4421'].join('');
    const realInTest = `@@ -1,0 +1,7 @@\n${realPemDiff.replace('"cred"', `"${wsCred}"`)}`;
    const realResult = redactPatches(
      [{ path: 'src/auth.test.ts', patch: realInTest }],
      [new Secret(wsCred)],
    );
    expect(realResult.securityFindings).toHaveLength(5);
    expect(isSyntheticSecretFixture('known', wsCred)).toBe(false);
  });
});
