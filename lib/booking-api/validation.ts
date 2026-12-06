/**
 * Валидация запросов AI-администратора.
 *
 * Всё, что приходит из модуля, — внешние данные: форма проверяется до обращения к БД,
 * ошибки возвращаются кодом, а не исключением. Телефон приводится к цифрам, чтобы
 * `+375 (29) 123-45-67`, `80291234567` и `+375291234567` не стали тремя клиентками.
 */

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const TIME_KEY = /^([01]\d|2[0-3]):[0-5]\d$/;
/** `ai-` + uuid; ограничение по длине, чтобы не превращать ключ в свободный текст. */
const EXTERNAL_REF = /^ai-[A-Za-z0-9-]{8,72}$/;
export const MAX_RANGE_DAYS = 14;

export function isDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_KEY.test(value)) return false;
  // 2026-02-31 проходит регулярку, но такого дня нет: отсекаем до запроса в БД.
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function isTimeKey(value: unknown): value is string {
  return typeof value === 'string' && TIME_KEY.test(value);
}

export function isExternalRef(value: unknown): value is string {
  return typeof value === 'string' && EXTERNAL_REF.test(value);
}

/** Разница в днях между ключами; `null`, если формат неверен. */
export function daysBetween(from: string, to: string): number | null {
  if (!isDateKey(from) || !isDateKey(to)) return null;
  const diff = Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`);
  if (!Number.isFinite(diff)) return null;
  return Math.round(diff / 86_400_000);
}

/** Длительность без названия услуги: чат может спросить слоты до выбора услуги. */
export const MIN_SLOT_MINUTES = 15;
export const MAX_SLOT_MINUTES = 480;

export type SlotsQuery =
  | { ok: true; serviceName: string; durationMin: null; from: string; to: string }
  | { ok: true; serviceName: null; durationMin: number; from: string; to: string }
  | { ok: false; error: string };

function parseDurationMin(raw: string | null): number | null {
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isInteger(value)) return null;
  if (value < MIN_SLOT_MINUTES || value > MAX_SLOT_MINUTES) return null;
  return value;
}

export function parseSlotsQuery(params: URLSearchParams): SlotsQuery {
  const serviceName = (params.get('serviceName') ?? '').trim();
  const from = (params.get('from') ?? '').trim();
  const to = (params.get('to') ?? '').trim();

  // Услуга важнее длительности: её длительность берётся с сайта, а не из модуля.
  if (serviceName.length > 120) {
    return { ok: false, error: 'invalid_service_name' };
  }

  const durationMin = serviceName ? null : parseDurationMin(params.get('durationMin'));
  if (!serviceName && durationMin === null) {
    return { ok: false, error: 'invalid_service' };
  }
  if (!isDateKey(from) || !isDateKey(to)) {
    return { ok: false, error: 'invalid_date' };
  }

  const span = daysBetween(from, to);
  if (span === null || span < 0) {
    return { ok: false, error: 'invalid_range' };
  }
  if (span + 1 > MAX_RANGE_DAYS) {
    return { ok: false, error: 'range_too_long' };
  }

  return serviceName
    ? { ok: true, serviceName, durationMin: null, from, to }
    : { ok: true, serviceName: null, durationMin: durationMin as number, from, to };
}

/** Цифры телефона; 10–15 — рабочий диапазон для BY и соседних стран. */
export function normalizePhone(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const digits = value.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return null;
  return `+${digits}`;
}

export function normalizeName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.replace(/\s+/g, ' ').trim().slice(0, 80);
  // Имя без букв (только цифры/знаки) — не имя; мастеру оно не поможет.
  if (name.length < 2 || !/\p{L}/u.test(name)) return null;
  return name;
}

export type BookingPayload = {
  externalRef: string;
  serviceName: string;
  clientName: string;
  clientPhone: string;
  date: string;
  time: string;
  comment: string;
};

export type BookingParse = { ok: true; value: BookingPayload } | { ok: false; error: string };

export function parseBookingPayload(input: unknown): BookingParse {
  if (typeof input !== 'object' || input === null) {
    return { ok: false, error: 'invalid_body' };
  }

  const body = input as Record<string, unknown>;
  const externalRef = body.externalRef;
  const serviceName = typeof body.serviceName === 'string' ? body.serviceName.trim() : '';
  const date = typeof body.date === 'string' ? body.date.trim() : '';
  const time = typeof body.time === 'string' ? body.time.trim() : '';

  if (!isExternalRef(externalRef)) {
    return { ok: false, error: 'invalid_external_ref' };
  }
  if (!serviceName || serviceName.length > 120) {
    return { ok: false, error: 'invalid_service_name' };
  }
  if (!isDateKey(date) || !isTimeKey(time)) {
    return { ok: false, error: 'invalid_slot' };
  }

  const clientName = normalizeName(body.clientName);
  const clientPhone = normalizePhone(body.clientPhone);
  if (!clientName || !clientPhone) {
    return { ok: false, error: 'invalid_contact' };
  }

  const comment =
    typeof body.comment === 'string' ? body.comment.replace(/\s+/g, ' ').trim().slice(0, 500) : '';

  return {
    ok: true,
    value: { externalRef, serviceName, clientName, clientPhone, date, time, comment },
  };
}
