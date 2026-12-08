import {
  deliverCommentRow,
  deliverIssueRow,
  observeEpisodeIssueState,
  type AlertRuntimeContext,
} from './alert-delivery-remote.js';
import { deliveryMarker } from './alerts-payload.js';
import type { AlertIssueState } from './alerts-types.js';
import type { WebScanAlert, WebScanAlertEpisode, WebScanSite } from './types.js';

function needsIssueLookup(episode: WebScanAlertEpisode): boolean {
  return (
    episode.issueRequested === true ||
    episode.issueState === undefined ||
    episode.issueState !== 'none'
  );
}

function detachEpisodeRepository(episode: WebScanAlertEpisode): WebScanAlertEpisode {
  const detached: WebScanAlertEpisode = {
    ...episode,
    state: 'open',
    ...(episode.issueState !== undefined || episode.issueRequested !== undefined
      ? { issueState: 'none' as const, issueRequested: false }
      : {}),
  };
  if (episode.resolved !== true) {
    delete detached.outcome;
  }
  return detached;
}

/** Builds a lookup map of delivery records indexed by their deterministic marker. */
export function mapByMarker(alerts: readonly WebScanAlert[]): Map<string, WebScanAlert> {
  return new Map(alerts.map((row) => [row.deliveryMarker, row]));
}

/**
 * Separates alert rows and episode issue pointers belonging to a previous repository
 * binding so nothing from repository A is ever queried or commented on inside repository B.
 */
export function scopeSiteAndAlertsToRepository(
  site: WebScanSite,
  allAlerts: readonly WebScanAlert[],
): {
  site: WebScanSite;
  repoAlerts: WebScanAlert[];
  staleMarkers: Set<string>;
} {
  const expectedRepo = site.repository!;
  const repoAlerts: WebScanAlert[] = [];
  const staleMarkers = new Set<string>();
  const repoEpisodeKeys = new Set<string>();
  const otherRepoEpisodeKeys = new Set<string>();

  for (const row of allAlerts) {
    if (row.repositoryId === expectedRepo.repositoryId) {
      repoAlerts.push(row);
      repoEpisodeKeys.add(row.episodeKey);
    } else {
      staleMarkers.add(row.deliveryMarker);
      otherRepoEpisodeKeys.add(row.episodeKey);
    }
  }

  const normalizedEpisodes = site.alertEpisodes.map((episode) =>
    otherRepoEpisodeKeys.has(episode.episodeKey) && !repoEpisodeKeys.has(episode.episodeKey)
      ? detachEpisodeRepository(episode)
      : episode,
  );

  return {
    site: { ...site, alertEpisodes: normalizedEpisodes },
    repoAlerts,
    staleMarkers,
  };
}

function resolveEpisodeIssueNumber(
  episode: WebScanAlertEpisode,
  alertsByMarker: Map<string, WebScanAlert>,
  alerts: readonly WebScanAlert[],
): number | null {
  const byMarker = alertsByMarker.get(deliveryMarker(episode, 'issue'))?.issueNumber;
  if (byMarker !== undefined && byMarker !== null) return byMarker;
  const legacy = alerts.find(
    (row) =>
      row.episodeKey === episode.episodeKey &&
      (row.actionKind === 'open-issue' || row.actionKind === null),
  );
  return legacy?.issueNumber ?? null;
}

/** Retries unfinished reservations and observes current GitHub issue state prior to evaluation. */
export async function reconcileAndObserve(
  ctx: AlertRuntimeContext,
  site: WebScanSite,
  alerts: WebScanAlert[],
): Promise<
  | {
      ok: true;
      episodes: WebScanAlertEpisode[];
      observed: Map<string, AlertIssueState>;
      failedIssueMarkers: Set<string>;
      uncreatedIssueMarkers: Set<string>;
      alertsByMarker: Map<string, WebScanAlert>;
    }
  | { ok: false; reason: string }
> {
  const expectedRepo = site.repository!;
  const alertsByMarker = mapByMarker(alerts);
  const episodes: WebScanAlertEpisode[] = [];
  const observed = new Map<string, AlertIssueState>();
  const failedIssueMarkers = new Set<string>();
  const uncreatedIssueMarkers = new Set<string>();

  for (const episode of site.alertEpisodes) {
    const issueMarker = deliveryMarker(episode, 'issue');
    const row = alertsByMarker.get(issueMarker);
    if (
      row !== undefined &&
      row.issueNumber === null &&
      (row.actionKind === 'open-issue' || row.actionKind === null) &&
      (row.deliveryState === 'pending' || row.deliveryState === 'unknown')
    ) {
      const retry = await deliverIssueRow(
        ctx,
        row,
        site.ownerUserId,
        expectedRepo,
        row.payload,
        alertsByMarker,
        { allowCreate: false },
      );
      if (retry.status === 'refused') return { ok: false, reason: retry.reason };
      if (retry.status === 'delivered') {
        observed.set(episode.episodeKey, retry.issue.state);
        episodes.push(episode);
      } else if (retry.status === 'deferred') {
        uncreatedIssueMarkers.add(issueMarker);
        observed.set(episode.episodeKey, 'none');
        episodes.push({ ...episode, state: 'open', issueState: 'none', issueRequested: false });
      } else {
        failedIssueMarkers.add(issueMarker);
        observed.set(episode.episodeKey, 'unknown');
        episodes.push(episode);
      }
      continue;
    }

    if (needsIssueLookup(episode)) {
      const state = await observeEpisodeIssueState(ctx, expectedRepo, episode, alertsByMarker);
      observed.set(episode.episodeKey, state);
      if (state === 'unknown') failedIssueMarkers.add(issueMarker);
    }
    episodes.push(episode);
  }

  for (const row of alerts) {
    if (row.deliveryState !== 'pending' && row.deliveryState !== 'unknown') continue;
    if (row.actionKind !== 'fixed-comment' && row.actionKind !== 'resolved-by-exception-comment') {
      continue;
    }
    const ep = site.alertEpisodes.find((item) => item.episodeKey === row.episodeKey);
    const issueNumber =
      row.issueNumber ?? (ep === undefined ? null : resolveEpisodeIssueNumber(ep, alertsByMarker, alerts));
    if (issueNumber === null) continue;
    const retry = await deliverCommentRow(
      ctx,
      row,
      issueNumber,
      site.ownerUserId,
      expectedRepo,
      row.payload,
      alertsByMarker,
    );
    if (retry.status === 'refused') return { ok: false, reason: retry.reason };
  }

  return {
    ok: true,
    episodes,
    observed,
    failedIssueMarkers,
    uncreatedIssueMarkers,
    alertsByMarker,
  };
}
