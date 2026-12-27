import { randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { query, withTransaction } from '@/lib/db';
import { filterByLeadTime, generateSlots, getWorkingWindow } from '@/lib/availability';
import { getAppSettings } from '@/lib/settings';
import { fetchDikidiBusyRange, type DikidiBusyInterval } from '@/lib/dikidi/source';
import { addDays, toBelarusDate } from '@/lib/dikidi/time';

/**
 * Атомарное создание записи: проверка слота и вставка выполняются в одной
 * транзакции под advisory-локом на дату. Без этого два одновременных клиента
 * проходили проверку и оба попадали на одно время (check-then-insert).
 */

export type BookingServiceRow = {
  id: string;
  name: string;
  price: string;
  duration_min: number;
  dikidi_service_id: string | null;
};

export type CreateBookingInput = {
  clientName: string;
  clientPhone: string;
  comment: string;
  serviceIds: number[];
  date: string;
  time: string;
  startsAt: Date;
  /** admin: создано мастером; online: создано через /book; ai: создано AI-чатом. */
  source: 'admin' | 'online' | 'ai';
  /** Ключ идемпотентности из модуля (`ai-<uuid>`); только для source='ai'. */
  externalRef?: string;
};

/** `createBooking` вернул уже существующую запись, а не создал новую. */
export type CreateBookingExisting = {
  ok: true;
  id: number;
  services: BookingServiceRow[];
  totalDuration: number;
  totalPrice: number;
  existing: true;
  clientToken: string;
};

export type CreateBookingResult =
  | {
      ok: true;
      id: number;
      services: BookingServiceRow[];
      totalDuration: number;
      totalPrice: number;
      existing?: false;
      clientToken: string;
    }
  | CreateBookingExisting
  | { ok: false; reason: 'slot_unavailable' | 'invalid_service' };

async function loadServices(client: PoolClient, ids: number[]): Promise<BookingServiceRow[]> {
  const { rows } = await client.query<BookingServiceRow>(
    `select id, name, price, duration_min, dikidi_service_id
       from services
      where id = any($1::bigint[]) and is_active = true`,
    [ids],
  );
  return rows;
}

async function dayAppointments(
  client: PoolClient,
  date: string,
): Promise<Array<{ starts_at: Date; duration_min: number }>> {
  const dayStart = toBelarusDate(date, '00:00');
  const dayEnd = toBelarusDate(addDays(date, 1), '00:00');
  if (!dayStart || !dayEnd) return [];

  const { rows } = await client.query<{ starts_at: Date; duration_min: number }>(
    `select starts_at, duration_min
       from appointments
      where cancelled_at is null
        and starts_at >= $1 and starts_at < $2`,
    [dayStart, dayEnd],
  );
  return rows;
}

/** Запись, уже созданная по этому ключу идемпотентности (повтор запроса из модуля). */
async function loadByExternalRef(
  externalRef: string,
): Promise<{
  id: number;
  service_name: string;
  duration_min: number;
  price: string;
  client_token: string | null;
} | null> {
  const { rows } = await query<{
    id: string;
    service_name: string;
    duration_min: number;
    price: string;
    client_token: string | null;
  }>(
    `select id, service_name, duration_min, price::text, cancelled_at, client_token
       from appointments
      where external_ref = $1`,
    [externalRef],
  );

  const row = rows[0];
  return row
    ? {
        id: Number(row.id),
        service_name: row.service_name,
        duration_min: row.duration_min,
        price: row.price,
        client_token: row.client_token,
      }
    : null;
}

/** Нарушение уникальности именно по `external_ref`, а не любое 23505. */
function isExternalRefConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505' &&
    (error as { constraint?: unknown }).constraint === 'appointments_external_ref_idx'
  );
}

