import { describe, expect, it } from 'vitest';
import type { RetainedOccurrence, Severity, Validation } from '@mergepilot/webscan';
import { AlertEpisodeOverflowError, MAX_ALERT_EPISODES_PER_SITE } from './alerts-episodes.js';
import { evaluateAlertEpisodes } from './alerts.js';
import type { AlertEvaluationInput } from './alerts-types.js';
import {
  actionsOfKind,
  DASHBOARD_BASE_URL,
  day,
  outstanding,
  provenFixed,
  runAlertScenario,
  SITE_ID,
  THRESHOLDS,
} from './alerts.fixtures.js';

/**
 * How the engine treats an issue that is reported missing (ADR-0052 section 8).
 *
 * A report that an issue is missing is what offers it again, also when the issue that
 * is missing is the replacement of an earlier one, and it is read against the episode
 * that was persisted even when the evaluation rolls the group over to a new episode.
 */

const EVERY_GROUP = { alertMinSeverity: 'low', alertMinValidation: 'Informational' } as const;

interface GroupLevel {
  severity: Severity;
  validation: Validation;
}

function issueKeyOf(index: number): string {
  return `headers:missing-hsts:host-${String(index).padStart(2, '0')}.test`;
}

function group(index: number, level: GroupLevel): RetainedOccurrence {
  return outstanding({
    occurrenceKey: `occurrence-${String(index).padStart(2, '0')}`,
    targetKey: `target-${String(index).padStart(2, '0')}`,
    issueKey: issueKeyOf(index),
    severity: level.severity,
    validation: level.validation,
  });
}

const HIGH: GroupLevel = { severity: 'high', validation: 'Confirmed' };

