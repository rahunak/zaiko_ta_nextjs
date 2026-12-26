/**
 * Фоновая синхронизация DIKIDI из cron-тика (регрессия 2026-12-26).
 *
 * Тик не чаще раза в ~4 минуты запускает синхронизацию журнала на ближайшие дни.
 * Сбой DIKIDI не бросает исключение — иначе упал бы весь тик напоминаний.
 *
 * Тест — против локальной БД; без `BOOKING_TEST_DATABASE_URL` пропускается.
 *
 * Запуск:
 *   BOOKING_TEST_DATABASE_URL='postgres://zaiko:zaiko_dev_password@127.0.0.1:5434/zaiko_booking_test' \
 *     bun test lib/dikidi/sync.test.ts
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Client } from 'pg';

const TEST_URL = process.env.BOOKING_TEST_DATABASE_URL ?? '';

/** Только локальная БД: случайно переданный прод-URL должен пропускать, а не писать. */
function isLocalDatabaseUrl(raw: string): boolean {
  try {
    const { hostname } = new URL(raw);
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  } catch {
    return false;
  }
}

const HAS_LOCAL_DB = isLocalDatabaseUrl(TEST_URL);

if (HAS_LOCAL_DB) {
  process.env.DATABASE_URL = TEST_URL;
  // Журнал недоступен: проверяем троттлинг и безопасный `failed` без сети.
  process.env.DIKIDI_TRANSPORT = 'http';
  process.env.DIKIDI_TOKEN = 'sync-test-token';
  process.env.DIKIDI_COOKIES = 'token=sync-test-token';
  process.env.DIKIDI_BASE_URL = 'http://127.0.0.1:1';
}

const sync = HAS_LOCAL_DB ? await import('./sync') : null;

const DIKIDI_TICK_SYNC_INTERVAL_MS = 4 * 60_000;

describe.skipIf(!HAS_LOCAL_DB)('фоновая синхронизация DIKIDI', () => {
  const admin = new Client({ connectionString: TEST_URL });

  async function setLastSync(secondsAgo: number): Promise<void> {
    await admin.query(
      `insert into dikidi_auth (id, token, source, last_sync_at)
       values (1, 'sync-test-token', 'manual', now() - make_interval(secs => $1))
       on conflict (id) do update
          set token = excluded.token,
              source = excluded.source,
              last_sync_at = excluded.last_sync_at`,
      [secondsAgo],
    );
  }

  beforeAll(async () => {
    await admin.connect();

    const { rows: existingTable } = await admin.query<{ table: string | null }>(
      `select to_regclass('public.dikidi_auth')::text as table`,
    );
    if (!existingTable[0]?.table) {
      const schemaPath = new URL('../../db/schema.sql', import.meta.url);
      const { readFileSync } = await import('node:fs');
      const { fileURLToPath } = await import('node:url');
      await admin.query(readFileSync(fileURLToPath(schemaPath), 'utf8'));
    }
  });

  afterAll(async () => {
    await admin.query('delete from dikidi_auth where id = 1');
    await admin.end();
  });

  it('пропускает синхронизацию, если последняя была меньше 4 минут назад (A5)', async () => {
    await setLastSync(0);

    const result = await sync!.syncDikidiOnTick();

    expect(result).toBe('skipped');
    expect(sync!.DIKIDI_TICK_SYNC_INTERVAL_MS).toBe(DIKIDI_TICK_SYNC_INTERVAL_MS);
  });

  it('после окна троттлинга пытается синхронизировать и при сбое DIKIDI возвращает failed (A3, A5)', async () => {
    await setLastSync(600);

    const result = await sync!.syncDikidiOnTick();

    expect(result).toBe('failed');
  });
});
