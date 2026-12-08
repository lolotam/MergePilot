import { describe, expect, it, vi } from 'vitest';
import { occurrenceFinding } from './store.fixtures.js';
import { deliverCompletedScanAlerts } from './alert-delivery.js';
import {
  DELIVERY_ADMIN_EMAIL,
  DELIVERY_NOW,
  makeAlertDeliveryDeps,
  seedDeliveryAdmin,
  setupDeliverySite,
} from './alert-delivery.fixtures.js';
import { GitHubTargetApiError } from './github-target.js';
import { happyApi } from './github-target.fixtures.js';

async function setupRecordedSite() {
  const ctx = await setupDeliverySite({ hostname: 'recover.example' });
  await seedDeliveryAdmin(ctx.db);
  await ctx.store.recordScanOutcome('worker', {
    scanId: ctx.scan.id,
    siteId: ctx.site.id,
    status: 'completed',
    requests: 4,
    pages: 1,
    durationMs: 30,
    findings: [],
    coverage: [],
    updates: [
      {
        state: 'outstanding',
        finding: {
          ...occurrenceFinding({
            occurrenceKey: 'occ-r1',
            issueKey: 'issue-r1',
            evidenceHash: 'hash-r1',
            comparison: 'New',
            evidence: {},
          }),
          severity: 'high',
        },
      },
    ],
  });
  return ctx;
}

