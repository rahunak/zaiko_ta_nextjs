import { createHash } from 'node:crypto';

import { Redis } from 'ioredis';

/**
 * Лимитер на Redis (находка 5 пентеста 2026-12-10).
 *
 * Счётчики в памяти процесса на Vercel живут в каждом инстансе отдельно, поэтому
 * распределённый перебор пароля или спам формы обходил лимит. Здесь окно считается
 * один раз на все инстансы: `INCR` + `PEXPIRE` в одном Lua-скрипте, атомарно.
 *
 * IP в ключе не хранится: хэш с солью. Redis видит только псевдоним.
 *
 * Если `REDIS_URL` не задан или Redis недоступен, функции возвращают `null` —
 * вызывающий код падает обратно на счётчик в памяти (`lib/rate-limit.ts`).
 * Это осознанный fail-open: защита от перебора не должна закрывать вход владельцу
 * при падении кэша. Наличие Redis проверяется отчётом, а не тишиной.
 */

export type RateLimitDecision = {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
};

/** Одно окно: вернуть текущее число попаданий и TTL ключа. */
const WINDOW_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
return {count, ttl}
`;

let client: Redis | null | undefined;
let warned = false;

function getClient(): Redis | null {
  if (client !== undefined) {
    return client;
  }

  const url = process.env.REDIS_URL?.trim();
  if (!url) {
    client = null;
    return null;
  }

  const created = new Redis(url, {
    lazyConnect: true,
    connectTimeout: 1_500,
    commandTimeout: 1_500,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: () => null,
  });

  created.on('error', (error: Error) => {
    if (!warned) {
      warned = true;
      console.error('[rate-limit] redis недоступен, работает лимит в памяти:', error.message);
    }
  });

  client = created;
  return created;
}

/** Ключ из IP: Redis не должен хранить адреса клиентов в открытом виде. */
export function rateLimitKey(scope: string, ip: string): string {
  const salt = process.env.RATE_LIMIT_SALT?.trim() || 'zaiko';
  const digest = createHash('sha256').update(`${salt}:${ip}`).digest('hex').slice(0, 32);
  return `rl:${scope}:${digest}`;
}

/** IP клиента из заголовков: первый хоп `x-forwarded-for`, иначе `x-real-ip`. */
export function clientIpFromHeaders(headers: Headers): string {
  const forwarded = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  if (forwarded) {
    return forwarded;
  }
  return headers.get('x-real-ip')?.trim() || 'unknown';
}

/**
 * Занять одну попытку в окне `windowMs`. `null` — Redis недоступен, решать
 * вызывающему (обычно — счётчик в памяти).
 */
export async function consumeRateLimit(
  key: string,
  limit: number,
  windowMs: number,
): Promise<RateLimitDecision | null> {
  const redis = getClient();
  if (!redis) {
    return null;
  }

  try {
    if (redis.status === 'wait') {
      await redis.connect();
    }

    const result = (await redis.eval(WINDOW_SCRIPT, 1, key, String(windowMs))) as [
      number,
      number,
    ];
    const count = Number(result[0]);
    const ttlMs = Number(result[1]);

    if (!Number.isFinite(count)) {
      return null;
    }

    return {
      allowed: count <= limit,
      remaining: Math.max(0, limit - count),
      retryAfterSec: Math.max(1, Math.ceil((Number.isFinite(ttlMs) ? ttlMs : windowMs) / 1000)),
    };
  } catch {
    // Клиент остался в состоянии ошибки: сбрасываем, чтобы следующий запрос
    // попробовал подключиться заново, а не ждал вечно.
    redis.disconnect();
    client = undefined;
    return null;
  }
}

/** Сброс окна, например после успешного входа. */
export async function resetRateLimit(key: string): Promise<void> {
  const redis = getClient();
  if (!redis) {
    return;
  }

  try {
    if (redis.status === 'wait') {
      await redis.connect();
    }
    await redis.del(key);
  } catch {
    redis.disconnect();
    client = undefined;
  }
}
