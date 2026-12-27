import { NextResponse } from 'next/server';
import { secureEqual } from '@/lib/secure-equal';
import { syncDikidiOnTick } from '@/lib/dikidi/sync';
import { runDispatch, normalizeSource } from '@/lib/notifications/reminders';
import { readEnv } from '@/lib/telegram';

/**
 * Обработчик тика для любого внешнего планировщика.
 *
 * Контракт: GET или POST с заголовком `Authorization: Bearer <CRON_SECRET>`.
 * Без секрета эндпоинт закрыт: иначе его мог бы дёрнуть кто угодно и разослать
 * напоминания раньше времени.
 *
 * 200 с частичными отказами — норма: ретраи живут в таблице `reminders`, а не в
 * HTTP-коде. 500 — только если упал сам тик; тогда cron-job.org пришлёт письмо.
 */
export async function handleCronDispatch(request: Request): Promise<NextResponse> {
  const secret = readEnv('CRON_SECRET');

  if (!secret) {
    return NextResponse.json({ error: 'cron_secret_not_configured' }, { status: 503 });
  }

  if (!secureEqual(request.headers.get('authorization') ?? '', `Bearer ${secret}`)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const source = normalizeSource(new URL(request.url).searchParams.get('source') ?? 'external');

  try {
    const summary = await runDispatch({ source });
    // Журнал DIKIDI обновляем после напоминаний: сбой DIKIDI не должен ломать тик.
    const dikidi = await syncDikidiOnTick();
    return NextResponse.json({ ok: true, ...summary, dikidi });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[cron] тик напоминаний упал:', message);
    // Наружу — только код: текст ошибки БД/сети может раскрыть внутренности.
    return NextResponse.json({ ok: false, error: 'dispatch_failed' }, { status: 500 });
  }
}