describe('an issue that is reported missing', () => {
  it('requests the replacement of a missing issue exactly once, however often it is reported missing', () => {
    const occurrences = [group(0, HIGH)];
    const scenario = runAlertScenario(
      [
        { trigger: 'scheduled', at: day(1), occurrences },
        // The issue is confirmed missing: the replacement is requested.
        {
          trigger: 'scheduled',
          at: day(2),
          occurrences,
          issueStates: [{ issueKey: issueKeyOf(0), state: 'missing' }],
        },
        // Nothing is reported about the replacement yet: it is waited for.
        { trigger: 'scheduled', at: day(3), occurrences },
        // The replacement is reported missing again: still one request per marker, the
        // delivery layer reconciles the delivery by marker.
        {
          trigger: 'scheduled',
          at: day(4),
          occurrences,
          issueStates: [{ issueKey: issueKeyOf(0), state: 'missing' }],
        },
      ],
      { thresholds: EVERY_GROUP },
    );

    expect(actionsOfKind(scenario.actions[1] ?? [], 'open-issue')).toHaveLength(1);
    expect(actionsOfKind(scenario.actions[2] ?? [], 'open-issue')).toHaveLength(0);
    expect(actionsOfKind(scenario.actions[3] ?? [], 'open-issue')).toHaveLength(0);
  });

  it('quarantines oversized state before a missing observation can trigger rollover', () => {
    const seeded = runAlertScenario(
      [
        {
          trigger: 'manual',
          at: day(1),
          occurrences: Array.from({ length: MAX_ALERT_EPISODES_PER_SITE }, (_value, index) =>
            group(index, { severity: 'low', validation: 'Confirmed' }),
          ),
        },
      ],
      { thresholds: EVERY_GROUP },
    );
    const withIssue = seeded.episodes.slice(1).map((episode) => ({
      ...episode,
      issueState: 'open' as const,
      issueRequested: true,
    }));
    const rolling = seeded.episodes[0];
    if (rolling === undefined) throw new Error('the seed holds no episode');
    const requested = { ...rolling, issueState: 'none' as const, issueRequested: true };

    const input: AlertEvaluationInput = {
      trigger: 'manual',
      now: day(2),
      siteId: SITE_ID,
      dashboardBaseUrl: DASHBOARD_BASE_URL,
      thresholds: { ...THRESHOLDS, ...EVERY_GROUP },
      episodes: [requested, ...withIssue, {
        ...rolling,
        episodeKey: 'extra-episode',
        issueKey: issueKeyOf(MAX_ALERT_EPISODES_PER_SITE),
        issueState: 'open' as const,
        issueRequested: true,
      }],
      occurrences: [
        group(0, { severity: 'critical', validation: 'Confirmed' }),
        ...Array.from({ length: MAX_ALERT_EPISODES_PER_SITE }, (_value, index) =>
          group(index + 1, { severity: 'low', validation: 'Confirmed' }),
        ),
      ],
      exceptions: [],
      issueStates: [
        { episodeKey: requested.episodeKey, state: 'missing' as const },
        ...withIssue.map((episode) => ({ episodeKey: episode.episodeKey, state: 'open' as const })),
        { episodeKey: 'extra-episode', state: 'open' as const },
      ],
    };

    const original = JSON.stringify(input.episodes);
    expect(() => evaluateAlertEpisodes(input)).toThrowError(AlertEpisodeOverflowError);
    expect(JSON.stringify(input.episodes)).toBe(original);
  });

  it('starts a clean rolled-over episode on manual and withheld scheduled scans after missing (#197)', () => {
    const seeded = runAlertScenario(
      [
        {
          trigger: 'scheduled',
          at: day(1),
          occurrences: [
            group(0, { severity: 'medium', validation: 'Confirmed' }),
            group(1, { severity: 'high', validation: 'Confirmed' }),
          ],
        },
      ],
      { thresholds: EVERY_GROUP },
    );
    const rolledManual = evaluateAlertEpisodes({
      trigger: 'manual',
      now: day(2),
      siteId: SITE_ID,
      dashboardBaseUrl: DASHBOARD_BASE_URL,
      thresholds: { ...THRESHOLDS, ...EVERY_GROUP },
      episodes: seeded.episodes.map((episode) =>
        episode.issueKey === issueKeyOf(0)
          ? { ...episode, resolved: true, outcome: 'fixed', issueState: 'open', issueRequested: true }
          : { ...episode, issueState: 'open', issueRequested: true },
      ),
      occurrences: [
        group(0, { severity: 'medium', validation: 'Confirmed' }),
        group(1, { severity: 'high', validation: 'Confirmed' }),
      ],
      exceptions: [],
      issueStates: [
        { episodeKey: seeded.episodes[0]!.episodeKey, state: 'missing' },
        { episodeKey: seeded.episodes[1]!.episodeKey, state: 'open' },
      ],
    });
    const newManual = rolledManual.episodes.find((ep) => ep.issueKey === issueKeyOf(0))!;
    expect(newManual.generation).toBe(1);
    expect(newManual.episodeKey).not.toBe(seeded.episodes[0]!.episodeKey);
    expect(newManual.issueState).toBe('none');
    expect(newManual.issueRequested).toBe(false);
    expect(newManual.outcome).toBeUndefined();

    // When another critical group wins the single open-issue slot on a scheduled scan,
    // a rolled-over missing group keeps issueState='none' and issueRequested=false (never inherits).
    const baseAtCap = runAlertScenario(
      [
        {
          trigger: 'manual',
          at: day(1),
          occurrences: Array.from({ length: MAX_ALERT_EPISODES_PER_SITE - 1 }, (_, i) =>
            group(i, { severity: 'medium', validation: 'Confirmed' }),
          ),
        },
      ],
      { thresholds: EVERY_GROUP },
    );
    const target = baseAtCap.episodes[0]!;
    const evalScheduled = evaluateAlertEpisodes({
      trigger: 'scheduled',
      now: day(2),
      siteId: SITE_ID,
      dashboardBaseUrl: DASHBOARD_BASE_URL,
      thresholds: { ...THRESHOLDS, ...EVERY_GROUP },
      episodes: [
        { ...target, issueState: 'open', issueRequested: true },
        ...baseAtCap.episodes.slice(1).map((ep) => ({ ...ep, issueState: 'open' as const, issueRequested: true })),
      ],
      occurrences: [
        group(0, { severity: 'high', validation: 'Confirmed' }),
        ...Array.from({ length: MAX_ALERT_EPISODES_PER_SITE - 2 }, (_, i) =>
          group(i + 1, { severity: 'medium', validation: 'Confirmed' }),
        ),
        group(MAX_ALERT_EPISODES_PER_SITE - 1, { severity: 'critical', validation: 'Confirmed' }),
      ],
      exceptions: [],
      issueStates: [{ episodeKey: target.episodeKey, state: 'missing' }],
    });
    const withheld = evalScheduled.episodes.find((ep) => ep.issueKey === issueKeyOf(0))!;
    expect(withheld.generation).toBe(1);
    expect(withheld.issueState).toBe('none');
    expect(withheld.issueRequested).toBe(false);
    expect(evalScheduled.actions).toHaveLength(1);
    expect(evalScheduled.actions[0]?.episodeKey).toBe(
      evalScheduled.episodes.find((ep) => ep.issueKey === issueKeyOf(MAX_ALERT_EPISODES_PER_SITE - 1))?.episodeKey,
    );
    // Repeated resolution without missing does not regress once resolved under capacity 50.
    expect(provenFixed({ occurrenceKey: 'o', targetKey: 't', issueKey: issueKeyOf(0) }).state).toBe('fixed');
  });
});
