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
import { deliveryMarker } from './alerts-payload.js';
import { ADMIN, happyApi, HOSTILE_TOKEN } from './github-target.fixtures.js';
import type { WebScanAlertEpisode } from './types.js';

describe('durable web scan alert delivery (Task 10C)', () => {
  it('opens an issue with aggregate counts only and records durable state and audit trail', async () => {
    const { db, store, workerStore, site, scan } = await setupDeliverySite();
    try {
      await seedDeliveryAdmin(db);
      await store.recordScanOutcome('worker', {
        scanId: scan.id,
        siteId: site.id,
        status: 'completed',
        requests: 5,
        pages: 2,
        durationMs: 100,
        findings: [],
        coverage: [],
        updates: [
          {
            state: 'outstanding',
            finding: {
              ...occurrenceFinding({
                occurrenceKey: 'occ-secret-marker',
                issueKey: 'issue-hsts',
                evidenceHash: 'hash-secret-val',
                comparison: 'New',
                evidence: { rawCookie: 'session=topsecret-value' },
              }),
              severity: 'high',
            },
          },
        ],
      });

      const api = happyApi();
      const logs: string[] = [];
      const result = await deliverCompletedScanAlerts({
        siteId: site.id,
        scanId: scan.id,
        trigger: 'scheduled',
        actor: 'worker:a1',
        store,
        workerStore,
        platformAdmins: [DELIVERY_ADMIN_EMAIL],
        now: () => DELIVERY_NOW,
        logger: {
          info: (m, d) => logs.push(JSON.stringify({ m, d })),
          warn: (m, d) => logs.push(JSON.stringify({ m, d })),
          error: (m, d) => logs.push(JSON.stringify({ m, d })),
        },
        delivery: makeAlertDeliveryDeps(api),
      });

      expect(result).toEqual({ outcome: 'completed', delivered: 1, unknown: 0 });
      expect(api.issues).toHaveLength(1);
      const body = api.issues[0]!.body;
      expect(body).toContain('High: 1');
      expect(body).toContain(`https://mergepilot.example.com/admin/web-scan/sites/${site.id}`);
      expect(body).not.toContain('secret-host.example');
      expect(body).not.toContain('topsecret-value');
      expect(body).not.toContain('occ-secret-marker');
      expect(body).not.toContain(HOSTILE_TOKEN);
      expect(logs.join('\n')).not.toContain(HOSTILE_TOKEN);

      const alerts = await store.listAlerts(site.id);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({
        deliveryState: 'sent',
        issueState: 'open',
        issueNumber: 1,
        actionKind: 'open-issue',
      });
      expect((await store.getSite(site.id))!.alertEpisodes[0]).toMatchObject({
        issueState: 'open',
        issueRequested: true,
      });
    } finally {
      await db.close();
    }
  });

  it('refuses remote writes cleanly when admin access or repo privacy is revoked', async () => {
    const { db, store, workerStore, site, scan } = await setupDeliverySite();
    try {
      await seedDeliveryAdmin(db);
      await store.recordScanOutcome('worker', {
        scanId: scan.id,
        siteId: site.id,
        status: 'completed',
        requests: 3,
        pages: 1,
        durationMs: 50,
        findings: [],
        coverage: [],
        updates: [
          {
            state: 'outstanding',
            finding: {
              ...occurrenceFinding({
                occurrenceKey: 'occ-1',
                issueKey: 'issue-1',
                evidenceHash: 'hash-1',
                comparison: 'New',
                evidence: {},
              }),
              severity: 'critical',
            },
          },
        ],
      });

      const api = happyApi();
      api.repository = { ...api.repository!, private: false, visibility: 'public' };
      const outcome = await deliverCompletedScanAlerts({
        siteId: site.id,
        scanId: scan.id,
        trigger: 'scheduled',
        actor: 'worker:a2',
        store,
        workerStore,
        platformAdmins: [DELIVERY_ADMIN_EMAIL],
        now: () => DELIVERY_NOW,
        delivery: makeAlertDeliveryDeps(api),
      });

      expect(outcome).toEqual({ outcome: 'refused', reason: 'not_private' });
      expect(api.issues).toHaveLength(0);
      expect(await store.listAlerts(site.id)).toHaveLength(0);
      expect((await store.getSite(site.id))!.alertEpisodes).toEqual([]);

      api.repository = { ...api.repository!, private: true, visibility: 'private' };
      const spy = vi.spyOn(api, 'findIssueByMarker').mockImplementationOnce(async () => {
        api.repository = { ...api.repository!, private: false, visibility: 'public' };
        return null;
      });
      const raceOutcome = await deliverCompletedScanAlerts({
        siteId: site.id,
        scanId: scan.id,
        trigger: 'scheduled',
        actor: 'worker:a3',
        store,
        workerStore,
        platformAdmins: [DELIVERY_ADMIN_EMAIL],
        now: () => DELIVERY_NOW,
        delivery: makeAlertDeliveryDeps(api),
      });
      spy.mockRestore();
      expect(raceOutcome).toEqual({ outcome: 'refused', reason: 'not_private' });
      expect(api.issues).toHaveLength(0);
    } finally {
      await db.close();
    }
  });

  it('quarantines over-bound legacy alert episodes without touching them or calling GitHub', async () => {
    const { db, store, workerStore, site, scan } = await setupDeliverySite();
    try {
      await seedDeliveryAdmin(db);
      const legacy51: WebScanAlertEpisode[] = Array.from({ length: 51 }, (_, i) => ({
        episodeKey: `ep-${i}`,
        issueKey: `issue-${i}`,
        state: 'open',
        occurrenceKeys: [`occ-${i}`],
        lastChangedAt: DELIVERY_NOW.toISOString(),
      }));
      await store.setSiteAlertEpisodes('legacy-seed', site.id, legacy51);

      const api = happyApi();
      const result = await deliverCompletedScanAlerts({
        siteId: site.id,
        scanId: scan.id,
        trigger: 'scheduled',
        actor: 'worker:q',
        store,
        workerStore,
        platformAdmins: [DELIVERY_ADMIN_EMAIL],
        now: () => DELIVERY_NOW,
        delivery: makeAlertDeliveryDeps(api),
      });

      expect(result).toEqual({ outcome: 'quarantined', code: 'legacy_episode_overflow' });
      expect(api.calls).toEqual([]);
      expect((await store.getSite(site.id))!.alertEpisodes).toHaveLength(51);
      const audits = await store.listAudit({ targetType: 'site', targetId: site.id });
      expect(audits.some((row) => row.action === 'alert.quarantined')).toBe(true);
    } finally {
      await db.close();
    }
  });

  it('keeps manual scan episodes unnotified and supports exception comments without leaking internal reasons', async () => {
    const { db, store, workerStore, site, scan } = await setupDeliverySite({ manual: true });
    try {
      await seedDeliveryAdmin(db);
      await store.recordScanOutcome('worker', {
        scanId: scan.id,
        siteId: site.id,
        status: 'completed',
        requests: 2,
        pages: 1,
        durationMs: 20,
        findings: [],
        coverage: [],
        updates: [
          {
            state: 'outstanding',
            finding: {
              ...occurrenceFinding({
                occurrenceKey: 'occ-ex',
                issueKey: 'issue-ex',
                evidenceHash: 'hash-ex',
                comparison: 'New',
                evidence: {},
              }),
              severity: 'high',
            },
          },
        ],
      });

      const api = happyApi();
      const manualRes = await deliverCompletedScanAlerts({
        siteId: site.id,
        scanId: scan.id,
        trigger: 'manual',
        actor: 'worker:m1',
        store,
        workerStore,
        platformAdmins: [DELIVERY_ADMIN_EMAIL],
        now: () => DELIVERY_NOW,
        delivery: makeAlertDeliveryDeps(api),
      });
      expect(manualRes).toEqual({ outcome: 'manual_updated' });
      expect(api.calls).toEqual([]);

      const s2 = await store.enqueueScheduledScan('worker:tick', {
        siteId: site.id,
        scheduledFor: new Date('2026-12-09T04:00:00.000Z'),
      });
      await deliverCompletedScanAlerts({
        siteId: site.id,
        scanId: s2.id,
        trigger: 'scheduled',
        actor: 'worker:s2',
        store,
        workerStore,
        platformAdmins: [DELIVERY_ADMIN_EMAIL],
        now: () => DELIVERY_NOW,
        delivery: makeAlertDeliveryDeps(api),
      });
      expect(api.issues).toHaveLength(1);

      await store.createException(ADMIN, {
        siteId: site.id,
        occurrenceKey: 'occ-ex',
        evidenceHash: 'hash-ex',
        kind: 'accepted',
        reasonCategory: 'accepted_risk',
        reason: 'INTERNAL-ONLY-FREE-FORM-TEXT',
        expiresAt: null,
      });
      const s3 = await store.enqueueScheduledScan('worker:tick', {
        siteId: site.id,
        scheduledFor: new Date('2026-12-10T04:00:00.000Z'),
      });
      await deliverCompletedScanAlerts({
        siteId: site.id,
        scanId: s3.id,
        trigger: 'scheduled',
        actor: 'worker:s3',
        store,
        workerStore,
        platformAdmins: [DELIVERY_ADMIN_EMAIL],
        now: () => DELIVERY_NOW,
        delivery: makeAlertDeliveryDeps(api),
      });

      const comments = api.comments.get(1) ?? [];
      expect(comments).toHaveLength(1);
      expect(comments[0]!.body).toContain('Resolution: accepted');
      expect(comments[0]!.body).toContain('Reason category: accepted_risk');
      expect(comments[0]!.body).not.toContain('INTERNAL-ONLY-FREE-FORM-TEXT');
      expect(comments[0]!.body).not.toContain('proved every finding of this group fixed');

      const siteAfter = (await store.getSite(site.id))!;
      const ep = siteAfter.alertEpisodes[0]!;
      expect(ep.outcome).toBe('resolved-by-exception');
      expect(
        (await store.listAlerts(site.id)).find(
          (a) => a.deliveryMarker === deliveryMarker(ep, 'resolved-by-exception-comment'),
        ),
      ).toMatchObject({ deliveryState: 'sent', actionKind: 'resolved-by-exception-comment' });
    } finally {
      await db.close();
    }
  });

  it('marks inaccessible issues (403) as unknown without suppressing or duplicating', async () => {
    const { db, store, workerStore, site, scan } = await setupDeliverySite();
    try {
      await seedDeliveryAdmin(db);
      await store.recordScanOutcome('worker', {
        scanId: scan.id,
        siteId: site.id,
        status: 'completed',
        requests: 2,
        pages: 1,
        durationMs: 20,
        findings: [],
        coverage: [],
        updates: [
          {
            state: 'outstanding',
            finding: {
              ...occurrenceFinding({
                occurrenceKey: 'occ-u',
                issueKey: 'issue-u',
                evidenceHash: 'hash-u',
                comparison: 'New',
                evidence: {},
              }),
              severity: 'high',
            },
          },
        ],
      });

      const api = happyApi();
      await deliverCompletedScanAlerts({
        siteId: site.id,
        scanId: scan.id,
        trigger: 'scheduled',
        actor: 'worker:u1',
        store,
        workerStore,
        platformAdmins: [DELIVERY_ADMIN_EMAIL],
        now: () => DELIVERY_NOW,
        delivery: makeAlertDeliveryDeps(api),
      });

      api.failures.getIssue = 'forbidden';
      api.failures.findIssueByMarker = 'forbidden';
      const s2 = await store.enqueueScheduledScan('worker:tick', {
        siteId: site.id,
        scheduledFor: new Date('2026-12-09T04:00:00.000Z'),
      });
      await deliverCompletedScanAlerts({
        siteId: site.id,
        scanId: s2.id,
        trigger: 'scheduled',
        actor: 'worker:u2',
        store,
        workerStore,
        platformAdmins: [DELIVERY_ADMIN_EMAIL],
        now: () => DELIVERY_NOW,
        delivery: makeAlertDeliveryDeps(api),
      });

      const alerts = await store.listAlerts(site.id);
      expect(alerts[0]).toMatchObject({ deliveryState: 'unknown', issueState: 'unknown' });
      expect((await store.getSite(site.id))!.alertEpisodes[0]).toMatchObject({ issueState: 'unknown' });
      expect(api.issues).toHaveLength(1);
    } finally {
      await db.close();
    }
  });
});
