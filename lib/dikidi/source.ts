import { callDikidi } from '@/lib/dikidi/api';
import { mapJournalToEntries } from '@/lib/dikidi/map';
import type { DikidiFailureKind } from '@/lib/dikidi/api';
import type { DikidiJournalResponse, ScheduleEntry } from '@/lib/dikidi/types';
import { addDays, belarusDateKey } from '@/lib/dikidi/time';

export type JournalFetchResult =
  | { ok: true; entries: ScheduleEntry[] }
  | { ok: false; kind: DikidiFailureKind | 'config'; message: string };

/** Отдаём журнал из памяти: расписание перерисовывается при каждом заходе и автообновлении. */
const JOURNAL_CACHE_TTL_MS = 90_000;

/** DIKIDI иногда отвечает секундами: страница не должна ждать его дольше этого. */
const JOURNAL_TIMEOUT_MS = 4_000;

const journalCacheStore = globalThis as unknown as {
  __zaikoJournalCache?: Map<string, { at: number; result: Extract<JournalFetchResult, { ok: true }> }>;
};

const journalCache =
  journalCacheStore.__zaikoJournalCache ??
  (journalCacheStore.__zaikoJournalCache = new Map());

/** Ответ операции может быть как самим журналом, так и обёрткой { data: ... }. */
function pickJournal(payload: unknown): DikidiJournalResponse | null {
  if (!payload || typeof payload !== 'object') {
    return null;
  }

  const record = payload as Record<string, unknown>;

  if (record.master && typeof record.master === 'object') {
    return record as DikidiJournalResponse;
  }

  // Операция отдаёт срез master: { info, access, records, schedules }.
  if (record.records && typeof record.records === 'object') {
    return {
      master: { records: record.records } as DikidiJournalResponse['master'],
    };
  }

  if (record.data && typeof record.data === 'object') {
    return pickJournal(record.data);
  }

  return null;
}

/**
 * Читает журнал DIKIDI через транспортный слой (http или api-anything).
 * Аргументы — сырые значения; шаблон DIKIDI_JOURNAL_ARGS применяется только
 * в ветке api-anything внутри callDikidi.
 */
export async function fetchDikidiSchedule(
  from: string,
  to: string,
  options: { fresh?: boolean } = {},
): Promise<JournalFetchResult> {
  const company = process.env.DIKIDI_COMPANY_ID || '1784388';
  const master = process.env.DIKIDI_MASTER_ID || '3834316';
  const cacheKey = `${company}:${master}:${from}:${to}`;
  const cached = journalCache.get(cacheKey);

  if (!options.fresh && cached && Date.now() - cached.at < JOURNAL_CACHE_TTL_MS) {
    return cached.result;
  }

  const result = await callDikidi<unknown>(
    'journal',
    {
      company,
      master,
      from,
      to,
    },
    { timeoutMs: JOURNAL_TIMEOUT_MS },
  );

  if (!result.ok) {
    return result;
  }

  const journal = pickJournal(result.data);

  if (!journal) {
    return {
      ok: false,
      kind: 'failed',
      message:
        'Ответ операции не похож на журнал DIKIDI. Проверьте операцию: api-anything ops ' +
        (process.env.DIKIDI_API_SITE || 'dikidi'),
    };
  }

  const mapped: JournalFetchResult = { ok: true, entries: mapJournalToEntries(journal) };

  // Ключей немного (диапазоны дат), но не даём кэшу расти бесконечно.
  if (journalCache.size > 50) journalCache.clear();
  journalCache.set(cacheKey, { at: Date.now(), result: mapped });
  return mapped;
}

export type DikidiBusyInterval = { starts_at: Date; duration_min: number };

/** Журнал DIKIDI за длинный период может прийти усечённым: читаем кусками. */
const BUSY_RANGE_CHUNK_DAYS = 7;

function toBusyInterval(entry: ScheduleEntry): DikidiBusyInterval | null {
  const startsAt = new Date(entry.startsAtIso);
  if (Number.isNaN(startsAt.getTime())) {
    return null;
  }

  const endsAt = entry.endsAtIso ? new Date(entry.endsAtIso) : null;
  const fromEnds =
    endsAt && !Number.isNaN(endsAt.getTime())
      ? Math.round((endsAt.getTime() - startsAt.getTime()) / 60_000)
      : 0;
  const fromEntry = Number.isFinite(entry.durationMin) ? Math.round(entry.durationMin) : 0;
  const durationMin = fromEnds > 0 ? fromEnds : fromEntry > 0 ? fromEntry : 30;

  return { starts_at: startsAt, duration_min: durationMin };
}

/**
 * Занятые интервалы журнала DIKIDI за диапазон дат [fromKey, toKey].
 *
 * Нужны слотам сайта и проверке записи: локальная `appointments` догоняет журнал
 * только при синхронизации из админки. При ошибке журнала возвращается пустой
 * список: сайт продолжает работать по локальной БД (fail-open).
 */
export async function fetchDikidiBusyRange(
  fromKey: string,
  toKey: string,
  options: { fresh?: boolean } = {},
): Promise<DikidiBusyInterval[]> {
  if (fromKey > toKey) {
    return [];
  }

  const intervals: DikidiBusyInterval[] = [];
  let start = fromKey;

  while (start <= toKey) {
    const limit = addDays(start, BUSY_RANGE_CHUNK_DAYS - 1);
    const end = limit < toKey ? limit : toKey;

    try {
      const result = await fetchDikidiSchedule(start, end, options);

      if (!result.ok) {
        console.warn('[dikidi] busy range unavailable:', result.kind);
      } else {
        for (const entry of result.entries) {
          const interval = toBusyInterval(entry);
          if (!interval) continue;
          const dateKey = belarusDateKey(interval.starts_at);
          if (dateKey < start || dateKey > end) continue;
          intervals.push(interval);
        }
      }
    } catch (error) {
      console.warn(
        '[dikidi] busy range failed:',
        error instanceof Error ? error.name : 'unknown',
      );
    }

    start = addDays(end, 1);
  }

  return intervals;
}