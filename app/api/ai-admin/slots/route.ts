import { NextResponse } from 'next/server';
import { guardAiAdmin, jsonError, jsonOk } from '@/lib/ai-admin/auth';
import { parseSlotsQuery } from '@/lib/ai-admin/validation';
import { getSlotsInRange } from '@/lib/availability';
import { query } from '@/lib/db';
import { toBelarusDate } from '@/lib/dikidi/time';

export const dynamic = 'force-dynamic';

/**
 * GET /api/ai-admin/slots?serviceName=…&from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * Источник истины — те же функции, что у /book: расписание мастера, буфер между
 * процедурами и «не раньше чем через N часов». Длительность берётся из услуги сайта,
 * а не из модуля: зеркало каталога в модуле может отстать, длительность — нет.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const guard = guardAiAdmin(request);
  if (!guard.ok) return guard.response;

  const parsed = parseSlotsQuery(new URL(request.url).searchParams);
  if (!parsed.ok) return jsonError(400, parsed.error);

  const { rows } = await query<{ id: string; name: string; duration_min: number }>(
    `select id, name, duration_min
       from services
      where name = $1 and is_active = true`,
    [parsed.serviceName],
  );

  const service = rows[0];
  if (!service) {
    return jsonError(404, 'service_not_found');
  }

  const slots = await getSlotsInRange(parsed.from, parsed.to, Number(service.duration_min));

  return jsonOk({
    serviceName: service.name,
    durationMin: Number(service.duration_min),
    slots: slots.flatMap((slot) => {
      const startsAt = toBelarusDate(slot.date, slot.time);
      return startsAt ? [{ date: slot.date, time: slot.time, startsAt: startsAt.toISOString() }] : [];
    }),
  });
}
