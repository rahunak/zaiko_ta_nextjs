import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Сравнение секретов без утечки длины и префикса по времени.
 *
 * SHA-256 выравнивает длину: сравниваются два хэша фиксированного размера,
 * поэтому ранний выход по разной длине невозможен.
 */
export function secureEqual(provided: string, expected: string): boolean {
  const left = createHash('sha256').update(provided).digest();
  const right = createHash('sha256').update(expected).digest();
  return timingSafeEqual(left, right);
}
