import { NextResponse } from 'next/server';
import { guardBookingApi, jsonError, jsonOk } from '@/lib/booking-api/auth';
import { parseBookingPayload } from '@/lib/booking-api/validation';
import { createBooking } from '@/lib/booking';
import { query } from '@/lib/db';
import { notifyMasterAboutBooking } from '@/lib/notifications/booking';
import { botUsername } from '@/lib/telegram';
import { toBelarusDate } from '@/lib/dikidi/time';

export const dynamic = 'force-dynamic';

type AppointmentResponse = {
  id: string;
  starts_at: Date;
  ends_at: Date;
  service_name: string;
  duration_min: number;
  price: string;
  client_token: string | null;
};

async function loadAppointment(id: number): Promise<AppointmentResponse | null> {
  // `ends_at` в таблице нет: конец визита — это starts_at + duration_min.
  const { rows } = await query<AppointmentResponse>(
    `select id, starts_at, starts_at + make_interval(mins => duration_min) as ends_at,
            service_name, duration_min, price, client_token
       from appointments
      where id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

/**
 * POST /api/booking — создание записи внешним интегратором.
 *
 * Создаёт запись тем же `createBooking`, что и /book: транзакция, advisory-lock на
 * дату, буфер и min_lead_minutes. `externalRef` — ключ идемпотентности: повтор после
 * таймаута возвращает 200 с существующей записью, второй строки не появляется.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const guard = guardBookingApi(request);
  if (!guard.ok) return guard.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, 'invalid_json');
  }

  const parsed = parseBookingPayload(body);
  if (!parsed.ok) return jsonError(422, parsed.error);

  const input = parsed.value;

  const { rows } = await query<{ id: string; name: string; duration_min: number }>(
    `select id, name, duration_min
       from services
      where name = $1 and is_active = true`,
    [input.serviceName],
  );
  const service = rows[0];
  if (!service) return jsonError(404, 'service_not_found');

  const startsAt = toBelarusDate(input.date, input.time);
  if (!startsAt) return jsonError(422, 'invalid_slot');

  try {
    const result = await createBooking({
      clientName: input.clientName,
      clientPhone: input.clientPhone,
      comment: input.comment || 'Запись из AI-чата',
      serviceIds: [Number(service.id)],
      date: input.date,
      time: input.time,
      startsAt,
      source: 'ai',
      externalRef: input.externalRef,
    });

    if (!result.ok) {
      return jsonError(result.reason === 'slot_unavailable' ? 409 : 422, result.reason);
    }

    const appointment = await loadAppointment(result.id);
    if (!appointment) return jsonError(500, 'appointment_missing');

    // Заявка из чата требует решения мастера: уведомление с кнопками уходит только
    // при первом создании — повтор с тем же externalRef не должен слать его снова.
    if (!result.existing) {
      await notifyMasterAboutBooking({
        id: Number(appointment.id),
        clientName: input.clientName,
        clientPhone: input.clientPhone,
        serviceName: appointment.service_name,
        startsAt: new Date(appointment.starts_at),
        durationMin: appointment.duration_min,
        price: Number(appointment.price),
        channel: 'ai',
      });
    }

    // Ссылка на бота напоминаний: по `client_token` вебхук бота привяжет чат
    // клиента к записи. Без имени бота поле не отдаём, чтобы не слать битую ссылку.
    const botName = botUsername();
    const telegramUrl =
      botName && appointment.client_token
        ? `https://t.me/${botName}?start=${appointment.client_token}`
        : undefined;

    return jsonOk(
      {
        ok: true,
        appointmentId: String(appointment.id),
        startsAt: new Date(appointment.starts_at).toISOString(),
        endsAt: new Date(appointment.ends_at).toISOString(),
        serviceName: appointment.service_name,
        durationMin: appointment.duration_min,
        ...(telegramUrl ? { telegramUrl } : {}),
      },
      result.existing ? 200 : 201,
    );
  } catch (error) {
    // Текст ошибки БД наружу не отдаём: в нём бывают имена таблиц и параметры.
    // В лог — только код/класс ошибки: значения строк могут содержать телефон.
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code)
        : error instanceof Error
          ? error.name
          : 'unknown';
    console.error(`[booking] create failed: ${code}`);
    return jsonError(500, 'booking_failed');
  }
}
