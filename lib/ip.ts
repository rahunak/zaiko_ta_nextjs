import { createHash } from 'node:crypto';

/**
 * Псевдоним IP для хранения и ключей лимитов.
 *
 * Redis и таблица сессий не должны содержать адреса клиентов в открытом виде:
 * хэш с солью позволяет сравнить два входа («тот же IP или нет»), но не раскрывает
 * адрес при утечке дампа.
 */
export function hashIp(ip: string): string {
  const salt = process.env.RATE_LIMIT_SALT?.trim() || 'zaiko';
  return createHash('sha256').update(`${salt}:${ip}`).digest('hex').slice(0, 32);
}