export async function createBooking(input: CreateBookingInput): Promise<CreateBookingResult> {
  // Повтор после таймаута: запись уже есть — возвращаем её, не проверяя слот заново.
  if (input.externalRef) {
    const existing = await loadByExternalRef(input.externalRef);
    if (existing) {
      return {
        ok: true,
        id: existing.id,
        services: [],
        totalDuration: existing.duration_min,
        totalPrice: Number(existing.price),
        existing: true,
        clientToken: existing.client_token ?? '',
      };
    }
  }

  const window = await getWorkingWindow(input.date);
  const settings = await getAppSettings();

  // Журнал DIKIDI читаем без кэша: локальная `appointments` догоняет его только
  // при синхронизации, а запись поверх занятого в DIKIDI слота недопустима.
  // При недоступном журнале работаем по локальной БД (fail-open).
  let dikidiBusy: DikidiBusyInterval[] = [];
  if (window) {
    try {
      dikidiBusy = await fetchDikidiBusyRange(input.date, input.date, { fresh: true });
    } catch {
      dikidiBusy = [];
    }
  }

  try {
    return await withTransaction(async (client) => {
    // Лок на календарный день: параллельные записи на одну дату выполняются по очереди,
    // поэтому вторая транзакция видит уже вставленную первую.
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [
      `zaiko-booking:${input.date}`,
    ]);

    const services = await loadServices(client, input.serviceIds);
    if (services.length === 0 || services.length !== input.serviceIds.length) {
      return { ok: false as const, reason: 'invalid_service' as const };
    }

    const totalDuration = services.reduce((sum, s) => sum + s.duration_min, 0);
    const totalPrice = services.reduce((sum, s) => sum + Number(s.price), 0);

    if (!window) {
      return { ok: false as const, reason: 'slot_unavailable' as const };
    }

    const busy = [...(await dayAppointments(client, input.date)), ...dikidiBusy];
    // Тот же расчёт, что отдаёт /api/availability: буфер между процедурами
    // и «не раньше чем через N часов».
    const slots = filterByLeadTime(
      generateSlots(window, totalDuration, busy, settings.buffer_min),
      input.date,
      settings.min_lead_hours * 60,
    );
    if (!slots.includes(input.time)) {
      return { ok: false as const, reason: 'slot_unavailable' as const };
    }

    const serviceName = services.map((s) => s.name).join(' + ');

    // Неугадываемый токен для deep-link бота: по нему клиент включает напоминание.
    const clientToken = randomBytes(9).toString('hex');

    // Запись из AI-чата — заявка: имя и телефон не подтверждены, мастер решает сам.
    const aiConfirmation = input.source === 'ai' ? 'pending' : null;

    const { rows: inserted } = await client.query<{ id: string }>(
      `insert into appointments
         (client_name, client_phone, service_id, service_name, starts_at,
          duration_min, price, comment, source, sync_status, client_token, external_ref,
          ai_confirmation)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'local', $10, $11, $12)
       returning id`,
      [
        input.clientName,
        input.clientPhone,
        Number(services[0].id),
        serviceName,
        input.startsAt,
        totalDuration,
        totalPrice,
        input.comment,
        input.source,
        clientToken,
        input.externalRef ?? null,
        aiConfirmation,
      ],
    );

    const id = Number(inserted[0].id);

    for (const service of services) {
      await client.query(
        `insert into appointment_services (appointment_id, service_id, service_name, price, duration_min)
         values ($1, $2, $3, $4, $5)`,
        [id, Number(service.id), service.name, Number(service.price), service.duration_min],
      );
    }

    return { ok: true as const, id, services, totalDuration, totalPrice, clientToken };
    });
  } catch (error) {
    // Гонка двух одинаковых POST: второй ловит 23505 на external_ref и получает
    // уже созданную запись — клиентка видит один визит, а не два.
    if (input.externalRef && isExternalRefConflict(error)) {
      const existing = await loadByExternalRef(input.externalRef);
      if (existing) {
        return {
          ok: true,
          id: existing.id,
          services: [],
          totalDuration: existing.duration_min,
          totalPrice: Number(existing.price),
          existing: true,
          clientToken: existing.client_token ?? '',
        };
      }
    }

    throw error;
  }
}
