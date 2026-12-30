/**
 * Шлюз записи zaiko.by (`/api/booking/*`) против настоящей схемы (`db/schema.sql`).
 *
 * Регрессия 2026-12-06: `POST /api/booking` отвечал `500 booking_failed` уже ПОСЛЕ
 * коммита записи. Причина была в чтении записи обратно: `loadAppointment()` выбирал
 * колонку `ends_at`, которой в `appointments` нет. Запись в календаре появлялась,
 * а интегратор получал ошибку и эскалировал диалог мастеру. Тест на реальной схеме
 * ловит такой SQL: при несуществующей колонке ответ станет `500`, а не `201`.
 *
 * Здесь же — базовое поведение записи: идемпотентность по `externalRef`, занятый
 * слот, слоты с учётом буфера, мягкая идемпотентная отмена, доступ по токену.
 *
 * Боевую БД тест не трогает: без локального `BOOKING_TEST_DATABASE_URL` он
 * пропускается.
 *
 * Запуск:
 *   createdb -h 127.0.0.1 -p 5434 -U zaiko zaiko_booking_test
 *   BOOKING_TEST_DATABASE_URL='postgres://zaiko:zaiko_dev_password@127.0.0.1:5434/zaiko_booking_test' \
 *     bun test app/api/booking/gateway.test.ts
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';

import { addDays, todayBelarus } from '@/lib/dikidi/time';

const TEST_URL = process.env.BOOKING_TEST_DATABASE_URL ?? '';
const TOKEN = 'regression-booking-token';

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

/** Записи журнала DIKIDI, которые отдаёт локальная заглушка (без сети и прода). */
type FakeDikidiRecord = {
  id: string;
  date: string;
  begin: string;
  end: string;
  services: string[];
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
        services_title: record.services,
        services: record.services.map((title) => ({ title, cost: '50' })),
        duration: '45',
      },
    };
  }

  return { master: { records } };
}

let fakeDikidi: ReturnType<typeof Bun.serve> | null = null;

// `lib/db` читает DATABASE_URL при импорте, поэтому env ставится до импорта роутов.
// DIKIDI подменяется локальной заглушкой: тест не должен ходить в боевой кабинет.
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

  process.env.DATABASE_URL = TEST_URL;
  process.env.BOOKING_API_TOKEN = TOKEN;
  process.env.DIKIDI_TRANSPORT = 'http';
  process.env.DIKIDI_TOKEN = 'gateway-test-token';
  process.env.DIKIDI_COOKIES = 'token=gateway-test-token';
  process.env.DIKIDI_BASE_URL = fakeDikidi.url.origin;
}

const createRoute = HAS_LOCAL_DB ? await import('./route') : null;
const slotsRoute = HAS_LOCAL_DB ? await import('./slots/route') : null;
const cancelRoute = HAS_LOCAL_DB ? await import('./cancel/route') : null;

const FIXED_REF = 'ai-11111111-1111-4111-8111-111111111111';
const CANCEL_REF = 'ai-22222222-2222-4222-8222-222222222222';

type BookingPayload = {
  externalRef: string;
  serviceName: string;
  clientName: string;
  clientPhone: string;
  date: string;
  time: string;
  comment: string;
};

type BookingResponse = {
  ok: boolean;
  appointmentId: string;
  startsAt: string;
  endsAt: string;
  serviceName: string;
  durationMin: number;
};

type SlotsResponse = {
  serviceName: string | null;
  durationMin: number;
  slots: Array<{ date: string; time: string; startsAt: string }>;
};

