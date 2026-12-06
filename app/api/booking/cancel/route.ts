import { NextResponse } from 'next/server';
import { guardBookingApi, jsonError, jsonOk } from '@/lib/booking-api/auth';
import { isExternalRef } from '@/lib/booking-api/validation';
import { query } from '@/lib/db';

export const dynamic = 'force-dynamic';

/**
 * POST /api/booking/cancel — мягкая отмена записи, созданной внешним интегратором.
 *
 * Идемпотентно: повторный вызов для уже отменённой записи отвечает 200. Строка
 * остаётся в `appointments` с `cancelled_at` — история и аналитика не теряются.
 * DIKIDI не трогаем: внешние записи синхронизируются только при включённом
 * `app_settings.book_sync_dikidi`, и тогда отмену делает мастер в кабинете.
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

  const externalRef =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>).externalRef
      : undefined;

  if (!isExternalRef(externalRef)) {
    return jsonError(400, 'invalid_external_ref');
  }

  try {
    const { rowCount } = await query(
      `update appointments
          set cancelled_at = now(),
              cancelled_source = 'ai',
              updated_at = now()
        where external_ref = $1
          and cancelled_at is null`,
      [externalRef],
    );

    if ((rowCount ?? 0) > 0) {
      return jsonOk({ ok: true, alreadyCancelled: false });
    }

    const { rows } = await query<{ id: string }>(
      'select id from appointments where external_ref = $1',
      [externalRef],
    );

    if (!rows[0]) return jsonError(404, 'not_found');

    return jsonOk({ ok: true, alreadyCancelled: true });
  } catch {
    return jsonError(500, 'cancel_failed');
  }
}
