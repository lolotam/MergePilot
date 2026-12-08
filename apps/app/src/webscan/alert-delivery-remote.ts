import { isUserPlatformAdmin } from '../admin/guard.js';
import type { AlertIssueState } from './alerts-types.js';
import { deliveryMarker } from './alerts-payload.js';
import {
  GitHubTargetApiError,
  type GitHubTargetApi,
  type GitHubTargetIssue,
  type WebScanGitHubVerifier,
} from './github-target.js';
import type { WebScanStore } from './store.js';
import type {
  WebScanAlert,
  WebScanAlertEpisode,
  WebScanAlertPayload,
  WebScanRepositoryBinding,
  WebScanSettings,
  WebScanSite,
} from './types.js';
import type { WebScanWorkerStore } from './worker-store.js';
import type { WebScanWorkerLogger } from './worker.js';

export interface AlertDeliveryBoundary {
  api: GitHubTargetApi;
  verifier: WebScanGitHubVerifier;
  dashboardBaseUrl: string;
}

export interface AlertRuntimeContext {
  store: WebScanStore;
  workerStore: WebScanWorkerStore;
  platformAdmins: readonly string[];
  delivery: AlertDeliveryBoundary;
  now: () => Date;
  actor: string;
  scanId: string;
  logger?: WebScanWorkerLogger | undefined;
}

export type WriteAccessCheck =
  | { ok: true; binding: WebScanRepositoryBinding; settings: WebScanSettings; site: WebScanSite }
  | { ok: false; reason: string };

/** Re-verifies admin status, site binding, approval, private visibility, and permissions live. */
export async function verifyAlertWriteAccess(
  ctx: AlertRuntimeContext,
  siteId: string,
  expectedOwnerId: string,
  expectedRepo: WebScanRepositoryBinding,
): Promise<WriteAccessCheck> {
  const [settings, site] = await Promise.all([ctx.store.getSettings(), ctx.store.getSite(siteId)]);
  if (settings.paused || !settings.alertsEnabled) {
    return { ok: false, reason: 'alerts_disabled' };
  }
  if (site === null || site.removedAt !== null || site.repository === null) {
    return { ok: false, reason: 'site_unavailable' };
  }
  if (
    site.ownerUserId !== expectedOwnerId ||
    site.repository.repositoryId !== expectedRepo.repositoryId ||
    site.repository.installationId !== expectedRepo.installationId ||
    site.repository.githubAccountId !== expectedRepo.githubAccountId
  ) {
    return { ok: false, reason: 'binding_changed' };
  }
  const admin = await ctx.workerStore.loadAdministratorIdentity(site.ownerUserId);
  if (admin === null || !isUserPlatformAdmin(admin, ctx.platformAdmins)) {
    return { ok: false, reason: 'admin_not_authorized' };
  }
  try {
    const check = await ctx.delivery.verifier.revalidateBinding({
      adminUserId: site.ownerUserId,
      binding: site.repository,
      approvedInstallations: settings.approvedInstallations,
      isAdminStillPlatformAdmin: true,
    });
    if (!check.ok) return { ok: false, reason: check.reason };
  } catch {
    return { ok: false, reason: 'unverifiable' };
  }
  return { ok: true, binding: site.repository, settings, site };
}

/** Commits an updated alert row via upsertAlert and updates the in-memory cache map. */
async function recordRowState(
  ctx: AlertRuntimeContext,
  row: WebScanAlert,
  patch: {
    deliveryState: WebScanAlert['deliveryState'];
    issueState: WebScanAlert['issueState'];
    issueNumber?: number | null | undefined;
    lastDeliveredAt?: Date | null | undefined;
  },
  alertsByMarker: Map<string, WebScanAlert>,
): Promise<WebScanAlert> {
  const updated = await ctx.store.upsertAlert({
    siteId: row.siteId,
    issueKey: row.issueKey,
    episodeKey: row.episodeKey,
    repositoryId: row.repositoryId,
    installationId: row.installationId,
    githubAccountId: row.githubAccountId,
    issueNumber: patch.issueNumber !== undefined ? patch.issueNumber : row.issueNumber,
    actionKind: row.actionKind,
    payload: row.payload,
    deliveryMarker: row.deliveryMarker,
    deliveryState: patch.deliveryState,
    issueState: patch.issueState,
    occurrenceKeys: row.occurrenceKeys,
    lastDeliveredAt:
      patch.lastDeliveredAt !== undefined ? patch.lastDeliveredAt : row.lastDeliveredAt,
  });
  alertsByMarker.set(updated.deliveryMarker, updated);
  return updated;
}

