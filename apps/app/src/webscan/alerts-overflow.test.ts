import { describe, expect, it } from 'vitest';
import {
  admitEpisodes,
  AlertEpisodeOverflowError,
  assertLosslessAlertEpisodes,
  MAX_ALERT_EPISODES_PER_SITE,
} from './alerts-episodes.js';
import { evaluateAlertEpisodes } from './alerts.js';
import type { AlertEvaluationInput } from './alerts-types.js';
import { DASHBOARD_BASE_URL, day, outstanding, SITE_ID, THRESHOLDS } from './alerts.fixtures.js';
import type { WebScanAlertEpisode } from './types.js';

function legacyEpisodes(count = MAX_ALERT_EPISODES_PER_SITE + 1): WebScanAlertEpisode[] {
  return Array.from({ length: count }, (_, index) => ({
    episodeKey: `episode-${index}`,
    issueKey: `headers:missing-hsts:retained-${index}.test`,
    state: 'open',
    occurrenceKeys: [`occurrence-${index}`],
    lastChangedAt: day(1).toISOString(),
    issueState: 'open',
    issueRequested: true,
    resolved: false,
    generation: index,
  }));
}

function inputFor(episodes: WebScanAlertEpisode[]): AlertEvaluationInput {
  return {
    trigger: 'scheduled',
    now: day(2),
    siteId: SITE_ID,
    dashboardBaseUrl: DASHBOARD_BASE_URL,
    thresholds: { ...THRESHOLDS, alertMinSeverity: 'low', alertMinValidation: 'Informational' },
    episodes,
    occurrences: [],
    exceptions: [],
  };
}

