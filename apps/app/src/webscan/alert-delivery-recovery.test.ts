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
import { GitHubTargetApiError } from './github-target.js';
import { aRepository, happyApi } from './github-target.fixtures.js';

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

type SetupCtx = Awaited<ReturnType<typeof setupRecordedSite>>;

function runScheduled(ctx: SetupCtx, scanId: string, actor: string, api: ReturnType<typeof happyApi>) {
  return deliverCompletedScanAlerts({
    siteId: ctx.site.id,
    scanId,
    trigger: 'scheduled',
    actor,
    store: ctx.store,
    workerStore: ctx.workerStore,
    platformAdmins: [DELIVERY_ADMIN_EMAIL],
    now: () => DELIVERY_NOW,
    delivery: makeAlertDeliveryDeps(api),
  });
}

function recordFixedOutcome(ctx: SetupCtx, scanId: string) {
  return ctx.store.recordScanOutcome('worker', {
    scanId,
    siteId: ctx.site.id,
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
}

describe('durable alert recovery across timeouts, restarts, and deletions (Task 10C / #197)', () => {
  it('reconciles timeout-after-remote-success by marker without creating a duplicate issue', async () => {
    const ctx = await setupRecordedSite();
    const { db, store, site, scan } = ctx;
    try {
      const api = happyApi();
      const timeoutSpy = vi.spyOn(api, 'createIssue').mockImplementationOnce(async (_inst, _o, _n, input) => {
        api.issues.push({ number: 77, state: 'open', body: input.body });
        throw new GitHubTargetApiError('timeout');
      });

      const first = await runScheduled(ctx, scan.id, 'worker:crash1', api);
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
      const second = await runScheduled(ctx, s2.id, 'worker:recover1', api);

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
    const ctx = await setupRecordedSite();
    const { db, store, site, scan } = ctx;
    try {
      const api = happyApi();
      await runScheduled(ctx, scan.id, 'worker:init', api);
      const firstMarker = (await store.listAlerts(site.id))[0]!.deliveryMarker;
      expect(api.issues).toHaveLength(1);

      api.issues.length = 0;
      const s2 = await store.enqueueScheduledScan('worker:tick', {
        siteId: site.id,
        scheduledFor: new Date('2026-12-09T04:00:00.000Z'),
      });
      await runScheduled(ctx, s2.id, 'worker:replace', api);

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
      await recordFixedOutcome(ctx, s3.id);
      const commentTimeoutSpy = vi
        .spyOn(api, 'createIssueComment')
        .mockImplementationOnce(async (_inst, _o, _n, num, body) => {
          const list = api.comments.get(num) ?? [];
          list.push({ id: 99, body });
          api.comments.set(num, list);
          throw new GitHubTargetApiError('timeout');
        });

      await runScheduled(ctx, s3.id, 'worker:fix1', api);
      commentTimeoutSpy.mockRestore();

      const s4 = await store.enqueueScheduledScan('worker:tick', {
        siteId: site.id,
        scheduledFor: new Date('2026-12-11T04:00:00.000Z'),
      });
      await runScheduled(ctx, s4.id, 'worker:fix-recover', api);

      expect(api.comments.get(2)).toHaveLength(1);
      const commentRow = (await store.listAlerts(site.id)).find((a) => a.actionKind === 'fixed-comment');
      expect(commentRow).toMatchObject({ deliveryState: 'sent', issueNumber: 2 });
    } finally {
      await db.close();
    }
  });

  it('isolates alert rows and episode issue pointers when a site rebinds to another repository', async () => {
    const ctx = await setupRecordedSite();
    const { db, store, site, scan } = ctx;
    try {
      const apiA = happyApi();
      const first = await runScheduled(ctx, scan.id, 'worker:repo-a', apiA);
      expect(first).toEqual({ outcome: 'completed', delivered: 1, unknown: 0 });
      expect(apiA.issues).toHaveLength(1);
      const repoAEpisodes = (await store.getSite(site.id))!.alertEpisodes;
      const episode = repoAEpisodes[0]!;

      await store.upsertAlert({
        siteId: site.id,
        issueKey: 'issue-legacy',
        episodeKey: 'ep-legacy',
        repositoryId: 7,
        installationId: 101,
        githubAccountId: 401,
        issueNumber: 1,
        actionKind: 'fixed-comment',
        payload: { body: 'stale fixed comment from repo A' },
        deliveryMarker: `${deliveryMarker(episode, 'fixed-comment')}-stale`,
        deliveryState: 'pending',
        issueState: 'open',
        occurrenceKeys: [],
      });

      const repoB = aRepository({ id: 9002, owner: 'acme', name: 'demo-b' });
      await store.updateSite(site.ownerUserId, site.id, {
        repository: {
          owner: repoB.owner,
          name: repoB.name,
          repositoryId: repoB.id,
          installationId: 101,
          githubAccountId: repoB.ownerAccountId,
        },
      });
      expect((await store.getSite(site.id))!.alertEpisodes[0]).toMatchObject({
        episodeKey: episode.episodeKey,
        issueState: 'none',
        issueRequested: false,
      });

      // Also verify runtime isolation when legacy/stale alertEpisodes still carry repo A issueState.
      await store.setSiteAlertEpisodes('legacy-test', site.id, repoAEpisodes);

      const apiB = happyApi();
      apiB.repository = repoB;
      apiB.visible = [repoB];
      apiB.issues = [{ number: 1, state: 'open', body: 'Unrelated repo B issue' }];
      apiB.nextIssueNumber = 2;

      const s2 = await store.enqueueScheduledScan('worker:tick', {
        siteId: site.id,
        scheduledFor: new Date('2026-12-09T04:00:00.000Z'),
      });
      const second = await runScheduled(ctx, s2.id, 'worker:repo-b', apiB);

      expect(second).toEqual({ outcome: 'completed', delivered: 1, unknown: 0 });
      expect(apiB.comments.get(1)).toBeUndefined();
      expect(apiB.issues).toHaveLength(2);
      expect(apiB.issues[1]!.number).toBe(2);
      const alertRows = await store.listAlerts(site.id);
      const migratedRow = alertRows.find((row) => row.episodeKey === episode.episodeKey);
      expect(migratedRow).toMatchObject({
        repositoryId: 9002,
        deliveryState: 'sent',
        issueState: 'open',
        issueNumber: 2,
      });
    } finally {
      await db.close();
    }
  });

  it('keeps delivery unknown instead of duplicating issues or comments when marker search hits page_limit', async () => {
    const ctx = await setupRecordedSite();
    const { db, store, site, scan } = ctx;
    try {
      const api = happyApi();
      const issueTimeoutSpy = vi.spyOn(api, 'createIssue').mockImplementationOnce(async () => {
        throw new GitHubTargetApiError('timeout');
      });
      await runScheduled(ctx, scan.id, 'worker:t1', api);
      issueTimeoutSpy.mockRestore();

      api.failures.findIssueByMarker = 'page_limit';
      const s2 = await store.enqueueScheduledScan('worker:tick', {
        siteId: site.id,
        scheduledFor: new Date('2026-12-09T04:00:00.000Z'),
      });
      const retryIssue = await runScheduled(ctx, s2.id, 'worker:p1', api);

      expect(retryIssue).toEqual({ outcome: 'completed', delivered: 0, unknown: 0 });
      expect(api.issues).toHaveLength(0);
      expect((await store.listAlerts(site.id))[0]).toMatchObject({
        deliveryState: 'unknown',
        issueState: 'unknown',
      });
      expect((await store.getSite(site.id))!.alertEpisodes[0]).toMatchObject({ issueState: 'unknown' });

      delete api.failures.findIssueByMarker;
      const s3 = await store.enqueueScheduledScan('worker:tick', {
        siteId: site.id,
        scheduledFor: new Date('2026-12-10T04:00:00.000Z'),
      });
      await runScheduled(ctx, s3.id, 'worker:create', api);
      expect(api.issues).toHaveLength(1);

      const s4 = await store.enqueueScheduledScan('worker:tick', {
        siteId: site.id,
        scheduledFor: new Date('2026-12-11T04:00:00.000Z'),
      });
      await recordFixedOutcome(ctx, s4.id);

      api.failures.findIssueCommentByMarker = 'page_limit';
      await runScheduled(ctx, s4.id, 'worker:comment-limit', api);

      expect(api.comments.get(1)).toBeUndefined();
      const commentRow = (await store.listAlerts(site.id)).find((a) => a.actionKind === 'fixed-comment');
      expect(commentRow).toMatchObject({ deliveryState: 'unknown', issueState: 'unknown' });
    } finally {
      await db.close();
    }
  });

  it('shares the 1-issue-per-scan creation budget between retry creation and new evaluation while allowing marker reconciliation', async () => {
    const ctx = await setupDeliverySite({ hostname: 'budget.example' });
    const { db, store, site, scan } = ctx;
    try {
      await seedDeliveryAdmin(db);
      const twoFindings = [
        { k: 'occ-r1', ik: 'issue-r1', sev: 'critical' as const },
        { k: 'occ-r2', ik: 'issue-r2', sev: 'high' as const },
      ].map(({ k, ik, sev }) => ({
        state: 'outstanding' as const,
        finding: {
          ...occurrenceFinding({ occurrenceKey: k, issueKey: ik, evidenceHash: k, comparison: 'New', evidence: {} }),
          severity: sev,
        },
      }));
      await store.recordScanOutcome('worker', {
        scanId: scan.id, siteId: site.id, status: 'completed', requests: 5, pages: 1, durationMs: 30,
        findings: [], coverage: [], updates: twoFindings,
      });

      const api = happyApi();
      const failBeforeCreate = vi.spyOn(api, 'createIssue').mockImplementationOnce(async () => {
        throw new GitHubTargetApiError('timeout');
      });
      await runScheduled(ctx, scan.id, 'worker:fail1', api);
      failBeforeCreate.mockRestore();
      expect(api.issues).toHaveLength(0);

      const s2 = await store.enqueueScheduledScan('worker:tick', { siteId: site.id, scheduledFor: new Date('2026-12-09T04:00:00.000Z') });
      await runScheduled(ctx, s2.id, 'worker:retry-cap', api);
      expect(api.issues).toHaveLength(1);
      expect((await store.getSite(site.id))!.alertEpisodes.find((e) => e.issueKey === 'issue-r2')).toMatchObject({ issueRequested: false });

      const s3 = await store.enqueueScheduledScan('worker:tick', { siteId: site.id, scheduledFor: new Date('2026-12-10T04:00:00.000Z') });
      const failAfterWrite = vi.spyOn(api, 'createIssue').mockImplementationOnce(async (_inst, _o, _n, input) => {
        api.issues.push({ number: 88, state: 'open', body: input.body });
        throw new GitHubTargetApiError('timeout');
      });
      await runScheduled(ctx, s3.id, 'worker:timeout-after-write', api);
      failAfterWrite.mockRestore();
      expect(api.issues).toHaveLength(2);

      const s4 = await store.enqueueScheduledScan('worker:tick', { siteId: site.id, scheduledFor: new Date('2026-12-11T04:00:00.000Z') });
      await store.recordScanOutcome('worker', {
        scanId: s4.id, siteId: site.id, status: 'completed', requests: 2, pages: 1, durationMs: 10, findings: [], coverage: [],
        updates: [{
          state: 'outstanding',
          finding: { ...occurrenceFinding({ occurrenceKey: 'occ-r3', issueKey: 'issue-r3', evidenceHash: 'occ-r3', comparison: 'New', evidence: {} }), severity: 'high' },
        }],
      });
      await runScheduled(ctx, s4.id, 'worker:reconcile-then-open', api);
      expect(api.issues).toHaveLength(3);
    } finally {
      await db.close();
    }
  });

  it('does not create a pending issue after its findings are fixed and frees the scan budget for active findings', async () => {
    const ctx = await setupDeliverySite({ hostname: 'recheck.example' });
    const { db, store, site, scan } = ctx;
    try {
      await seedDeliveryAdmin(db);
      const makeUpdate = (k: string, ik: string, severity: 'critical' | 'high', state: 'outstanding' | 'fixed', comparison: 'New' | 'Unchanged' | 'Fixed') => ({
        state,
        finding: { ...occurrenceFinding({ occurrenceKey: k, issueKey: ik, evidenceHash: k, comparison, evidence: {} }), severity },
      });
      await store.recordScanOutcome('worker', {
        scanId: scan.id, siteId: site.id, status: 'completed', requests: 5, pages: 1, durationMs: 30, findings: [], coverage: [],
        updates: [makeUpdate('occ-1', 'issue-1', 'critical', 'outstanding', 'New'), makeUpdate('occ-2', 'issue-2', 'high', 'outstanding', 'New')],
      });

      const api = happyApi();
      const failOnce = vi.spyOn(api, 'createIssue').mockImplementationOnce(async () => {
        throw new GitHubTargetApiError('timeout');
      });
      await runScheduled(ctx, scan.id, 'worker:fail1', api);
      failOnce.mockRestore();
      expect(api.issues).toHaveLength(0);

      const s2 = await store.enqueueScheduledScan('worker:tick', { siteId: site.id, scheduledFor: new Date('2026-12-09T04:00:00.000Z') });
      await store.recordScanOutcome('worker', {
        scanId: s2.id, siteId: site.id, status: 'completed', requests: 5, pages: 1, durationMs: 25, findings: [], coverage: [],
        updates: [makeUpdate('occ-1', 'issue-1', 'critical', 'fixed', 'Fixed'), makeUpdate('occ-2', 'issue-2', 'high', 'outstanding', 'Unchanged')],
      });
      await runScheduled(ctx, s2.id, 'worker:recheck', api);

      expect(api.issues).toHaveLength(1);
      expect(api.issues[0]!.body).toContain('- Critical: 0');
      expect(api.issues[0]!.body).toContain('- High: 1');
      const ep1 = (await store.getSite(site.id))!.alertEpisodes.find((e) => e.issueKey === 'issue-1');
      expect(ep1).toMatchObject({ resolved: true, issueRequested: false, issueState: 'none' });
      expect(ep1?.outcome).toBeUndefined();
      const row1 = (await store.listAlerts(site.id)).find((a) => a.issueKey === 'issue-1');
      expect(row1).toMatchObject({ deliveryState: 'closed', issueNumber: null });
    } finally {
      await db.close();
    }
  });
});
