import { and, eq, inArray, sql } from 'drizzle-orm';
import type { AppDb } from '../db/pg-store.js';
import type { AppTx } from '../db/workspace-lock.js';
import { webScanAlerts, webScanSites } from '../db/schema.js';
import { appendAudit, WEB_SCAN_ALERT_ACTOR } from './pg-audit.js';
import { toWebScanAlert } from './pg-rows.js';
import type {
  ReserveWebScanAlertEvaluationInput,
  UpsertWebScanAlertInput,
} from './store.js';
import type { WebScanAlert, WebScanAlertEpisode } from './types.js';

/**
 * The alerts of the scanner (ADR-0052 section 8).
 *
 * The bounded episode state lives on the site row, not on a scan snapshot, so it
 * survives the expiry of the snapshots it was derived from. Archiving or pruning an
 * occurrence never touches it, so a churn of targets cannot reopen an episode that is
 * still unresolved.
 */

/** The delivery records of a site. */
export async function listAlerts(db: AppDb, siteId: string): Promise<WebScanAlert[]> {
  const rows = await db.select().from(webScanAlerts).where(eq(webScanAlerts.siteId, siteId));
  return rows.map(toWebScanAlert);
}

/** Writes or refreshes one delivery record inside an active transaction. */
async function upsertAlertTx(
  tx: AppTx,
  input: UpsertWebScanAlertInput,
  now: Date,
  options: { preserveTerminal?: boolean } = {},
): Promise<WebScanAlert> {
  if (options.preserveTerminal && input.allowReplacement !== true) {
    const existingRows = await tx
      .select()
      .from(webScanAlerts)
      .where(eq(webScanAlerts.deliveryMarker, input.deliveryMarker))
      .limit(1);
    const existing = existingRows[0];
    if (
      existing !== undefined &&
      existing.repositoryId === input.repositoryId &&
      (existing.deliveryState === 'sent' || existing.deliveryState === 'closed')
    ) {
      return toWebScanAlert(existing);
    }
  }

  const rows = await tx
    .insert(webScanAlerts)
    .values({
      siteId: input.siteId,
      issueKey: input.issueKey,
      episodeKey: input.episodeKey,
      repositoryId: input.repositoryId,
      installationId: input.installationId,
      githubAccountId: input.githubAccountId,
      issueNumber: input.issueNumber ?? null,
      actionKind: input.actionKind ?? null,
      payload: input.payload ?? null,
      deliveryMarker: input.deliveryMarker,
      deliveryState: input.deliveryState,
      issueState: input.issueState,
      occurrenceKeys: input.occurrenceKeys,
      lastDeliveredAt: input.lastDeliveredAt ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: webScanAlerts.deliveryMarker,
      set: {
        repositoryId: input.repositoryId,
        installationId: input.installationId,
        githubAccountId: input.githubAccountId,
        issueNumber:
          input.issueNumber === undefined ? sql`${webScanAlerts.issueNumber}` : input.issueNumber,
        actionKind:
          input.actionKind === undefined ? sql`${webScanAlerts.actionKind}` : input.actionKind,
        payload: input.payload === undefined ? sql`${webScanAlerts.payload}` : input.payload,
        deliveryState: input.deliveryState,
        issueState: input.issueState,
        occurrenceKeys: input.occurrenceKeys,
        lastDeliveredAt:
          input.lastDeliveredAt === undefined
            ? sql`${webScanAlerts.lastDeliveredAt}`
            : input.lastDeliveredAt,
        updatedAt: now,
      },
    })
    .returning();

  const row = rows[0];
  if (row === undefined) {
    throw new Error('The web scan alert was not written');
  }

  await appendAudit(tx, {
    actor: WEB_SCAN_ALERT_ACTOR,
    action: 'alert.upsert',
    targetType: 'alert',
    targetId: row.id,
    after: {
      siteId: row.siteId,
      deliveryState: row.deliveryState,
      issueState: row.issueState,
      issueNumber: row.issueNumber,
    },
  });

  return toWebScanAlert(row);
}

