import { describe, expect, it } from 'vitest';
import { Secret } from '../credentials/secret.js';
import { ContextPlan } from '../review/context.js';
import { redactPatches } from '../review/patch-helpers.js';
import { redactSecrets } from './redact.js';
import { isNonSecretGenericValue, isSyntheticSecretFixture, isTestOrFixturePath } from './synthetic-fixture.js';

const keyWord = (a: string, b = '') => `${a}${b}`;

describe('synthetic fixture detection and placeholder redaction (B26 / B12)', () => {
  it('keeps redactSecrets strict while skipping only exact markers and scheme-only dynamic templates', () => {
    const schemeAuth = `${keyWord('auth', 'Token')} = \`Bearer \${sessionVal}\``;
    const bareInterp = `${keyWord('dyn', 'Token')} = \`\${sessionVal}\``;
    const exactMarker = `${keyWord('tok', 'en')} = "[REDACTED:generic#1]"`;

    for (const sample of [schemeAuth, bareInterp, exactMarker]) {
      expect(redactSecrets(sample)).toEqual({ text: sample, found: [] });
    }

    // Weak shapes, short template literals, and fake markers MUST still be redacted everywhere.
    const mustRedactSamples = [
      `${keyWord('pass', 'word')} = "00000000"`,
      `${keyWord('pass', 'word')} = \`p@ss-w0rd!\${id}\``,
      `${keyWord('sec', 'ret')} = \`\${env}_s3cr3t\``,
      `${keyWord('tok', 'en')} = "\${process.env.TOKEN ?? '${['hardcoded', 'Fallback', '99'].join('')}'}"`,
      `${keyWord('tok', 'en')} = \`\${process.env.TOKEN ?? "${['hardcoded', 'Fallback', '99'].join('')}"}\``,
      `${keyWord('pass', 'wd')} = "\${API_TOKEN:-${['hardcoded', 'Default', '99'].join('')}}"`,
      `${keyWord('pass', 'wd')} = "$UP3RS3CRET"`,
      `${keyWord('pass', 'wd')} = "$SECRETPASS1"`,
      `${keyWord('api_', 'key')}: "<Passw0rd123>"`,
      `${keyWord('tok', 'en')} = "[REDACTED:hunter2hunter2]"`,
      `${keyWord('api_', 'key')}: "<YOUR_API_KEY>"`,
      `${keyWord('sec', 'ret')}: "\${API_TOKEN}"`,
      `${keyWord('gh_', 'token')}: "$GITHUB_TOKEN"`,
      `${keyWord('pass', 'word')} = "************"`,
    ];
    for (const sample of mustRedactSamples) {
      expect(redactSecrets(sample).found).toEqual([{ kind: 'generic', line: 1 }]);
    }
    expect(isNonSecretGenericValue('[REDACTED:generic#1]', '"')).toBe(true);
    expect(isNonSecretGenericValue('00000000', '"')).toBe(false);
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

  it('recognizes canonical JS/TS/Python/Go/e2e test paths and suppresses only clear synthetic fixtures', () => {
    for (const p of [
      'apps/app/src/server/logging.test.ts',
      'src/__tests__/auth.ts',
      'src/foo.fixtures.ts',
      'e2e/login.spec.ts',
      'e2e/setup.ts',
      'pkg/test_auth.py',
      'pkg/auth_test.py',
      'cmd/server_test.go',
      'tests/conftest.py',
    ]) {
      expect(isTestOrFixturePath(p)).toBe(true);
    }
    expect(isTestOrFixturePath('src/config.ts')).toBe(false);

    const proseAssign = `${keyWord('tok', 'en')}: "${['private', 'token'].join(' ')}"`;
    const testingAssign = `${keyWord('api_', 'token')}: "${['my', 'testing', 'token'].join('-')}"`;
    const tplAssign = `${keyWord('ref', 'Token')} = \`\${computeHash(item)}@50\``;
    const angleAssign = `${keyWord('api_', 'key')}: "<YOUR_API_KEY>"`;
    const envAssign = `${keyWord('sec', 'ret')}: "$GITHUB_TOKEN"`;
    const maskAssign = `${keyWord('pass', 'wd')} = "************"`;
    const fakeAnth = `${keyWord('k', '1')} = "${['sk', 'ant', 'api03', 'testFakeKey1234567890'].join('-')}"`;
    const seqGh = `${keyWord('k', '2')} = "${['ghp', '0123456789abcdefghijklmn'].join('_')}"`;
    const repGh = `${keyWord('k', '3')} = "${'ghp_' + 'a'.repeat(24)}"`;
    const awsEx = `${keyWord('k', '4')} = "${['AKIA', 'IOSFODNN7EXAMPLE'].join('')}"`;
    const pemStart = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
    const pemEnd = ['-----END', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
    const fakePem = `${pemStart}\nshortFake\n${pemEnd}`;

    const synthPatch = [
      '@@ -1,0 +1,12 @@',
      `+${proseAssign}`,
      `+${testingAssign}`,
      `+${tplAssign}`,
      `+${angleAssign}`,
      `+${envAssign}`,
      `+${maskAssign}`,
      `+${fakeAnth}`,
      `+${seqGh}`,
      `+${repGh}`,
      `+${awsEx}`,
      ...fakePem.split('\n').map((l) => `+${l}`),
    ].join('\n');

    const synthResult = redactPatches([{ path: 'pkg/test_logging.py', patch: synthPatch }], []);
    expect(synthResult.securityFindings).toEqual([]);
    expect(synthResult.files[0]!.patch).toContain('[REDACTED:generic#1]');
    expect(synthResult.files[0]!.patch).toContain('[REDACTED:generic#6]');
    expect(synthResult.files[0]!.patch).toContain('[REDACTED:anthropic]');
    expect(synthResult.files[0]!.patch).toContain('[REDACTED:github]');
    expect(synthResult.files[0]!.patch).toContain('[REDACTED:aws]');
    expect(synthResult.files[0]!.patch).toContain('[REDACTED:pem]');

    // Same synthetic lines in production code remain flagged.
    const prodResult = redactPatches([{ path: 'src/config.ts', patch: synthPatch }], []);
    expect(prodResult.securityFindings.length).toBeGreaterThanOrEqual(10);

    // Real/suspicious secrets in test paths STILL emit `Secret detected in patch`!
    const realRandGh = ['ghp', 'R8nK3vMp9Qx2Lw7Zt4Jc6Hb1'].join('_');
    const mixedTestGh = ['ghp', 'test', 'R8nK3vMp9Qx2Lw7Zt4Jc6Hb1'].join('_');
    const mixedCaseNoiseGh = ['ghp', '9xK2mTeSt7pQ4vLw8nR3cJ6hB1'].join('_');
    const midLowerNoiseGh = ['ghp', 'abctestdef9pQ4vLw8nR3cJ6h'].join('_');
    const passphraseLine = `${keyWord('pass', 'word')} = "${['correct', 'horse', 'battery', 'staple'].join(' ')}"`;
    const zeroPassLine = `${keyWord('pass', 'word')} = "00000000"`;
    const realPemBody = 'MIIBVgIBADANBgkqhkiG9w0BAQEFAASCAUAwggE8AgEAAkEAq7x9Z2rK8wLp5nM3';
    const escapedOneLinePem = `"${pemStart}\\n${realPemBody}\\n${pemEnd}"`;
    const wsCred = ['wsReal', 'Opaque', 'Cred4421'].join('');

    const realInTest = [
      '@@ -1,0 +1,11 @@',
      `+const g = "${realRandGh}"`,
      `+const gt = "${mixedTestGh}"`,
      `+const gm = "${mixedCaseNoiseGh}"`,
      `+const gl = "${midLowerNoiseGh}"`,
      `+${passphraseLine}`,
      `+${zeroPassLine}`,
      `+${pemStart}`,
      `+${realPemBody}`,
      `+${pemEnd}`,
      `+const escapedPem = ${escapedOneLinePem}`,
      `+const w = "${wsCred}"`,
    ].join('\n');

    const realResult = redactPatches(
      [{ path: 'src/auth.test.ts', patch: realInTest }],
      [new Secret(wsCred)],
    );
    expect(realResult.securityFindings).toHaveLength(9);
    expect(isSyntheticSecretFixture('known', wsCred)).toBe(false);
    expect(isSyntheticSecretFixture('pem', 'unparseable-raw-pem')).toBe(false);
  });

  it('classifies adversarial and camelCase vendor bodies in linear time without backtracking', () => {
    const advNumeric = ['ghp', '7392816405'.repeat(6) + 'Q'].join('_');
    const advPrefixedNumeric = ['ghp', 'test', '7392816405'.repeat(6) + 'Q'].join('_');
    const advRepeatedWords = ['ghp', 'test', 'keysample'.repeat(30) + 'Q'].join('_');

    for (const sample of [advNumeric, advPrefixedNumeric, advRepeatedWords]) {
      const startMs = performance.now();
      expect(isSyntheticSecretFixture('github', sample)).toBe(false);
      expect(performance.now() - startMs).toBeLessThan(50);

      const redacted = redactPatches(
        [{ path: 'src/auth.test.ts', patch: `@@ -1,0 +1,1 @@\n+const v = "${sample}"` }],
        [],
      );
      expect(redacted.securityFindings).toHaveLength(1);
      expect(redacted.securityFindings[0]!.title).toBe('Secret detected in patch');
    }

    const camelSynthetic = ['sk', 'proj', 'APIKeyTesting12345678'].join('-');
    const concatSynthetic = ['ghp', 'test', 'fakekey1234567890'].join('_');
    expect(isSyntheticSecretFixture('openai', camelSynthetic)).toBe(true);
    expect(isSyntheticSecretFixture('github', concatSynthetic)).toBe(true);

    const pemStart = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
    const pemEnd = ['-----END', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
    const realPemBody = 'MIIBVgIBADANBgkqhkiG9w0BAQEFAASCAUAwggE8AgEAAkEAq7x9Z2rK8wLp5nM3';
    const mixedGenericRand = ['test', 'R8nK3vMp9Qx2Lw7Zt4Jc6Hb1'].join('-');
    const mixedGenericDigits = ['test', '73928164057392816405'].join('-');
    const mixedProseSecret = ['secret', 'horse', 'battery'].join(' ');
    const pemHeaderTest = `${pemStart}\nProc-Type: 4,test\n${realPemBody}\n${pemEnd}`;

    expect(isSyntheticSecretFixture('generic', mixedGenericRand)).toBe(false);
    expect(isSyntheticSecretFixture('generic', mixedGenericDigits)).toBe(false);
    expect(isSyntheticSecretFixture('generic', mixedProseSecret)).toBe(false);
    expect(isSyntheticSecretFixture('pem', pemHeaderTest)).toBe(false);

    const mixedGenericPatch = [
      '@@ -1,0 +1,7 @@',
      `+${keyWord('pass', 'word')} = "${mixedGenericRand}"`,
      `+${keyWord('pass', 'word')} = "${mixedGenericDigits}"`,
      `+${keyWord('pass', 'word')} = "${mixedProseSecret}"`,
      ...pemHeaderTest.split('\n').map((l) => `+${l}`),
    ].join('\n');
    const mixedGenericResult = redactPatches(
      [{ path: 'src/auth.test.ts', patch: mixedGenericPatch }],
      [],
    );
    expect(mixedGenericResult.securityFindings).toHaveLength(4);

    const structuredDummy = ['dummy', 'client', 'secret', '123'].join('_');
    expect(isSyntheticSecretFixture('generic', structuredDummy)).toBe(true);
    const cleanStructured = redactPatches(
      [{ path: 'src/auth.test.ts', patch: `@@ -1,0 +1,1 @@\n+${keyWord('sec', 'ret')}: "${structuredDummy}"` }],
      [],
    );
    expect(cleanStructured.securityFindings).toEqual([]);

    const weakNum8 = ['1234', '5678'].join('');
    const weakNum10 = ['1234', '567890'].join('');
    const weakDashNum = ['1234', '5678'].join('-');
    const tplNumeric = `\${user}${weakNum8}`;
    const pemWithZeroRun = `${pemStart}\n${'MIIBVgIBADANBg' + 'A'.repeat(14) + 'kqhkiG9w0BAQEFAASCAUAwggE8AgEAAkEAq7x9'}\n${pemEnd}`;

    for (const weak of [weakNum8, weakNum10, weakDashNum, tplNumeric]) {
      expect(isSyntheticSecretFixture('generic', weak)).toBe(false);
    }
    expect(isSyntheticSecretFixture('pem', pemWithZeroRun)).toBe(false);
    expect(isSyntheticSecretFixture('generic', '0123456789abcdef')).toBe(true);

    const weakPatch = [
      '@@ -1,0 +1,7 @@',
      `+${keyWord('pass', 'word')} = "${weakNum8}"`,
      `+${keyWord('pass', 'word')} = "${weakNum10}"`,
      `+${keyWord('pass', 'word')} = "${weakDashNum}"`,
      `+${keyWord('pass', 'word')} = \`${tplNumeric}\``,
      ...pemWithZeroRun.split('\n').map((l) => `+${l}`),
    ].join('\n');
    const weakResult = redactPatches([{ path: 'src/auth.test.ts', patch: weakPatch }], []);
    expect(weakResult.securityFindings).toHaveLength(5);

    const genericPemBegin = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
    const genericPemEnd = ['-----END', 'PRIVATE', 'KEY-----'].join(' ');
    const multiLinePyRealPem = [
      '@@ -1,0 +1,3 @@',
      `+key = b"${genericPemBegin}\\n"`,
      `+b"${realPemBody}\\n"`,
      `+b"${genericPemEnd}"`,
    ].join('\n');
    const singleLinePyRealPem = `@@ -1,0 +1,1 @@\n+key = b"${genericPemBegin}\\n" b"${realPemBody}\\n" b"${genericPemEnd}"`;
    const varConcatRealPem = [
      '@@ -1,0 +1,3 @@',
      `+const k = "${genericPemBegin}\\n" +`,
      '+secretKeyBytes +',
      `+"\\n${genericPemEnd}"`,
    ].join('\n');

    for (const pyPatch of [multiLinePyRealPem, singleLinePyRealPem, varConcatRealPem]) {
      const pyRes = redactPatches([{ path: 'tests/test_auth.py', patch: pyPatch }], []);
      expect(pyRes.securityFindings).toHaveLength(1);
      expect(pyRes.securityFindings[0]!.evidence).toBe('[REDACTED:pem]');
    }
    expect(
      isSyntheticSecretFixture(
        'pem',
        `b"${genericPemBegin}\\n"\nb"${realPemBody}\\n"\nb"${genericPemEnd}"`,
      ),
    ).toBe(false);

    const shortPyFakePem = [
      '@@ -1,0 +1,3 @@',
      `+key = b"${genericPemBegin}\\n"`,
      '+b"shortFake\\n"',
      `+b"${genericPemEnd}"`,
    ].join('\n');
    expect(redactPatches([{ path: 'tests/test_auth.py', patch: shortPyFakePem }], []).securityFindings).toEqual([]);
    expect(isSyntheticSecretFixture('pem', `${genericPemBegin}\nMIIE...\n${genericPemEnd}`)).toBe(true);

    const edLine1 = 'MC4CAQAwBQYDK2VwBCIEIH8x9Z2rK8wL';
    const edLine2 = '+7z9K2vMp9Qx2Lw7Zt4Jc6Hb1R8nK3vM';
    expect(isSyntheticSecretFixture('pem', `${genericPemBegin}\n${edLine1}\n${edLine2}\n${genericPemEnd}`)).toBe(false);
    expect(isSyntheticSecretFixture('pem', `${genericPemBegin}\\n${edLine1}\\n${edLine2}\\n${genericPemEnd}`)).toBe(false);
    const edDiffPatch = [
      '@@ -1,0 +1,4 @@',
      `+${genericPemBegin}`,
      `+${edLine1}`,
      `+${edLine2}`,
      `+${genericPemEnd}`,
    ].join('\n');
    const edPatchRes = redactPatches([{ path: 'src/auth.test.ts', patch: edDiffPatch }], []);
    expect(edPatchRes.securityFindings).toHaveLength(1);
    expect(edPatchRes.securityFindings[0]!.evidence).toBe('[REDACTED:pem]');
  });
});