function request(url: string, init: RequestInit = {}, authorized = true): Request {
  return new Request(url, {
    ...init,
    headers: {
      ...(authorized ? { authorization: `Bearer ${TOKEN}` } : {}),
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
}

describe.skipIf(!HAS_LOCAL_DB)('шлюз записи zaiko.by', () => {
  const admin = new Client({ connectionString: TEST_URL });
  const dateKey = addDays(todayBelarus(), 7);
  const serviceName = 'Тест шлюза: ламинирование ресниц';
  const serviceDuration = 45;
  let serviceId = 0;

  async function postBooking(payload: BookingPayload) {
    const response = await createRoute!.POST(
      request('http://localhost/api/booking', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    );
    return { status: response.status, body: (await response.json()) as BookingResponse };
  }

  function payload(overrides: Partial<BookingPayload> = {}): BookingPayload {
    return {
      externalRef: FIXED_REF,
      serviceName,
      clientName: 'Тест Регрессия',
      clientPhone: '+375291112233',
      date: dateKey,
      time: '10:00',
      comment: 'Регрессионный тест',
      ...overrides,
    };
  }

  async function countByRef(externalRef: string): Promise<number> {
    const { rows } = await admin.query<{ count: number }>(
      'select count(*)::int as count from appointments where external_ref = $1',
      [externalRef],
    );
    return rows[0]?.count ?? 0;
  }

  beforeAll(async () => {
    await admin.connect();

    // Схема ставит узкий check `source`, а ниже расширяет его до 'ai'. Если в тестовой
    // БД уже есть AI-записи прошлого прогона, повторное применение падает на 23514.
    const { rows: existingTable } = await admin.query<{ table: string | null }>(
      `select to_regclass('public.appointments')::text as table`,
    );
    if (existingTable[0]?.table) {
      await admin.query(`delete from appointments where source = 'ai'`);
    }

    const schemaPath = fileURLToPath(new URL('../../../db/schema.sql', import.meta.url));
    await admin.query(readFileSync(schemaPath, 'utf8'));

    // Убираем хвосты прошлых прогонов: без этого FK на услугу не даст удалить её.
    await admin.query(
      `delete from appointments
        where service_id in (select id from services where name = $1)`,
      [serviceName],
    );

    const { rows } = await admin.query<{ id: string }>(
      `insert into services (name, price, duration_min, is_active)
            values ($1, 50, $2, true)
       on conflict (name) do update
            set duration_min = excluded.duration_min,
                is_active = true
       returning id`,
      [serviceName, serviceDuration],
    );
    serviceId = Number(rows[0]?.id);

    // Явное окно на дату: тест не зависит от дня недели и дефолтного графика.
    await admin.query(
      `insert into master_schedule_overrides (date, is_working, work_start, work_end)
            values ($1, true, '09:00', '20:00')
       on conflict (date) do update
            set is_working = true,
                work_start = '09:00',
                work_end = '20:00'`,
      [dateKey],
    );

    // Запись есть только в журнале DIKIDI: в локальной appointments её нет.
    fakeDikidiRecords = [
      {
        id: 'gateway-dikidi-1',
        date: dateKey,
        begin: `${dateKey} 15:00:00`,
        end: `${dateKey} 15:45:00`,
        services: ['Ламинирование ресниц'],
      },
    ];
  });

  afterAll(async () => {
    await admin.query(
      `delete from appointments
        where external_ref in ($1, $2)
           or service_id in (select id from services where name = $3)`,
      [FIXED_REF, CANCEL_REF, serviceName],
    );
    await admin.query('delete from services where name = $1', [serviceName]);
    await admin.query('delete from master_schedule_overrides where date = $1', [dateKey]);
    await admin.end();
    fakeDikidi?.stop(true);
  });

  describe('POST /api/booking', () => {
    it('отдаёт 201 с endsAt из starts_at + duration_min, а запись остаётся в БД', async () => {
      const { status, body } = await postBooking(payload());

      // На старом коде здесь был 500 booking_failed, хотя строка уже создана.
      expect(status).toBe(201);
      expect(body.ok).toBe(true);
      expect(Number(body.appointmentId)).toBeGreaterThan(0);

      const { rows } = await admin.query<{
        client_name: string;
        service_name: string;
        starts_at: Date;
        duration_min: number;
        source: string;
        external_ref: string;
      }>(
        `select client_name, service_name, starts_at, duration_min, source, external_ref
           from appointments
          where id = $1`,
        [Number(body.appointmentId)],
      );

      // Сохранение: запись закоммичена и принадлежит агенту.
      expect(rows[0]?.client_name).toBe('Тест Регрессия');
      expect(rows[0]?.service_name).toBe(serviceName);
      expect(rows[0]?.source).toBe('ai');
      expect(rows[0]?.external_ref).toBe(FIXED_REF);
      expect(rows[0]?.duration_min).toBe(serviceDuration);

      // Чтение: конец визита — начало + длительность услуги (колонки ends_at в схеме нет).
      const delta = new Date(body.endsAt).getTime() - new Date(body.startsAt).getTime();
      expect(delta).toBe(serviceDuration * 60_000);
      expect(body.serviceName).toBe(serviceName);
      expect(body.durationMin).toBe(serviceDuration);
    });

    it('повтор с тем же externalRef возвращает 200 и не создаёт вторую запись', async () => {
      const { status, body } = await postBooking(payload());

      expect(status).toBe(200);
      expect(body.ok).toBe(true);
      expect(await countByRef(FIXED_REF)).toBe(1);
    });

    it('занятый слот отдаёт 409 и не создаёт запись', async () => {
      const takenRef = 'ai-33333333-3333-4333-8333-333333333333';

      const { status, body } = await postBooking(
        payload({ externalRef: takenRef, clientName: 'Вторая клиентка' }),
      );

      expect(status).toBe(409);
      expect((body as unknown as { error: string }).error).toBe('slot_unavailable');
      expect(await countByRef(takenRef)).toBe(0);
    });

    it('время, занятое только в DIKIDI, отдаёт 409 и не создаёт запись', async () => {
      const dikidiRef = 'ai-88888888-8888-4888-8888-888888888888';

      const { status, body } = await postBooking(
        payload({ externalRef: dikidiRef, time: '15:00', clientName: 'Поверх DIKIDI' }),
      );

      expect(status).toBe(409);
      expect((body as unknown as { error: string }).error).toBe('slot_unavailable');
      expect(await countByRef(dikidiRef)).toBe(0);
    });

    it('неизвестная услуга — 404 и запись не создаётся', async () => {
      const unknownRef = 'ai-66666666-6666-4666-8666-666666666666';

      const { status, body } = await postBooking(
        payload({ externalRef: unknownRef, serviceName: 'Такой услуги нет' }),
      );

      expect(status).toBe(404);
      expect((body as unknown as { error: string }).error).toBe('service_not_found');
      expect(await countByRef(unknownRef)).toBe(0);
    });

    it('запись раньше min_lead_minutes — 409, даже если слот свободен', async () => {
      const tooSoonRef = 'ai-77777777-7777-4777-8777-777777777777';
      const today = todayBelarus();

      await admin.query(
        `insert into master_schedule_overrides (date, is_working, work_start, work_end)
              values ($1, true, '00:00', '23:59')
         on conflict (date) do update
              set is_working = true, work_start = '00:00', work_end = '23:59'`,
        [today],
      );
      await admin.query('update app_settings set min_lead_minutes = 6000 where id = 1');

      try {
        const { status } = await postBooking(
          payload({ externalRef: tooSoonRef, date: today, time: '10:00' }),
        );

        expect(status).toBe(409);
        expect(await countByRef(tooSoonRef)).toBe(0);
      } finally {
        await admin.query('update app_settings set min_lead_minutes = 120 where id = 1');
        await admin.query('delete from master_schedule_overrides where date = $1', [today]);
      }
    });

    it('без токена отдаёт 401 и ничего не создаёт', async () => {
      const unauthorizedRef = 'ai-44444444-4444-4444-8444-444444444444';

      const response = await createRoute!.POST(
        request(
          'http://localhost/api/booking',
          { method: 'POST', body: JSON.stringify(payload({ externalRef: unauthorizedRef })) },
          false,
        ),
      );

      expect(response.status).toBe(401);
      expect(await countByRef(unauthorizedRef)).toBe(0);
    });
  });

  describe('GET /api/booking/slots', () => {
    async function getSlots(query: string, authorized = true) {
      const response = await slotsRoute!.GET(
        request(`http://localhost/api/booking/slots?${query}`, {}, authorized),
      );
      return { status: response.status, body: (await response.json()) as SlotsResponse };
    }

    it('по названию услуги берёт её длительность и учитывает уже занятое время', async () => {
      const { status, body } = await getSlots(
        `serviceName=${encodeURIComponent(serviceName)}&from=${dateKey}&to=${dateKey}`,
      );

      expect(status).toBe(200);
      expect(body.serviceName).toBe(serviceName);
      expect(body.durationMin).toBe(serviceDuration);

      const times = body.slots.map((slot) => slot.time);
      // 10:00 занято записью из предыдущего теста, плюс буфер 10 минут.
      expect(times).not.toContain('10:00');
      expect(times).not.toContain('10:45');
      expect(times).toContain('11:00');
      expect(times).toContain('09:00');
    });

    it('не отдаёт время, занятое только в DIKIDI', async () => {
      const { status, body } = await getSlots(
        `serviceName=${encodeURIComponent(serviceName)}&from=${dateKey}&to=${dateKey}`,
      );

      expect(status).toBe(200);
      const times = body.slots.map((slot) => slot.time);
      // Запись 15:00–15:45 есть только в журнале DIKIDI, в appointments её нет.
      expect(times).not.toContain('15:00');
      expect(times).toContain('14:15');
      expect(times).toContain('16:00');
    });

    it('без названия услуги принимает durationMin', async () => {
      const { status, body } = await getSlots(`durationMin=60&from=${dateKey}&to=${dateKey}`);

      expect(status).toBe(200);
      expect(body.serviceName).toBeNull();
      expect(body.durationMin).toBe(60);
      expect(body.slots.map((slot) => slot.time)).toContain('12:00');
    });

    it('неизвестная услуга — 404', async () => {
      const { status, body } = await getSlots(
        `serviceName=${encodeURIComponent('Такой услуги нет')}&from=${dateKey}&to=${dateKey}`,
      );

      expect(status).toBe(404);
      expect((body as unknown as { error: string }).error).toBe('service_not_found');
    });

    it('обратный диапазон дат — 400', async () => {
      const { status, body } = await getSlots(
        `durationMin=60&from=${dateKey}&to=${addDays(dateKey, -1)}`,
      );

      expect(status).toBe(400);
      expect((body as unknown as { error: string }).error).toBe('invalid_range');
    });

    it('без токена — 401', async () => {
      const { status } = await getSlots(`durationMin=60&from=${dateKey}&to=${dateKey}`, false);
      expect(status).toBe(401);
    });
  });

  describe('POST /api/booking/cancel', () => {
    async function cancel(externalRef: unknown) {
      const response = await cancelRoute!.POST(
        request('http://localhost/api/booking/cancel', {
          method: 'POST',
          body: JSON.stringify({ externalRef }),
        }),
      );
      return { status: response.status, body: await response.json() };
    }

    it('отменяет запись мягко и идемпотентно', async () => {
      const created = await postBooking(
        payload({ externalRef: CANCEL_REF, time: '12:00', clientName: 'Клиентка на отмену' }),
      );
      expect(created.status).toBe(201);

      const first = await cancel(CANCEL_REF);
      expect(first.status).toBe(200);
      expect(first.body).toEqual({ ok: true, alreadyCancelled: false });

      const { rows } = await admin.query<{ cancelled_at: Date | null; source: string }>(
        'select cancelled_at, cancelled_source as source from appointments where external_ref = $1',
        [CANCEL_REF],
      );
      expect(rows[0]?.cancelled_at).not.toBeNull();
      expect(rows[0]?.source).toBe('ai');

      const second = await cancel(CANCEL_REF);
      expect(second.status).toBe(200);
      expect(second.body).toEqual({ ok: true, alreadyCancelled: true });
    });

    it('неизвестный externalRef — 404', async () => {
      const { status } = await cancel('ai-55555555-5555-4555-8555-555555555555');
      expect(status).toBe(404);
    });

    it('невалидный externalRef — 400', async () => {
      const { status } = await cancel('not-an-ai-ref');
      expect(status).toBe(400);
    });
  });

  it('в appointments нет колонки ends_at — иначе регрессия вернётся незамеченной', async () => {
    const { rows } = await admin.query(
      `select 1
         from information_schema.columns
        where table_schema = current_schema()
          and table_name = 'appointments'
          and column_name = 'ends_at'`,
    );

    expect(rows).toHaveLength(0);
  });
});
