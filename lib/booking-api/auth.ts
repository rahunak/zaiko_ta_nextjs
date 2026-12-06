import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

/**
 * Общий шлюз записи: доступ внешнего интегратора (модуля, бота, любого сервиса)
 * к слотам и записям этого сайта.
 *
 * Один bearer-токен (`BOOKING_API_TOKEN`; старый `AI_ADMIN_TOKEN` принимается как
 * синоним, чтобы работающие установки не требовали синхронной смены env). Сравнение —
 * `timingSafeEqual`: обычное `===` утекает длину совпадающего префикса в тайминге.
 *
 * Пустой токен = интеграция выключена (503), а не «пускаем всех»: иначе забытая
 * переменная на превью-деплое открыла бы запись в календарь анонимно.
 */
function expectedToken(): string | undefined {
  return process.env.BOOKING_API_TOKEN || process.env.AI_ADMIN_TOKEN;
}

export function isBookingApiConfigured(): boolean {
  return Boolean(expectedToken());
}

export function isAuthorized(request: Request): boolean {
  const expected = expectedToken();
  if (!expected) return false;

  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const provided = match?.[1]?.trim();
  if (!provided) return false;

  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(provided, 'utf8');
  if (left.length !== right.length) return false;

  return timingSafeEqual(left, right);
}

export function jsonError(status: number, error: string): NextResponse {
  return NextResponse.json({ error }, { status, headers: { 'cache-control': 'no-store' } });
}

export function jsonOk(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

export type BookingApiGuard = { ok: true } | { ok: false; response: NextResponse };

/**
 * Проверка доступа + лимит запросов. Лимит в памяти процесса: на serverless он
 * считается на инстанс, но этого достаточно, чтобы один зацикленный клиент не
 * выжигал квоту. 60 запросов / 10 минут — тот же порядок, что у веб-чата модуля.
 */
export const BOOKING_API_RATE_LIMIT = 60;
export const BOOKING_API_RATE_WINDOW_MS = 10 * 60_000;

type Bucket = { count: number; resetAt: number };
const buckets = new Map<string, Bucket>();

export function checkRateLimit(
  key: string,
  now: number = Date.now(),
  limit: number = BOOKING_API_RATE_LIMIT,
  windowMs: number = BOOKING_API_RATE_WINDOW_MS,
): { allowed: boolean; retryAfterSec: number } {
  const bucket = buckets.get(key);

  if (!bucket || bucket.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }

  if (bucket.count >= limit) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
    };
  }

  bucket.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

/** Только для тестов: сброс счётчиков между прогонами. */
export function resetRateLimit(): void {
  buckets.clear();
}

export function guardBookingApi(request: Request): BookingApiGuard {
  if (!isBookingApiConfigured()) {
    return { ok: false, response: jsonError(503, 'booking_api_disabled') };
  }

  if (!isAuthorized(request)) {
    return { ok: false, response: jsonError(401, 'unauthorized') };
  }

  const decision = checkRateLimit(expectedToken() ?? 'unconfigured');
  if (!decision.allowed) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'rate_limited' },
        {
          status: 429,
          headers: {
            'cache-control': 'no-store',
            'retry-after': String(decision.retryAfterSec),
          },
        },
      ),
    };
  }

  return { ok: true };
}
