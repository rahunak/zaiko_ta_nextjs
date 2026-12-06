/**
 * Видимость записей в админском календаре (`loadLocalSchedule`) на настоящей схеме.
 *
 * Регрессия 2026-12-06: AI-чат создал запись в `appointments` (`source='ai'`), но
 * календарь показывал только `admin`/`online`. Тест кладёт в локальную БД AI-запись
 * и проверяет, что запрос расписания её возвращает, а отменённую — нет.
 *
 * Боевую БД тест не трогает: без локального `BOOKING_TEST_DATABASE_URL` он
 * пропускается.
 *
 * Запуск:
 *   createdb -h 127.0.0.1 -p 5434 -U zaiko zaiko_booking_test
 *   BOOKING_TEST_DATABASE_URL='postgres://zaiko:zaiko_dev_password@127.0.0.1:5434/zaiko_booking_test' \
 *     bun test lib/schedule.test.ts
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';

const TEST_URL = process.env.BOOKING_TEST_DATABASE_URL ?? '';
const MARKER = 'Тест видимости AI';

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

// `lib/db` читает DATABASE_URL при импорте, поэтому env ставится до импорта модуля.
if (HAS_LOCAL_DB) {
  process.env.DATABASE_URL = TEST_URL;
}

const schedule = HAS_LOCAL_DB ? await import('./schedule') : null;

const DAY_START = new Date('2030-01-15T00:00:00+03:00');
const DAY_END = new Date('2030-01-16T00:00:00+03:00');

describe.skipIf(!HAS_LOCAL_DB)('расписание админки', () => {
  const admin = new Client({ connectionString: TEST_URL });

  beforeAll(async () => {
    await admin.connect();

    // Схема сначала ставит узкий check `source`, ниже расширяет его до 'ai'. Если в
    // тестовой БД остались AI-записи прошлого прогона, повторное применение падает
    // на 23514 — поэтому чистим их до схемы.
    const { rows: existingTable } = await admin.query<{ table: string | null }>(
      `select to_regclass('public.appointments')::text as table`,
    );
    if (existingTable[0]?.table) {
      await admin.query(`delete from appointments where source = 'ai'`);
    }

    const schemaPath = fileURLToPath(new URL('../db/schema.sql', import.meta.url));
    await admin.query(readFileSync(schemaPath, 'utf8'));

    await admin.query(`delete from appointments where client_name = $1`, [MARKER]);
    await admin.query(
      `insert into appointments
         (client_name, client_phone, service_name, starts_at, duration_min, price, source, cancelled_at)
       values
         ($1, '+375291112233', 'AI-запись', '2030-01-15T10:00:00+03:00', 60, 50, 'ai', null),
         ($1, '+375291112244', 'Онлайн-запись', '2030-01-15T12:00:00+03:00', 30, 20, 'online', null),
         ($1, '+375291112255', 'Отменённая AI-запись', '2030-01-15T14:00:00+03:00', 60, 50, 'ai', now())`,
      [MARKER],
    );
  });

  afterAll(async () => {
    await admin.query(`delete from appointments where client_name = $1`, [MARKER]);
    await admin.end();
  });

  it('возвращает AI-запись наравне с онлайн-записью и скрывает отменённую', async () => {
    const rows = await schedule!.loadLocalSchedule(DAY_START, DAY_END);

    expect(rows.map((row) => row.source)).toEqual(['ai', 'online']);
    expect(rows.map((row) => row.service_name)).toEqual(['AI-запись', 'Онлайн-запись']);
    expect(rows[0]?.client_name).toBe(MARKER);
    expect(rows[0]?.starts_at).toBeInstanceOf(Date);
  });
});
