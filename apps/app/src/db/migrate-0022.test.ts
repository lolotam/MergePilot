import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { runMigrations } from './migrate.js';

const MIGRATIONS = fileURLToPath(new URL('../../migrations', import.meta.url));
const M22 = '0022_web_scan_open_by_default.sql';

describe('migration 0022_web_scan_open_by_default', { timeout: 60000 }, () => {
  it('opens the scanner and alert defaults on existing and new rows and adds alert reservation columns', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mp-0022-'));
    const client = new PGlite();
    try {
      for (const file of await readdir(MIGRATIONS)) {
        if (file.endsWith('.sql') && file < M22) {
          await copyFile(join(MIGRATIONS, file), join(dir, file));
        }
      }
      await runMigrations(client, { migrationsDir: dir });

      const before = await client.query<{ paused: boolean; alerts_enabled: boolean }>(
        `SELECT paused, alerts_enabled FROM web_scan_settings;`,
      );
      expect(before.rows[0]).toEqual({ paused: true, alerts_enabled: false });

      await copyFile(join(MIGRATIONS, M22), join(dir, M22));
      expect(await runMigrations(client, { migrationsDir: dir })).toEqual([M22]);

      const after = await client.query<{ paused: boolean; alerts_enabled: boolean }>(
        `SELECT paused, alerts_enabled FROM web_scan_settings;`,
      );
      expect(after.rows[0]).toEqual({ paused: false, alerts_enabled: true });

      const defaults = await client.query<{ column_name: string; column_default: string | null }>(
        `SELECT column_name, column_default FROM information_schema.columns
         WHERE table_name = 'web_scan_settings' AND column_name IN ('paused', 'alerts_enabled')
         ORDER BY column_name;`,
      );
      expect(defaults.rows).toEqual([
        { column_name: 'alerts_enabled', column_default: 'true' },
        { column_name: 'paused', column_default: 'false' },
      ]);

      const alertCols = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_name = 'web_scan_alerts' AND column_name IN ('action_kind', 'payload')
         ORDER BY column_name;`,
      );
      expect(alertCols.rows.map((r) => r.column_name)).toEqual(['action_kind', 'payload']);
    } finally {
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
