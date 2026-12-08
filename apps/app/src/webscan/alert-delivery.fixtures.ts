import { fixture, registeredSite } from './store.fixtures.js';
import * as authSchema from '../auth/schema.js';
import { PgWebScanWorkerStore } from './worker-store-persistence.js';
import type { WebScanAlertDeliveryDeps } from './alert-delivery.js';
import { ADMIN, FakeGitHubApi, HOSTILE_TOKEN } from './github-target.fixtures.js';
import { createGitHubTargetVerifier } from './github-target-verify.js';

export const DELIVERY_NOW = new Date('2026-12-08T12:00:00.000Z');
export const DELIVERY_ADMIN_EMAIL = 'admin@example.com';

export async function setupDeliverySite(options: {
  hostname?: string;
  bindRepo?: boolean;
  manual?: boolean;
} = {}) {
  const { db, store } = await fixture();
  const workerStore = new PgWebScanWorkerStore(db.db);
  const site = await registeredSite(store, options.hostname ?? 'app.secret-host.example');
  await db.client.query(`UPDATE web_scan_sites SET owner_user_id = $1 WHERE id = $2`, [ADMIN, site.id]);
  if (options.bindRepo !== false) {
    await store.updateSite(ADMIN, site.id, {
      schedule: { frequency: 'daily', hour: 4, minute: 0, enabled: true },
      repository: {
        owner: 'acme',
        name: 'demo',
        repositoryId: 7,
        installationId: 101,
        githubAccountId: 401,
      },
      authorizedBy: ADMIN,
    });
  } else {
    await store.updateSite(ADMIN, site.id, {
      schedule: { frequency: 'daily', hour: 4, minute: 0, enabled: true },
      authorizedBy: ADMIN,
    });
  }
  await store.updateSettings(ADMIN, {
    alertsEnabled: true,
    alertMinSeverity: 'high',
    alertMinValidation: 'Likely',
  });
  await db.client.query(
    `UPDATE web_scan_settings SET approved_installations = $1::jsonb`,
    [JSON.stringify([{ adminUserId: ADMIN, installationId: 101, githubAccountId: 401 }])],
  );

  const scan = options.manual
    ? (await store.enqueueManualScan(ADMIN, { siteId: site.id, idempotencyKey: 'man-1' })).scan
    : await store.enqueueScheduledScan('worker:tick', {
        siteId: site.id,
        scheduledFor: new Date('2026-12-08T01:00:00.000Z'),
        now: new Date('2026-12-08T02:00:00.000Z'),
      });

  return { db, store, workerStore, site: (await store.getSite(site.id))!, scan };
}

export async function seedDeliveryAdmin(
  db: Awaited<ReturnType<typeof fixture>>['db'],
  emailVerified = true,
) {
  await db.db
    .insert(authSchema.user)
    .values({ id: ADMIN, name: 'Admin', email: DELIVERY_ADMIN_EMAIL, emailVerified })
    .onConflictDoUpdate({
      target: authSchema.user.id,
      set: { email: DELIVERY_ADMIN_EMAIL, emailVerified },
    });
}

export function makeAlertDeliveryDeps(api: FakeGitHubApi): WebScanAlertDeliveryDeps {
  return {
    api,
    verifier: createGitHubTargetVerifier({
      api,
      readUserToken: async (userId) => (userId === ADMIN ? HOSTILE_TOKEN : null),
    }),
    dashboardBaseUrl: 'https://mergepilot.example.com',
  };
}
