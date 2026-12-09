import { NextResponse } from 'next/server';
import { guardBookingApi, jsonError, jsonOk } from '@/lib/booking-api/auth';
import { parseSlotsQuery } from '@/lib/booking-api/validation';
import { getClosedDaysInRange, getSlotsInRange } from '@/lib/availability';
import { query } from '@/lib/db';
import { toBelarusDate } from '@/lib/dikidi/time';

export const dynamic = 'force-dynamic';

/**
 * GET /api/booking/slots?serviceName=…&from=YYYY-MM-DD&to=YYYY-MM-DD
 * GET /api/booking/slots?durationMin=60&from=…&to=…
 *
 * Источник истины — те же функции, что у /book: расписание мастера, буфер между
 * процедурами и «не раньше чем через N часов». Длительность берётся из услуги сайта,
 * а не от клиента: зеркало каталога у интегратора может отстать, длительность — нет.
 *
 * Без `serviceName` (услуга ещё не выбрана) длительность приходит числом:
 * интегратор шлёт самый длинный вариант, чтобы не предложить слот, который
 * запись потом не примет.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const guard = guardBookingApi(request);
  if (!guard.ok) return guard.response;

  const parsed = parseSlotsQuery(new URL(request.url).searchParams);
  if (!parsed.ok) return jsonError(400, parsed.error);

  let serviceName: string | null = parsed.serviceName;
  let durationMin = parsed.durationMin;

  if (serviceName !== null) {
    const { rows } = await query<{ id: string; name: string; duration_min: number }>(
      `select id, name, duration_min
         from services
        where name = $1 and is_active = true`,
      [serviceName],
    );

    const service = rows[0];
    if (!service) {
      return jsonError(404, 'service_not_found');
    }

    serviceName = service.name;
    durationMin = Number(service.duration_min);
  }

  const [slots, closedDays] = await Promise.all([
    getSlotsInRange(parsed.from, parsed.to, durationMin as number),
    getClosedDaysInRange(parsed.from, parsed.to),
  ]);

  return jsonOk({
    serviceName,
    durationMin,
    // Выходные по расписанию: без этого поля AI-администратор не может сказать
    // «сегодня выходной» и молча предлагает следующий день.
    closedDays,
    slots: slots.flatMap((slot) => {
      const startsAt = toBelarusDate(slot.date, slot.time);
      return startsAt ? [{ date: slot.date, time: slot.time, startsAt: startsAt.toISOString() }] : [];
    }),
  });
}
