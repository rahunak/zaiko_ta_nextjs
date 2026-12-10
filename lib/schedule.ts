import { query } from '@/lib/db';

/**
 * Запись админского календаря из локальной БД сайта.
 *
 * `source` — канал: админка, форма /book или AI-чат. AI-записи долго не попадали
 * в календарь, потому что запрос фильтровал только `admin`/`online`; список
 * источников здесь — часть контракта и покрыт тестом `lib/schedule.test.ts`.
 */
export type LocalScheduleRow = {
  id: string;
  source: 'admin' | 'online' | 'ai';
  client_name: string;
  client_phone: string;
  service_name: string;
  starts_at: Date;
  duration_min: number;
  price: string;
  comment: string;
  sync_status: 'local' | 'synced' | 'failed';
  sync_error: string | null;
  dikidi_id: string | null;
  /** `pending` — заявка из AI-чата ждёт решения мастера. */
  ai_confirmation: 'pending' | 'confirmed' | 'declined' | null;
};

/** Записи за диапазон `[rangeStart, rangeEnd)` без отменённых, по времени начала. */
export async function loadLocalSchedule(
  rangeStart: Date,
  rangeEnd: Date,
): Promise<LocalScheduleRow[]> {
  const { rows } = await query<LocalScheduleRow>(
    `select id, source, client_name, client_phone, service_name, starts_at,
            duration_min, price, comment, sync_status, sync_error, dikidi_id,
            ai_confirmation
       from appointments
      where source in ('admin', 'online', 'ai')
        and cancelled_at is null
        and starts_at >= $1 and starts_at < $2
      order by starts_at`,
    [rangeStart, rangeEnd],
  );

  return rows;
}
