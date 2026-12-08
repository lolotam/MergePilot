import { createGitHubTargetApi, isSignablePrivateKey } from '@mergepilot/github';
import {
  deliverCommentRow,
  deliverIssueRow,
  verifyAlertWriteAccess,
  type AlertDeliveryBoundary,
  type AlertRuntimeContext,
} from './alert-delivery-remote.js';
import {
  mapByMarker,
  reconcileAndObserve,
  scopeSiteAndAlertsToRepository,
} from './alert-delivery-reconcile.js';
import {
  renderExceptionCommentBody,
  renderFixedCommentBody,
  renderIssueBody,
  renderIssueTitle,
} from './alerts-payload.js';
import type { AlertAction, AlertIssueObservation } from './alerts-types.js';
import { AlertEpisodeOverflowError, assertLosslessAlertEpisodes, evaluateAlertEpisodes } from './alerts.js';
import { createGitHubTargetVerifier } from './github-target-verify.js';
import type { GitHubTokenReader } from './github-target.js';
import type { ReserveWebScanAlertEvaluationInput, UpsertWebScanAlertInput, WebScanStore } from './store.js';
import type { WebScanAlertActionKind, WebScanAlertPayload } from './types.js';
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
  const scoped = scopeSiteAndAlertsToRepository(preAuth.site, existingAlerts);
  const prep = await reconcileAndObserve(ctx, scoped.site, scoped.repoAlerts);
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
    episodes: prep.episodes,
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
    const isReplacement =
      (action.kind === 'open-issue' &&
        (prep.observed.get(action.episodeKey) === 'missing' ||
          prep.uncreatedIssueMarkers.has(action.deliveryMarker) ||
          (issueRow !== undefined && issueRow.issueNumber === null))) ||
      (scoped.staleMarkers.has(action.deliveryMarker) && !prep.alertsByMarker.has(action.deliveryMarker));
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
      lastDeliveredAt: null,
      ...(isReplacement ? { allowReplacement: true } : {}),
    });
  }

  const reservedMarkers = new Set(reservations.map((item) => item.deliveryMarker));
  for (const marker of prep.uncreatedIssueMarkers) {
    if (reservedMarkers.has(marker)) continue;
    const staleRow = prep.alertsByMarker.get(marker);
    if (staleRow === undefined) continue;
    reservations.push({
      siteId: staleRow.siteId,
      issueKey: staleRow.issueKey,
      episodeKey: staleRow.episodeKey,
      repositoryId: site.repository.repositoryId,
      installationId: site.repository.installationId,
      githubAccountId: site.repository.githubAccountId,
      issueNumber: null,
      actionKind: staleRow.actionKind ?? 'open-issue',
      payload: staleRow.payload,
      deliveryMarker: staleRow.deliveryMarker,
      deliveryState: 'closed',
      issueState: 'closed',
      occurrenceKeys: staleRow.occurrenceKeys,
      lastDeliveredAt: null,
      allowReplacement: true,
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
    if (res.status === 'refused') return recordRefused(input, site.id, res.reason);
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