describe('durable alert recovery across timeouts, restarts, and deletions (Task 10C / #197)', () => {
  it('reconciles timeout-after-remote-success by marker without creating a duplicate issue', async () => {
    const { db, store, workerStore, site, scan } = await setupRecordedSite();
    try {
      const api = happyApi();
      const timeoutSpy = vi.spyOn(api, 'createIssue').mockImplementationOnce(async (_inst, _o, _n, input) => {
        api.issues.push({ number: 77, state: 'open', body: input.body });
        throw new GitHubTargetApiError('timeout');
      });

      const first = await deliverCompletedScanAlerts({
        siteId: site.id,
        scanId: scan.id,
        trigger: 'scheduled',
        actor: 'worker:crash1',
        store,
        workerStore,
        platformAdmins: [DELIVERY_ADMIN_EMAIL],
        now: () => DELIVERY_NOW,
        delivery: makeAlertDeliveryDeps(api),
      });
      timeoutSpy.mockRestore();

      expect(first).toEqual({ outcome: 'completed', delivered: 0, unknown: 1 });
      expect((await store.listAlerts(site.id))[0]).toMatchObject({
        deliveryState: 'unknown',
        issueState: 'unknown',
        issueNumber: null,
      });
      expect((await store.getSite(site.id))!.alertEpisodes[0]).toMatchObject({
        issueState: 'unknown',
        issueRequested: true,
      });

      const s2 = await store.enqueueScheduledScan('worker:tick', {
        siteId: site.id,
        scheduledFor: new Date('2026-12-09T04:00:00.000Z'),
      });
      const second = await deliverCompletedScanAlerts({
        siteId: site.id,
        scanId: s2.id,
        trigger: 'scheduled',
        actor: 'worker:recover1',
        store,
        workerStore,
        platformAdmins: [DELIVERY_ADMIN_EMAIL],
        now: () => DELIVERY_NOW,
        delivery: makeAlertDeliveryDeps(api),
      });

      expect(second).toEqual({ outcome: 'completed', delivered: 0, unknown: 0 });
      expect(api.issues).toHaveLength(1);
      expect((await store.listAlerts(site.id))[0]).toMatchObject({
        deliveryState: 'sent',
        issueState: 'open',
        issueNumber: 77,
      });
      expect((await store.getSite(site.id))!.alertEpisodes[0]).toMatchObject({ issueState: 'open' });
    } finally {
      await db.close();
    }
  });

  it('replaces a confirmed deleted (404/410) issue once using the same deterministic marker and recovers pending comments', async () => {
    const { db, store, workerStore, site, scan } = await setupRecordedSite();
    try {
      const api = happyApi();
      await deliverCompletedScanAlerts({
        siteId: site.id,
        scanId: scan.id,
        trigger: 'scheduled',
        actor: 'worker:init',
        store,
        workerStore,
        platformAdmins: [DELIVERY_ADMIN_EMAIL],
        now: () => DELIVERY_NOW,
        delivery: makeAlertDeliveryDeps(api),
      });
      const firstMarker = (await store.listAlerts(site.id))[0]!.deliveryMarker;
      expect(api.issues).toHaveLength(1);

      api.issues.length = 0;
      const s2 = await store.enqueueScheduledScan('worker:tick', {
        siteId: site.id,
        scheduledFor: new Date('2026-12-09T04:00:00.000Z'),
      });
      await deliverCompletedScanAlerts({
        siteId: site.id,
        scanId: s2.id,
        trigger: 'scheduled',
        actor: 'worker:replace',
        store,
        workerStore,
        platformAdmins: [DELIVERY_ADMIN_EMAIL],
        now: () => DELIVERY_NOW,
        delivery: makeAlertDeliveryDeps(api),
      });

      expect(api.issues).toHaveLength(1);
      expect(api.issues[0]!.number).toBe(2);
      expect(api.issues[0]!.body).toContain(firstMarker);
      expect((await store.listAlerts(site.id))[0]).toMatchObject({
        deliveryState: 'sent',
        issueState: 'open',
        issueNumber: 2,
      });

      const s3 = await store.enqueueScheduledScan('worker:tick', {
        siteId: site.id,
        scheduledFor: new Date('2026-12-10T04:00:00.000Z'),
      });
      await store.recordScanOutcome('worker', {
        scanId: s3.id,
        siteId: site.id,
        status: 'completed',
        requests: 4,
        pages: 1,
        durationMs: 25,
        findings: [],
        coverage: [],
        updates: [
          {
            state: 'fixed',
            finding: {
              ...occurrenceFinding({
                occurrenceKey: 'occ-r1',
                issueKey: 'issue-r1',
                evidenceHash: 'hash-r1',
                comparison: 'Fixed',
                evidence: null,
              }),
              severity: 'high',
            },
          },
        ],
      });
      const commentTimeoutSpy = vi
        .spyOn(api, 'createIssueComment')
        .mockImplementationOnce(async (_inst, _o, _n, num, body) => {
          const list = api.comments.get(num) ?? [];
          list.push({ id: 99, body });
          api.comments.set(num, list);
          throw new GitHubTargetApiError('timeout');
        });

      await deliverCompletedScanAlerts({
        siteId: site.id,
        scanId: s3.id,
        trigger: 'scheduled',
        actor: 'worker:fix1',
        store,
        workerStore,
        platformAdmins: [DELIVERY_ADMIN_EMAIL],
        now: () => DELIVERY_NOW,
        delivery: makeAlertDeliveryDeps(api),
      });
      commentTimeoutSpy.mockRestore();

      const s4 = await store.enqueueScheduledScan('worker:tick', {
        siteId: site.id,
        scheduledFor: new Date('2026-12-11T04:00:00.000Z'),
      });
      await deliverCompletedScanAlerts({
        siteId: site.id,
        scanId: s4.id,
        trigger: 'scheduled',
        actor: 'worker:fix-recover',
        store,
        workerStore,
        platformAdmins: [DELIVERY_ADMIN_EMAIL],
        now: () => DELIVERY_NOW,
        delivery: makeAlertDeliveryDeps(api),
      });

      expect(api.comments.get(2)).toHaveLength(1);
      const commentRow = (await store.listAlerts(site.id)).find((a) => a.actionKind === 'fixed-comment');
      expect(commentRow).toMatchObject({ deliveryState: 'sent', issueNumber: 2 });
    } finally {
      await db.close();
    }
  });
});
