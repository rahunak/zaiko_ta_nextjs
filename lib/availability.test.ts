/**
 * Слоты сайта учитывают занятость из журнала DIKIDI (регрессия 2026-12-26).
 *
 * Инцидент: запись 11:00–12:20 была в DIKIDI, но не в локальной `appointments`
 * (её зеркалит только синхронизация из админки). API слотов отдавал это время как
 * свободное, и AI-чат предложил его клиентке.
 *
 * Тест — против локальной БД (`zaiko_booking_test`) и локальной заглушки журнала
 * DIKIDI (`DIKIDI_BASE_URL`), боевой кабинет не трогается.
 *
 * Запуск:
 *   createdb -h 127.0.0.1 -p 5434 -U zaiko zaiko_booking_test
 *   BOOKING_TEST_DATABASE_URL='postgres://zaiko:zaiko_dev_password@127.0.0.1:5434/zaiko_booking_test' \
 *     bun test lib/availability.test.ts
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';

import { addDays, toBelarusDate, todayBelarus } from '@/lib/dikidi/time';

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

type FakeDikidiRecord = {
  id: string;
  date: string;
  begin: string;
  end: string;
};

let fakeDikidiRecords: FakeDikidiRecord[] = [];

function fakeJournalPayload(): unknown {
  const records: Record<string, Record<string, Record<string, unknown>>> = {};

  for (const record of fakeDikidiRecords) {
    const byDate = (records['3834316'] ??= {});
    const byRecord = (byDate[record.date] ??= {});
    byRecord[record.id] = {
      id: record.id,
      begin: record.begin,
      end: record.end,
      date: record.date,
      info: {
        client_name: 'Клиент DIKIDI',
        services_title: ['Ламинирование ресниц'],
        services: [{ title: 'Ламинирование ресниц', cost: '50' }],
        duration: '80',
      },
    };
  }

  return { master: { records } };
}

let fakeDikidi: ReturnType<typeof Bun.serve> | null = null;
let fakeDikidiUrl = '';

if (HAS_LOCAL_DB) {
  fakeDikidi = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (request.method === 'POST' && url.pathname.includes('/journal/api')) {
        return Response.json(fakeJournalPayload());
      }
      return new Response('<html></html>', {
        headers: { 'content-type': 'text/html' },
      });
    },
  });
  fakeDikidiUrl = fakeDikidi.url.origin;

  process.env.DATABASE_URL = TEST_URL;
  process.env.DIKIDI_TRANSPORT = 'http';
  process.env.DIKIDI_TOKEN = 'availability-test-token';
  process.env.DIKIDI_COOKIES = 'token=availability-test-token';
  process.env.DIKIDI_BASE_URL = fakeDikidiUrl;
}

const availability = HAS_LOCAL_DB ? await import('./availability') : null;

const dateKey = addDays(todayBelarus(), 9);
const failOpenDateKey = addDays(todayBelarus(), 10);

describe.skipIf(!HAS_LOCAL_DB)('слоты с занятостью DIKIDI', () => {
  const admin = new Client({ connectionString: TEST_URL });

  async function clearDay(key: string): Promise<void> {
    const start = toBelarusDate(key, '00:00');
    const end = toBelarusDate(addDays(key, 1), '00:00');
    if (start && end) {
      await admin.query(
        'delete from appointments where starts_at >= $1 and starts_at < $2',
        [start, end],
      );
    }
  }

  beforeAll(async () => {
    await admin.connect();

    const { rows: existingTable } = await admin.query<{ table: string | null }>(
      `select to_regclass('public.appointments')::text as table`,
    );
    if (existingTable[0]?.table) {
      await admin.query(`delete from appointments where source = 'ai'`);
    }

    const schemaPath = fileURLToPath(new URL('../db/schema.sql', import.meta.url));
    await admin.query(readFileSync(schemaPath, 'utf8'));

    for (const key of [dateKey, failOpenDateKey]) {
      await clearDay(key);
      await admin.query(
        `insert into master_schedule_overrides (date, is_working, work_start, work_end)
              values ($1, true, '10:00', '17:00')
         on conflict (date) do update
              set is_working = true,
                  work_start = '10:00',
                  work_end = '17:00'`,
        [key],
      );
    }

    // Запись 11:00–12:20 есть только в журнале DIKIDI.
    fakeDikidiRecords = [
      {
        id: 'availability-dikidi-1',
        date: dateKey,
        begin: `${dateKey} 11:00:00`,
        end: `${dateKey} 12:20:00`,
      },
    ];
  });

  afterAll(async () => {
    for (const key of [dateKey, failOpenDateKey]) {
      await clearDay(key);
      await admin.query('delete from master_schedule_overrides where date = $1', [key]);
    }
    await admin.end();
    fakeDikidi?.stop(true);
  });

  it('getSlotsInRange не отдаёт время, занятое только в DIKIDI (A1)', async () => {
    const slots = await availability!.getSlotsInRange(dateKey, dateKey, 60);
    const times = slots.map((slot) => slot.time);

    expect(times).not.toContain('11:00');
    expect(times).not.toContain('11:15');
    expect(times).not.toContain('11:30');
    expect(times).toContain('10:00');
    expect(times).toContain('12:30');
  });

  it('getAvailableSlots не отдаёт занятое в DIKIDI (A1)', async () => {
    const times = await availability!.getAvailableSlots(dateKey, 20);

    expect(times).not.toContain('11:00');
    expect(times).not.toContain('12:15');
    expect(times).toContain('12:30');
    expect(times).toContain('13:00');
  });

  it('getAvailableDates учитывает занятость DIKIDI (A1)', async () => {
    const dates = await availability!.getAvailableDates(60, 30);
    const day = dates.find((item) => item.date === dateKey);

    expect(day).toBeDefined();
    expect(day!.slots).not.toContain('11:00');
    expect(day!.slots).toContain('12:30');
  });

  it('при недоступном журнале DIKIDI слоты считаются по локальной БД (A3)', async () => {
    process.env.DIKIDI_BASE_URL = 'http://127.0.0.1:1';

    try {
      const slots = await availability!.getSlotsInRange(
        failOpenDateKey,
        failOpenDateKey,
        60,
      );
      const times = slots.map((slot) => slot.time);

      expect(times).toContain('10:00');
      expect(times).toContain('16:00');
    } finally {
      process.env.DIKIDI_BASE_URL = fakeDikidiUrl;
    }
  });
});