/**
 * Reserves or refreshes a delivery record.
 *
 * The marker is the idempotency key of the delivery: a second write with the same
 * marker updates the same record instead of opening a second issue.
 *
 * The state and its audit row share one transaction: a delivery state never exists
 * without a record of how it got there.
 */
export async function upsertAlert(db: AppDb, input: UpsertWebScanAlertInput): Promise<WebScanAlert> {
  return db.transaction((tx) => upsertAlertTx(tx, input, new Date()));
}

/**
 * Atomically reserves durable alert delivery rows BEFORE updating the site's bounded
 * episode list in the same transaction under the site row lock.
 */
export async function reserveAlertEvaluation(
  db: AppDb,
  actor: string,
  input: ReserveWebScanAlertEvaluationInput,
): Promise<WebScanAlert[]> {
  return db.transaction(async (tx) => {
    const now = new Date();
    const rows = await tx
      .select()
      .from(webScanSites)
      .where(eq(webScanSites.id, input.siteId))
      .for('update');
    const current = rows[0];
    if (current === undefined) {
      throw new Error('The web scan site was not found');
    }

    const reserved: WebScanAlert[] = [];
    for (const reservation of input.reservations) {
      reserved.push(await upsertAlertTx(tx, reservation, now, { preserveTerminal: true }));
    }

    const unknownMarkers = input.unknownIssueMarkers ?? [];
    if (unknownMarkers.length > 0) {
      const updated = await tx
        .update(webScanAlerts)
        .set({ deliveryState: 'unknown', issueState: 'unknown', updatedAt: now })
        .where(
          and(
            eq(webScanAlerts.siteId, input.siteId),
            inArray(webScanAlerts.deliveryMarker, [...unknownMarkers]),
            ...(current.repositoryId === null ? [] : [eq(webScanAlerts.repositoryId, current.repositoryId)]),
          ),
        )
        .returning();
      for (const row of updated) {
        await appendAudit(tx, {
          actor: WEB_SCAN_ALERT_ACTOR,
          action: 'alert.upsert',
          targetType: 'alert',
          targetId: row.id,
          after: {
            siteId: row.siteId,
            deliveryState: row.deliveryState,
            issueState: row.issueState,
            issueNumber: row.issueNumber,
          },
        });
      }
    }

    await tx
      .update(webScanSites)
      .set({ alertEpisodes: input.episodes, updatedAt: now })
      .where(eq(webScanSites.id, input.siteId));

    await appendAudit(tx, {
      actor,
      action: 'alert.episodes',
      targetType: 'site',
      targetId: input.siteId,
      before: current.alertEpisodes ?? [],
      after: input.episodes,
    });

    return reserved;
  });
}

/**
 * Replaces the bounded episode state of a site.
 *
 * The state is written under the row lock of the site, so two workers never write a
 * state that lost an update. The write and its audit row share one transaction.
 */
export async function setSiteAlertEpisodes(
  db: AppDb,
  actor: string,
  siteId: string,
  episodes: WebScanAlertEpisode[],
): Promise<void> {
  await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(webScanSites)
      .where(eq(webScanSites.id, siteId))
      .for('update');
    const current = rows[0];
    if (current === undefined) {
      throw new Error('The web scan site was not found');
    }

    await tx
      .update(webScanSites)
      .set({ alertEpisodes: episodes, updatedAt: new Date() })
      .where(eq(webScanSites.id, siteId));

    await appendAudit(tx, {
      actor,
      action: 'alert.episodes',
      targetType: 'site',
      targetId: siteId,
      before: current.alertEpisodes ?? [],
      after: episodes,
    });
  });
}

/** The bounded episode state of a site. */
export async function readSiteAlertEpisodes(
  db: AppDb,
  siteId: string,
): Promise<WebScanAlertEpisode[]> {
  const rows = await db
    .select({ episodes: webScanSites.alertEpisodes })
    .from(webScanSites)
    .where(sql`${webScanSites.id} = ${siteId}`);
  return rows[0]?.episodes ?? [];
}
