import { createHash } from 'node:crypto';

/**
 * Псевдоним IP для хранения и ключей лимитов.
 *
 * Redis и таблица сессий не должны содержать адреса клиентов в открытом виде:
 * хэш с солью позволяет сравнить два входа («тот же IP или нет»), но не раскрывает
 * адрес при утечке дампа.
 */
export function hashIp(ip: string): string {
  const explicit = process.env.RATE_LIMIT_SALT?.trim();
  const fallback = [
    process.env.CRON_SECRET,
    process.env.TELEGRAM_CLIENT_WEBHOOK_SECRET,
    process.env.AI_ADMIN_TOKEN,
    process.env.DATABASE_URL,
  ]
    .map((value) => value?.trim())
    .find((value): value is string => Boolean(value));
  const salt = explicit || fallback;

  if (!salt) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('RATE_LIMIT_SALT или другой серверный секрет не задан');
    }
    return createHash('sha256').update(`zaiko-local-dev:${ip}`).digest('hex').slice(0, 32);
  }

  return createHash('sha256').update(`${salt}:${ip}`).digest('hex').slice(0, 32);
}