/** Reconciles an open-issue row by marker and creates the issue only when verified absent. */
export async function deliverIssueRow(
  ctx: AlertRuntimeContext,
  row: WebScanAlert,
  expectedOwnerId: string,
  expectedRepo: WebScanRepositoryBinding,
  payloadOverride: WebScanAlertPayload | null,
  alertsByMarker: Map<string, WebScanAlert>,
  options?: { allowCreate?: boolean },
): Promise<
  | { status: 'delivered'; issue: GitHubTargetIssue; created: boolean }
  | { status: 'deferred' }
  | { status: 'unknown' }
  | { status: 'refused'; reason: string }
> {
  if (row.repositoryId !== expectedRepo.repositoryId) {
    return { status: 'refused', reason: 'binding_changed' };
  }
  const preAuth = await verifyAlertWriteAccess(ctx, row.siteId, expectedOwnerId, expectedRepo);
  if (!preAuth.ok) {
    await recordRowState(ctx, row, { deliveryState: 'unknown', issueState: 'unknown' }, alertsByMarker);
    return { status: 'refused', reason: preAuth.reason };
  }
  const repo = preAuth.binding;

  try {
    const existing = await ctx.delivery.api.findIssueByMarker(
      repo.installationId,
      repo.owner,
      repo.name,
      row.deliveryMarker,
    );
    if (existing !== null) {
      await recordRowState(
        ctx,
        row,
        {
          deliveryState: existing.state === 'closed' ? 'closed' : 'sent',
          issueState: existing.state,
          issueNumber: existing.number,
          lastDeliveredAt: row.lastDeliveredAt ?? ctx.now(),
        },
        alertsByMarker,
      );
      return { status: 'delivered', issue: existing, created: false };
    }

    if (options?.allowCreate === false) {
      return { status: 'deferred' };
    }

    const payload = payloadOverride ?? row.payload;
    if (payload === null || payload.title === undefined) {
      await recordRowState(ctx, row, { deliveryState: 'unknown', issueState: 'unknown' }, alertsByMarker);
      return { status: 'unknown' };
    }

    const writeAuth = await verifyAlertWriteAccess(ctx, row.siteId, expectedOwnerId, expectedRepo);
    if (!writeAuth.ok) {
      await recordRowState(ctx, row, { deliveryState: 'unknown', issueState: 'unknown' }, alertsByMarker);
      return { status: 'refused', reason: writeAuth.reason };
    }

    const created = await ctx.delivery.api.createIssue(repo.installationId, repo.owner, repo.name, {
      title: payload.title,
      body: payload.body,
    });
    await recordRowState(
      ctx,
      row,
      {
        deliveryState: created.state === 'closed' ? 'closed' : 'sent',
        issueState: created.state,
        issueNumber: created.number,
        lastDeliveredAt: ctx.now(),
      },
      alertsByMarker,
    );
    return { status: 'delivered', issue: created, created: true };
  } catch (error) {
    if (!(error instanceof GitHubTargetApiError)) throw error;
    ctx.logger?.warn?.('Web scan alert issue delivery stayed unknown', {
      siteId: row.siteId,
      scanId: ctx.scanId,
      status: error.status,
    });
    await recordRowState(ctx, row, { deliveryState: 'unknown', issueState: 'unknown' }, alertsByMarker);
    return { status: 'unknown' };
  }
}

