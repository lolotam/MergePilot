import { describe, expect, it } from 'vitest';
import { evaluateAlertEpisodes } from './alerts.js';
import {
  AlertEpisodeOverflowError,
  MAX_ALERT_EPISODES_PER_SITE,
  MAX_ALERT_EPISODE_OCCURRENCES,
  admitEpisodes,
  assertAlertEpisodeCapacity,
  episodeEvictionOrder,
  mergeOccurrenceKeys,
  type AlertEpisodeCandidate,
} from './alerts-episodes.js';
import {
  DASHBOARD_BASE_URL,
  ISSUE_KEY,
  NOW,
  outstanding,
  SITE_ID,
  THRESHOLDS,
} from './alerts.fixtures.js';
import type { WebScanAlertEpisode } from './types.js';

/**
 * The bounded episode state of a site (ADR-0052 section 8).
 *
 * The bound and its eviction are the reason the state of a site can never grow
 * without a limit, so they are proven here.
 */

/** One episode of a fixture site. */
function episode(overrides: Partial<WebScanAlertEpisode> = {}): WebScanAlertEpisode {
  return {
    episodeKey: 'ep-1',
    issueKey: ISSUE_KEY,
    state: 'open',
    occurrenceKeys: [],
    lastChangedAt: NOW.toISOString(),
    issueState: 'none',
    issueRequested: false,
    resolved: false,
    ...overrides,
  };
}

/** One candidate that the state of the site already carries. */
function carried(episode: WebScanAlertEpisode): AlertEpisodeCandidate {
  return { episode, existing: true };
}

describe('the bounded episode state of the website scanner', () => {
  it('refuses oversized existing state rather than silently capping it', () => {
    const candidates = Array.from(
      { length: MAX_ALERT_EPISODES_PER_SITE + 5 },
      (_value, index) =>
        carried(
          episode({
            episodeKey: `ep-${index}`,
            issueKey: `headers:missing-hsts:host-${index}.test`,
            lastChangedAt: new Date(NOW.getTime() + index * 1000).toISOString(),
          }),
        ),
    );

    expect(() => admitEpisodes(candidates)).toThrowError(AlertEpisodeOverflowError);
  });

  it('keeps at most the bounded number of episodes when the site grows past the bound', () => {
    const occurrences = Array.from(
      { length: MAX_ALERT_EPISODES_PER_SITE + 3 },
      (_value, index) =>
        outstanding({
          occurrenceKey: `occurrence-${index}`,
          issueKey: `headers:missing-hsts:host-${index}.test`,
        }),
    );

    const result = evaluateAlertEpisodes({
      trigger: 'scheduled',
      now: NOW,
      siteId: SITE_ID,
      dashboardBaseUrl: DASHBOARD_BASE_URL,
      thresholds: THRESHOLDS,
      episodes: [],
      occurrences,
      exceptions: [],
    });

    expect(result.episodes).toHaveLength(MAX_ALERT_EPISODES_PER_SITE);
  });

  it('evicts a resolved episode before an unresolved one and the oldest episode before the newest one', () => {
    const resolved = episode({
      episodeKey: 'ep-resolved',
      issueKey: 'b',
      lastChangedAt: '2026-01-01T00:00:00.000Z',
      resolved: true,
    });
    const unresolved = episode({
      episodeKey: 'ep-unresolved',
      issueKey: 'a',
      lastChangedAt: '2026-01-01T00:00:00.000Z',
      resolved: false,
    });
    const newest = episode({
      episodeKey: 'ep-newest',
      issueKey: 'c',
      lastChangedAt: '2026-02-01T00:00:00.000Z',
      resolved: false,
    });

    expect(episodeEvictionOrder(resolved, unresolved)).toBeLessThan(0);
    expect(episodeEvictionOrder(unresolved, newest)).toBeLessThan(0);
    expect(episodeEvictionOrder(newest, unresolved)).toBeGreaterThan(0);
  });

  it('preserves the oldest episode when existing state exceeds the bound', () => {
    const candidates = Array.from({ length: MAX_ALERT_EPISODES_PER_SITE + 1 }, (_value, index) =>
      carried(
        episode({
          episodeKey: `ep-${index}`,
          issueKey: `issue-${index}`,
          lastChangedAt: new Date(NOW.getTime() + index * 1000).toISOString(),
        }),
      ),
    );

    const original = JSON.stringify(candidates);
    expect(() => admitEpisodes(candidates)).toThrowError(AlertEpisodeOverflowError);
    expect(JSON.stringify(candidates)).toBe(original);
  });

  it('refuses oversized state consistently, whatever the order of the input', () => {
    const candidates = Array.from({ length: MAX_ALERT_EPISODES_PER_SITE + 4 }, (_value, index) =>
      carried(
        episode({
          episodeKey: `ep-${index}`,
          issueKey: `issue-${index}`,
          lastChangedAt: new Date(NOW.getTime() + index * 1000).toISOString(),
        }),
      ),
    );

    expect(() => admitEpisodes(candidates)).toThrowError(AlertEpisodeOverflowError);
    expect(() => admitEpisodes([...candidates].reverse())).toThrowError(AlertEpisodeOverflowError);
  });

  it('refuses duplicate identities or malformed capacity inputs cleanly', () => {
    expect(() => assertAlertEpisodeCapacity(-1)).toThrowError(AlertEpisodeOverflowError);
    expect(() =>
      admitEpisodes([
        carried(episode({ episodeKey: 'ep-1', issueKey: 'issue-1' })),
        carried(episode({ episodeKey: 'ep-2', issueKey: 'issue-1' })),
      ]),
    ).toThrowError(AlertEpisodeOverflowError);
  });

  it('bounds the occurrence keys of one episode', () => {
    const keys = Array.from({ length: MAX_ALERT_EPISODE_OCCURRENCES + 10 }, (_value, index) =>
      `occurrence-${index}`,
    );

    const merged = mergeOccurrenceKeys([], keys);

    expect(merged).toHaveLength(MAX_ALERT_EPISODE_OCCURRENCES);
    expect(merged[merged.length - 1]).toBe(`occurrence-${keys.length - 1}`);
  });

  it('never lets an episode keep the same occurrence key twice', () => {
    const merged = mergeOccurrenceKeys(['occurrence-1'], ['occurrence-1', 'occurrence-2']);

    expect(merged).toEqual(['occurrence-1', 'occurrence-2']);
  });
});
