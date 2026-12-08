import { createGitHubTargetApi, isSignablePrivateKey } from '@mergepilot/github';
import {
  deliverCommentRow,
  deliverIssueRow,
  observeEpisodeIssueState,
  verifyAlertWriteAccess,
  type AlertDeliveryBoundary,
  type AlertRuntimeContext,
} from './alert-delivery-remote.js';
import {
  deliveryMarker,
  renderExceptionCommentBody,
  renderFixedCommentBody,
  renderIssueBody,
  renderIssueTitle,
} from './alerts-payload.js';
import type { AlertAction, AlertIssueObservation, AlertIssueState } from './alerts-types.js';
import { AlertEpisodeOverflowError, assertLosslessAlertEpisodes, evaluateAlertEpisodes } from './alerts.js';
import { createGitHubTargetVerifier } from './github-target-verify.js';
import type { GitHubTokenReader } from './github-target.js';
import type { ReserveWebScanAlertEvaluationInput, UpsertWebScanAlertInput, WebScanStore } from './store.js';
import type { WebScanAlert, WebScanAlertActionKind, WebScanAlertEpisode, WebScanAlertPayload, WebScanSite } from './types.js';
import type { WebScanWorkerStore } from './worker-store.js';
import type { WebScanWorkerLogger } from './worker.js';

export type WebScanAlertDeliveryDeps = AlertDeliveryBoundary;

export interface DeliverCompletedScanAlertsInput {
  siteId: string;
  scanId: string;
  trigger: 'manual' | 'scheduled';
  actor: string;
  store: WebScanStore;
  workerStore: WebScanWorkerStore;
  platformAdmins: readonly string[];
  now: () => Date;
  logger?: WebScanWorkerLogger | undefined;
  delivery?: WebScanAlertDeliveryDeps | undefined;
}

export type AlertDeliveryRunOutcome =
  | { outcome: 'quarantined'; code: string }
  | { outcome: 'manual_updated' }
  | { outcome: 'disabled' }
  | { outcome: 'unbound' }
  | { outcome: 'unconfigured' }
  | { outcome: 'refused'; reason: string }
  | { outcome: 'completed'; delivered: number; unknown: number };

/** Builds worker alert delivery dependencies when the GitHub App is configured with a signable RSA key. */
export function createWorkerAlertDelivery(options: {
  baseUrl: string;
  appId: string;
  privateKey: string;
  readUserToken: GitHubTokenReader;
  onInvalidKey?: () => void;
}): WebScanAlertDeliveryDeps | undefined {
  const appId = options.appId.trim();
  const privateKey = options.privateKey.trim();
  if (appId === '' || privateKey === '') return undefined;
  if (!isSignablePrivateKey(privateKey)) {
    options.onInvalidKey?.();
    return undefined;
  }
  const api = createGitHubTargetApi({ appId, privateKey });
  const verifier = createGitHubTargetVerifier({ api, readUserToken: options.readUserToken });
  return { api, verifier, dashboardBaseUrl: options.baseUrl };
}

function payloadForAction(action: AlertAction): {
  actionKind: WebScanAlertActionKind;
  payload: WebScanAlertPayload;
} | null {
  switch (action.kind) {
    case 'open-issue':
      return {
        actionKind: 'open-issue',
        payload: { title: renderIssueTitle(action), body: renderIssueBody(action) },
      };
    case 'fixed-comment':
      return { actionKind: 'fixed-comment', payload: { body: renderFixedCommentBody(action) } };
    case 'resolved-by-exception-comment':
      return {
        actionKind: 'resolved-by-exception-comment',
        payload: { body: renderExceptionCommentBody(action) },
      };
    case 'mark-unknown':
      return null;
  }
}

function needsIssueLookup(episode: WebScanAlertEpisode): boolean {
  return (
    episode.issueRequested === true ||
    episode.issueState === undefined ||
    episode.issueState !== 'none'
  );
}

function mapByMarker(alerts: readonly WebScanAlert[]): Map<string, WebScanAlert> {
  return new Map(alerts.map((row) => [row.deliveryMarker, row]));
}