function expectQuarantined(
  input: AlertEvaluationInput,
  expectedCode: 'legacy_episode_overflow' | 'malformed_episode_state' = 'legacy_episode_overflow',
): void {
  const original = JSON.stringify(input.episodes);
  let returned: unknown;
  let failure: unknown;
  try {
    returned = evaluateAlertEpisodes(input);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(AlertEpisodeOverflowError);
  expect(failure).toMatchObject({
    code: expectedCode,
    episodeCount: Array.isArray(input.episodes) ? input.episodes.length : 0,
    limit: MAX_ALERT_EPISODES_PER_SITE,
  });
  expect(returned).toBeUndefined();
  expect(JSON.stringify(input.episodes)).toBe(original);
  expect(String(failure)).not.toContain('retained-');
}

describe('lossless quarantine and capacity invariants (#197)', () => {
  it.each([
    'pending-comment',
    'unsettled',
    'unresolved',
    'missing',
    'repeated-missing',
    'rollover',
  ])('quarantines all-unsafe legacy candidates for %s without losing associations', (scenario) => {
    const episodes = legacyEpisodes();
    for (const episode of episodes) {
      if (scenario === 'pending-comment' || scenario === 'unsettled') episode.resolved = true;
      if (scenario === 'unsettled') episode.issueState = 'unknown';
      if (scenario === 'missing' || scenario === 'repeated-missing') episode.issueState = 'missing';
      if (scenario === 'missing') episode.issueRequested = false;
      if (scenario === 'rollover') {
        episode.resolved = true;
        episode.issueState = 'closed';
      }
    }
    const input = inputFor(episodes);
    if (scenario.includes('missing')) {
      input.issueStates = episodes.map(({ episodeKey }) => ({ episodeKey, state: 'missing' }));
    }
    // Recovery decision must precede ledger inspection and rollover construction.
    Object.defineProperty(input, 'occurrences', {
      get() {
        throw new Error('Quarantine must run before reading occurrences');
      },
    });
    for (let attempt = 0; attempt < 3; attempt++) expectQuarantined(input);
    input.episodes = [...episodes].reverse();
    expectQuarantined(input);
  });

  it.each(['scheduled', 'manual'] as const)('quarantines %s input even with alerts disabled', (trigger) => {
    expectQuarantined({
      ...inputFor(legacyEpisodes()),
      trigger,
      thresholds: { ...THRESHOLDS, alertsEnabled: false },
    });
  });

  it('checks raw cardinality before duplicate issueKeys can hide legacy overflow', () => {
    const episodes = legacyEpisodes();
    for (const episode of episodes) episode.issueKey = 'same-group';
    expectQuarantined(inputFor(episodes), 'legacy_episode_overflow');
  });

  it.each(['issueKey', 'episodeKey'] as const)('refuses duplicate %s within capacity instead of overwriting', (field) => {
    const episodes = legacyEpisodes(3);
    episodes[1]![field] = episodes[0]![field];
    expectQuarantined(inputFor(episodes), 'malformed_episode_state');
  });

  it('refuses non-array or malformed episode state', () => {
    expect(() => assertLosslessAlertEpisodes(null as unknown as WebScanAlertEpisode[])).toThrowError(
      AlertEpisodeOverflowError,
    );
    const bad = legacyEpisodes(2);
    bad[1]!.episodeKey = ' ';
    expectQuarantined(inputFor(bad), 'malformed_episode_state');
  });

  it('blocks direct admission without mutating oversized existing candidates', () => {
    const candidates = legacyEpisodes().map((episode) => ({ episode, existing: true, pending: true }));
    const original = JSON.stringify(candidates);
    expect(() => admitEpisodes(candidates)).toThrowError(/recovery is required/);
    expect(JSON.stringify(candidates)).toBe(original);
  });

  it('retains capacity-50 state with alerts disabled and preserves capacity invariants across shuffled scans', () => {
    const episodes = legacyEpisodes(MAX_ALERT_EPISODES_PER_SITE);
    expect(
      evaluateAlertEpisodes({
        ...inputFor(episodes),
        thresholds: { ...THRESHOLDS, alertsEnabled: false },
      }),
    ).toEqual({ episodes, actions: [] });

    // Capacity transition: 49 -> 50 -> settle oldest -> 50 across reversed input orderings.
    const groups = Array.from({ length: MAX_ALERT_EPISODES_PER_SITE + 2 }, (_, index) =>
      outstanding({
        occurrenceKey: `occ-${String(index).padStart(2, '0')}`,
        targetKey: `tgt-${String(index).padStart(2, '0')}`,
        issueKey: `headers:missing-hsts:cap-${String(index).padStart(2, '0')}.test`,
        severity: 'high',
        validation: 'Confirmed',
      }),
    );
    const step1 = evaluateAlertEpisodes({
      ...inputFor([]),
      episodes: [],
      occurrences: groups.slice(0, 49),
    });
    expect(step1.episodes).toHaveLength(49);
    const step2 = evaluateAlertEpisodes({
      ...inputFor([]),
      episodes: [...step1.episodes].reverse(),
      occurrences: [...groups].reverse(),
    });
    expect(step2.episodes).toHaveLength(MAX_ALERT_EPISODES_PER_SITE);
    const canonicalOrder = evaluateAlertEpisodes({
      ...inputFor([]),
      episodes: step1.episodes,
      occurrences: groups,
    });
    expect(step2).toEqual(canonicalOrder);

    // cap-00 opened in step1 and cap-01 opened in step2, while cap-02 remained unrequested.
    // Fixing cap-02 proves settled release frees its slot so cap-50 enters.
    const targetKey = 'headers:missing-hsts:cap-02.test';
    const withFixed = groups.map((occ) =>
      occ.finding.issueKey === targetKey ? { ...occ, state: 'fixed' as const } : occ,
    );
    const step3 = evaluateAlertEpisodes({
      ...inputFor([]),
      episodes: step2.episodes,
      occurrences: withFixed,
    });
    expect(step3.episodes).toHaveLength(MAX_ALERT_EPISODES_PER_SITE);
    expect(step3.episodes.some((ep) => ep.issueKey === targetKey)).toBe(false);
    expect(step3.episodes.some((ep) => ep.issueKey === groups[50]!.finding.issueKey)).toBe(true);
  });
});