/** Reconciles a comment row by marker and posts the comment only when verified absent. */
export async function deliverCommentRow(
  ctx: AlertRuntimeContext,
  row: WebScanAlert,
  issueNumber: number,
  expectedOwnerId: string,
  expectedRepo: WebScanRepositoryBinding,
  payloadOverride: WebScanAlertPayload | null,
  alertsByMarker: Map<string, WebScanAlert>,
): Promise<{ status: 'delivered' } | { status: 'unknown' } | { status: 'refused'; reason: string }> {
  if (row.repositoryId !== expectedRepo.repositoryId) {
    return { status: 'refused', reason: 'binding_changed' };
  }
  const preAuth = await verifyAlertWriteAccess(ctx, row.siteId, expectedOwnerId, expectedRepo);
  if (!preAuth.ok) {
    await recordRowState(ctx, row, { deliveryState: 'unknown', issueState: 'unknown' }, alertsByMarker);
    return { status: 'refused', reason: preAuth.reason };
  }
  const repo = preAuth.binding;

  try {
    const existing = await ctx.delivery.api.findIssueCommentByMarker(
      repo.installationId,
      repo.owner,
      repo.name,
      issueNumber,
      row.deliveryMarker,
    );
    if (existing !== null) {
      await recordRowState(
        ctx,
        row,
        {
          deliveryState: 'sent',
          issueState: row.issueState === 'closed' ? 'closed' : 'open',
          issueNumber,
          lastDeliveredAt: row.lastDeliveredAt ?? ctx.now(),
        },
        alertsByMarker,
      );
      return { status: 'delivered' };
    }

    const payload = payloadOverride ?? row.payload;
    if (payload === null) {
      await recordRowState(ctx, row, { deliveryState: 'unknown', issueState: 'unknown' }, alertsByMarker);
      return { status: 'unknown' };
    }

    const writeAuth = await verifyAlertWriteAccess(ctx, row.siteId, expectedOwnerId, expectedRepo);
    if (!writeAuth.ok) {
      await recordRowState(ctx, row, { deliveryState: 'unknown', issueState: 'unknown' }, alertsByMarker);
      return { status: 'refused', reason: writeAuth.reason };
    }

    await ctx.delivery.api.createIssueComment(
      repo.installationId,
      repo.owner,
      repo.name,
      issueNumber,
      payload.body,
    );
    await recordRowState(
      ctx,
      row,
      {
        deliveryState: 'sent',
        issueState: row.issueState === 'closed' ? 'closed' : 'open',
        issueNumber,
        lastDeliveredAt: ctx.now(),
      },
      alertsByMarker,
    );
    return { status: 'delivered' };
  } catch (error) {
    if (!(error instanceof GitHubTargetApiError)) throw error;
    ctx.logger?.warn?.('Web scan alert comment delivery stayed unknown', {
      siteId: row.siteId,
      scanId: ctx.scanId,
      status: error.status,
    });
    await recordRowState(ctx, row, { deliveryState: 'unknown', issueState: 'unknown' }, alertsByMarker);
    return { status: 'unknown' };
  }
}

/** Observes one referenced episode's live GitHub issue state without suppressing unknowns. */
export async function observeEpisodeIssueState(
  ctx: AlertRuntimeContext,
  repo: WebScanRepositoryBinding,
  episode: WebScanAlertEpisode,
  alertsByMarker: Map<string, WebScanAlert>,
): Promise<AlertIssueState> {
  const issueMarker = deliveryMarker(episode, 'issue');
  const candidate = alertsByMarker.get(issueMarker);
  const row = candidate !== undefined && candidate.repositoryId === repo.repositoryId ? candidate : undefined;

  if (row !== undefined && row.issueNumber !== null) {
    try {
      const issue = await ctx.delivery.api.getIssue(
        repo.installationId,
        repo.owner,
        repo.name,
        row.issueNumber,
      );
      const nextDeliveryState = issue.state === 'closed' ? 'closed' : 'sent';
      if (row.issueState !== issue.state || row.deliveryState !== nextDeliveryState) {
        await recordRowState(
          ctx,
          row,
          { deliveryState: nextDeliveryState, issueState: issue.state, issueNumber: issue.number },
          alertsByMarker,
        );
      }
      return issue.state;
    } catch (error) {
      if (!(error instanceof GitHubTargetApiError)) throw error;
      if (error.status !== 'not_found') return 'unknown';
    }
  }

  try {
    const found = await ctx.delivery.api.findIssueByMarker(
      repo.installationId,
      repo.owner,
      repo.name,
      issueMarker,
    );
    if (found === null) return 'missing';
    if (row !== undefined) {
      await recordRowState(
        ctx,
        row,
        {
          deliveryState: found.state === 'closed' ? 'closed' : 'sent',
          issueState: found.state,
          issueNumber: found.number,
          lastDeliveredAt: row.lastDeliveredAt ?? ctx.now(),
        },
        alertsByMarker,
      );
    }
    return found.state;
  } catch (error) {
    if (error instanceof GitHubTargetApiError) return 'unknown';
    throw error;
  }
}