function resolveEpisodeIssueNumber(
  episode: WebScanAlertEpisode,
  alertsByMarker: Map<string, WebScanAlert>,
  alerts: readonly WebScanAlert[],
): number | null {
  const byMarker = alertsByMarker.get(deliveryMarker(episode, 'issue'))?.issueNumber;
  if (byMarker !== undefined && byMarker !== null) return byMarker;
  const legacy = alerts.find(
    (row) => row.episodeKey === episode.episodeKey && (row.actionKind === 'open-issue' || row.actionKind === null),
  );
  return legacy?.issueNumber ?? null;
}

/** Retries unfinished reservations and observes current GitHub issue state prior to evaluation. */
async function reconcileAndObserve(
  ctx: AlertRuntimeContext,
  site: WebScanSite,
  alerts: WebScanAlert[],
): Promise<
  | { ok: true; observed: Map<string, AlertIssueState>; failedIssueMarkers: Set<string>; alertsByMarker: Map<string, WebScanAlert> }
  | { ok: false; reason: string }
> {
  const expectedRepo = site.repository!;
  const alertsByMarker = mapByMarker(alerts);
  const observed = new Map<string, AlertIssueState>();
  const failedIssueMarkers = new Set<string>();

  for (const episode of site.alertEpisodes) {
    const issueMarker = deliveryMarker(episode, 'issue');
    const row = alertsByMarker.get(issueMarker);
    if (
      row !== undefined &&
      row.issueNumber === null &&
      (row.actionKind === 'open-issue' || row.actionKind === null) &&
      (row.deliveryState === 'pending' || row.deliveryState === 'unknown')
    ) {
      const retry = await deliverIssueRow(ctx, row, site.ownerUserId, expectedRepo, row.payload, alertsByMarker);
      if (retry.status === 'refused') return { ok: false, reason: retry.reason };
      if (retry.status === 'delivered') observed.set(episode.episodeKey, retry.issue.state);
      else {
        failedIssueMarkers.add(issueMarker);
        observed.set(episode.episodeKey, 'unknown');
      }
      continue;
    }

    if (needsIssueLookup(episode)) {
      const state = await observeEpisodeIssueState(ctx, expectedRepo, episode, alertsByMarker);
      observed.set(episode.episodeKey, state);
      if (state === 'unknown') failedIssueMarkers.add(issueMarker);
    }
  }

  for (const row of alerts) {
    if (row.deliveryState !== 'pending' && row.deliveryState !== 'unknown') continue;
    if (row.actionKind !== 'fixed-comment' && row.actionKind !== 'resolved-by-exception-comment') continue;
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

  return { ok: true, observed, failedIssueMarkers, alertsByMarker };
}

async function recordRefused(
  input: DeliverCompletedScanAlertsInput,
  siteId: string,
  reason: string,
): Promise<AlertDeliveryRunOutcome> {
  await input.workerStore.appendAuditSummary({
    actor: input.actor,
    action: 'alert.refused',
    targetType: 'site',
    targetId: siteId,
    after: { scanId: input.scanId, reason },
  });
  return { outcome: 'refused', reason };
}

/** Executes alert evaluation and durable GitHub delivery for one completed scan. */
export async function deliverCompletedScanAlerts(
  input: DeliverCompletedScanAlertsInput,
): Promise<AlertDeliveryRunOutcome> {
  const site = await input.store.getSite(input.siteId);
  if (site === null || site.removedAt !== null) return { outcome: 'disabled' };

  try {
    assertLosslessAlertEpisodes(site.alertEpisodes);
  } catch (error) {
    if (!(error instanceof AlertEpisodeOverflowError)) throw error;
    input.logger?.warn?.('The web scan alert state was quarantined', {
      siteId: site.id,
      scanId: input.scanId,
      code: error.code,
    });
    await input.workerStore.appendAuditSummary({
      actor: input.actor,
      action: 'alert.quarantined',
      targetType: 'site',
      targetId: site.id,
      after: { scanId: input.scanId, code: error.code },
    });
    return { outcome: 'quarantined', code: error.code };
  }

  const settings = await input.store.getSettings();
  const [occurrences, exceptions] = await Promise.all([
    input.store.listRetainedOccurrences(site.id),
    input.store.listExceptions(site.id),
  ]);

  if (input.trigger === 'manual') {
    const manualEval = evaluateAlertEpisodes({
      trigger: 'manual',
      now: input.now(),
      siteId: site.id,
      dashboardBaseUrl: input.delivery?.dashboardBaseUrl ?? '',
      thresholds: {
        alertsEnabled: settings.alertsEnabled,
        alertMinSeverity: settings.alertMinSeverity,
        alertMinValidation: settings.alertMinValidation,
      },
      episodes: site.alertEpisodes,
      occurrences,
      exceptions,
    });
    if (
      settings.alertsEnabled &&
      JSON.stringify(manualEval.episodes) !== JSON.stringify(site.alertEpisodes)
    ) {
      await input.store.setSiteAlertEpisodes(input.actor, site.id, manualEval.episodes);
    }
    return { outcome: 'manual_updated' };
  }

  if (!settings.alertsEnabled) return { outcome: 'disabled' };
  if (site.repository === null) return { outcome: 'unbound' };
  if (input.delivery === undefined) return { outcome: 'unconfigured' };

  const ctx: AlertRuntimeContext = {
    store: input.store,
    workerStore: input.workerStore,
    platformAdmins: input.platformAdmins,
    delivery: input.delivery,
    now: input.now,
    actor: input.actor,
    scanId: input.scanId,
    logger: input.logger,
  };

  const preAuth = await verifyAlertWriteAccess(ctx, site.id, site.ownerUserId, site.repository);
  if (!preAuth.ok) return recordRefused(input, site.id, preAuth.reason);

  const existingAlerts = await input.store.listAlerts(site.id);
  const prep = await reconcileAndObserve(ctx, preAuth.site, existingAlerts);
  if (!prep.ok) return recordRefused(input, site.id, prep.reason);

  const issueStates: AlertIssueObservation[] = [...prep.observed.entries()].map(
    ([episodeKey, state]) => ({ episodeKey, state }),
  );
  const evaluation = evaluateAlertEpisodes({
    trigger: 'scheduled',
    now: input.now(),
    siteId: site.id,
    dashboardBaseUrl: input.delivery.dashboardBaseUrl,
    thresholds: {
      alertsEnabled: settings.alertsEnabled,
      alertMinSeverity: settings.alertMinSeverity,
      alertMinValidation: settings.alertMinValidation,
    },
    episodes: preAuth.site.alertEpisodes,
    occurrences,
    exceptions,
    issueStates,
  });

  const episodeByKey = new Map(evaluation.episodes.map((item) => [item.episodeKey, item]));
  const reservations: UpsertWebScanAlertInput[] = [];
  const unknownIssueMarkers = new Set<string>(prep.failedIssueMarkers);

  for (const action of evaluation.actions) {
    const built = payloadForAction(action);
    if (built === null) {
      unknownIssueMarkers.add(action.issueMarker);
      continue;
    }
    const ep = episodeByKey.get(action.episodeKey);
    const issueRow = prep.alertsByMarker.get(action.issueMarker);
    const isReplacement = action.kind === 'open-issue' && prep.observed.get(action.episodeKey) === 'missing';
    reservations.push({
      siteId: site.id,
      issueKey: ep?.issueKey ?? action.episodeKey,
      episodeKey: action.episodeKey,
      repositoryId: site.repository.repositoryId,
      installationId: site.repository.installationId,
      githubAccountId: site.repository.githubAccountId,
      issueNumber: action.kind === 'open-issue' ? null : (issueRow?.issueNumber ?? null),
      actionKind: built.actionKind,
      payload: built.payload,
      deliveryMarker: action.deliveryMarker,
      deliveryState: 'pending',
      issueState: action.kind === 'open-issue' ? 'unknown' : (issueRow?.issueState ?? 'open'),
      occurrenceKeys: ep?.occurrenceKeys ?? [],
      ...(isReplacement ? { allowReplacement: true } : {}),
    });
  }

  const reserveInput: ReserveWebScanAlertEvaluationInput = {
    siteId: site.id,
    episodes: evaluation.episodes,
    reservations,
    unknownIssueMarkers: [...unknownIssueMarkers],
  };
  const reservedRows = await input.store.reserveAlertEvaluation(input.actor, reserveInput);
  const reservedByMarker = mapByMarker(reservedRows);
  for (const [marker, row] of reservedByMarker) prep.alertsByMarker.set(marker, row);

  let delivered = 0;
  let unknown = 0;
  const issueStatesAfter = new Map<string, 'open' | 'closed' | 'unknown'>();
  const ordered = [
    ...evaluation.actions.filter((a) => a.kind === 'open-issue'),
    ...evaluation.actions.filter((a) => a.kind === 'fixed-comment' || a.kind === 'resolved-by-exception-comment'),
  ];

  for (const action of ordered) {
    const row = reservedByMarker.get(action.deliveryMarker);
    if (row === undefined) continue;
    const built = payloadForAction(action);
    if (built === null) continue;

    if (action.kind === 'open-issue') {
      const res = await deliverIssueRow(
        ctx,
        row,
        site.ownerUserId,
        site.repository,
        built.payload,
        prep.alertsByMarker,
      );
      if (res.status === 'refused') return recordRefused(input, site.id, res.reason);
      if (res.status === 'delivered') {
        delivered += 1;
        issueStatesAfter.set(action.episodeKey, res.issue.state);
      } else {
        unknown += 1;
        issueStatesAfter.set(action.episodeKey, 'unknown');
      }
      continue;
    }

    const issueNumber = prep.alertsByMarker.get(action.issueMarker)?.issueNumber ?? row.issueNumber;
    if (issueNumber === null) {
      await input.store.upsertAlert({
        siteId: row.siteId,
        issueKey: row.issueKey,
        episodeKey: row.episodeKey,
        repositoryId: row.repositoryId,
        installationId: row.installationId,
        githubAccountId: row.githubAccountId,
        issueNumber: null,
        actionKind: row.actionKind,
        payload: row.payload,
        deliveryMarker: row.deliveryMarker,
        deliveryState: 'unknown',
        issueState: 'unknown',
        occurrenceKeys: row.occurrenceKeys,
      });
      unknown += 1;
      continue;
    }
    const res = await deliverCommentRow(
      ctx,
      row,
      issueNumber,
      site.ownerUserId,
      site.repository,
      built.payload,
      prep.alertsByMarker,
    );
    if (res.status === 'refused') {
      await input.workerStore.appendAuditSummary({
        actor: input.actor,
        action: 'alert.refused',
        targetType: 'site',
        targetId: site.id,
        after: { scanId: input.scanId, reason: res.reason },
      });
      return { outcome: 'refused', reason: res.reason };
    }
    if (res.status === 'delivered') delivered += 1;
    else unknown += 1;
  }

  if (issueStatesAfter.size > 0) {
    const synced = evaluation.episodes.map((ep) => {
      const next = issueStatesAfter.get(ep.episodeKey);
      if (next === undefined) return ep;
      return {
        ...ep,
        issueState: next,
        state: next === 'closed' ? ('closed' as const) : ('open' as const),
      };
    });
    await input.store.setSiteAlertEpisodes(input.actor, site.id, synced);
  }

  return { outcome: 'completed', delivered, unknown };
}

/** Runs post-completion alert delivery without failing an already-committed scan outcome. */
export async function notifyCompletedScanAlerts(input: DeliverCompletedScanAlertsInput): Promise<void> {
  try {
    await deliverCompletedScanAlerts(input);
  } catch (error) {
    input.logger?.warn?.('The web scan alert delivery failed', {
      scanId: input.scanId,
      siteId: input.siteId,
      error: error instanceof Error ? error.name : 'unknown error',
    });
  }
}
