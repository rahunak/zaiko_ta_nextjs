-- Схема служебного раздела /admin. Скрипт идемпотентен: bun run db:init.

create table if not exists admin_users (
  id bigserial primary key,
  login text not null unique,
  password_hash text not null,
  created_at timestamptz not null default now()
);

create table if not exists admin_sessions (
  id bigserial primary key,
  user_id bigint not null references admin_users (id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists admin_sessions_expires_idx on admin_sessions (expires_at);

-- Что за устройство: строка «Активные сессии» показывает браузер и дату входа.
-- IP — только хэш (lib/ip.ts), адрес в БД не пишется. Колонки добавлены 2026-12-10.
alter table admin_sessions add column if not exists user_agent text;
alter table admin_sessions add column if not exists ip_hash text;

create table if not exists services (
  id bigserial primary key,
  name text not null unique,
  price numeric(10, 2) not null,
  duration_min integer not null,
  dikidi_service_id text,
  is_active boolean not null default true,
  -- Порядок показа: меньше — выше. Меняется в админке на /admin/services.
  sort_order integer not null default 0
);

-- Колонка появилась позже: добавляем её и на существующей базе.
alter table services add column if not exists sort_order integer not null default 0;

-- Первичный порядок — тот же алфавитный, что был до ручной сортировки.
-- Бэкфилл выполняется один раз: как только порядок задан, значения не трогаем,
-- иначе повторный прогон схемы сбрасывал бы выбор мастера.
update services s
   set sort_order = x.rn
  from (select id, row_number() over (order by name) as rn from services) x
 where s.id = x.id
   and not exists (select 1 from services where sort_order <> 0);

-- Глобальные настройки проекта: одна строка.
create table if not exists app_settings (
  id smallint primary key check (id = 1),
  -- Дублировать записи, созданные через /book, в DIKIDI.
  -- По умолчанию выключено: онлайн-запись живёт только в БД.
  book_sync_dikidi boolean not null default false,
  updated_at timestamptz not null default now()
);

insert into app_settings (id) values (1)
  on conflict (id) do nothing;

-- Настройки онлайн-записи: за сколько минут запись ещё открыта (0 — без запаса)
-- и буфер между процедурами на уборку/подготовку.
-- min_lead_hours — старая колонка в часах, оставлена только для переноса значений.
alter table app_settings add column if not exists min_lead_hours integer not null default 2;
alter table app_settings add column if not exists min_lead_minutes integer;
update app_settings set min_lead_minutes = min_lead_hours * 60 where min_lead_minutes is null;
alter table app_settings alter column min_lead_minutes set default 120;
alter table app_settings alter column min_lead_minutes set not null;
alter table app_settings add column if not exists buffer_min integer not null default 10;

create table if not exists appointments (
  id bigserial primary key,
  client_name text not null,
  client_phone text not null,
  service_id bigint references services (id),
  service_name text not null,
  starts_at timestamptz not null,
  duration_min integer not null,
  price numeric(10, 2) not null default 0,
  comment text not null default '',
  -- admin: запись создана в админке; dikidi: пришла из журнала DIKIDI
  source text not null default 'admin' check (source in ('admin', 'dikidi')),
  dikidi_id text unique,
  -- local: только в БД; synced: отправлена в DIKIDI; failed: отправка не удалась
  sync_status text not null default 'local' check (sync_status in ('local', 'synced', 'failed')),
  sync_error text,
  created_by bigint references admin_users (id),
  created_at timestamptz not null default now()
);

-- Отмена — мягкая: строка остаётся для истории, но выпадает из расписания и списков.
alter table appointments add column if not exists cancelled_at timestamptz;
-- Кто отменил: admin (через админку) или dikidi (мастер сделал это в кабинете).
alter table appointments add column if not exists cancelled_source text;

alter table appointments add column if not exists updated_at timestamptz;

-- Время отправки напоминания в Telegram за 60 минут до записи.
-- С 2026-11-25 колонка — только история: отправкой управляет таблица reminders,
-- а флаг больше не пишется (см. блок «Очередь напоминаний» ниже).
alter table appointments add column if not exists reminder_sent_at timestamptz;

-- Напоминание клиенту в Telegram: неугадываемый токен для deep-link бота,
-- chat_id после /start и отметка об отправке (тоже история, см. reminders).
alter table appointments add column if not exists client_token text;
alter table appointments add column if not exists client_chat_id text;
alter table appointments add column if not exists client_reminder_sent_at timestamptz;
create unique index if not exists appointments_client_token_idx on appointments (client_token);

update appointments
   set client_token = md5(id::text || created_at::text || random()::text)
 where client_token is null;

-- Канал записи: admin — создана мастером, online — клиентом через /book,
-- dikidi — пришла из журнала DIKIDI, ai — из AI-чата (см. блок AI-администратора ниже).
-- 'ai' здесь обязателен: скрипт идемпотентен и применяется повторно, а в базе уже
-- могут быть AI-записи. Без него ADD CONSTRAINT падает на 23514 ещё до блока ниже.
alter table appointments drop constraint if exists appointments_source_check;
alter table appointments add constraint appointments_source_check
  check (source in ('admin', 'online', 'dikidi', 'ai'));

-- Сессия кабинета DIKIDI для прямых HTTP-запросов (транспорт http).
-- Одна строка: cookie `token` переживает рестарт и общая для всех инстансов на serverless.
create table if not exists dikidi_auth (
  id smallint primary key check (id = 1),
  token text not null,
  -- full cookie header of the cabinet (token + cookie_name + uac + cid + lang etc.);
  -- token and cookies are encrypted by the app (AES-256-GCM, lib/dikidi/secrets.ts)
  cookies text,
  -- login: получен автологином; manual: вписан вручную/из env
  source text not null default 'login',
  updated_at timestamptz not null default now()
);

-- Миграция для уже существующих БД: добавляем колонку cookies.
alter table dikidi_auth add column if not exists cookies text;

-- Состояние синхронизации записей DIKIDI -> БД.
alter table dikidi_auth add column if not exists last_sync_at timestamptz;
alter table dikidi_auth add column if not exists last_sync_hash text;

create index if not exists appointments_starts_idx on appointments (starts_at);
create index if not exists appointments_source_idx on appointments (source);
create index if not exists appointments_cancelled_idx on appointments (cancelled_at);

-- Детализация выбранных услуг в записи (мультивыбор).
create table if not exists appointment_services (
  id bigserial primary key,
  appointment_id bigint not null references appointments (id) on delete cascade,
  service_id bigint references services (id),
  service_name text not null,
  price numeric(10, 2) not null default 0,
  duration_min integer not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists appointment_services_appointment_idx on appointment_services (appointment_id);

-- Расписание мастера для онлайн-записи (/book).
create table if not exists master_schedule_default (
  id smallint primary key check (id = 1),
  is_working boolean not null default true,
  -- ISO-дни недели: 1=Пн ... 7=Вс
  working_days smallint[] not null default '{1,2,3,4,5}',
  work_start time not null default '10:00',
  work_end time not null default '19:00',
  break_start time,
  break_end time,
  updated_at timestamptz not null default now()
);

insert into master_schedule_default (id) values (1)
  on conflict (id) do nothing;

create table if not exists master_schedule_overrides (
  date date primary key,
  is_working boolean not null default true,
  work_start time,
  work_end time,
  break_start time,
  break_end time,
  note text,
  updated_at timestamptz not null default now()
);

create index if not exists master_schedule_overrides_date_idx on master_schedule_overrides (date);

-- Очередь напоминаний. Одна строка = одно будущее сообщение.
--
-- Строки создаёт сам тик (/api/cron/dispatch), а не транзакция записи: так перенос времени,
-- отмена и записи из DIKIDI подхватываются без отдельных хуков в пяти местах кода.
-- Статусы: pending → claimed → sent | failed | skipped | cancelled.
create table if not exists reminders (
  id bigserial primary key,
  appointment_id bigint not null references appointments (id) on delete cascade,
  -- master_t60: «через час приём» мастеру; client_t60: напоминание клиенту.
  kind text not null,
  due_at timestamptz not null,
  status text not null default 'pending'
    check (status in ('pending', 'claimed', 'sent', 'failed', 'skipped', 'cancelled')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  claimed_at timestamptz,
  -- id запуска из cron_runs | 'admin' | 'webhook', для диагностики зависших строк.
  claimed_by text,
  sent_at timestamptz,
  telegram_message_id bigint,
  -- Текст ошибки или причина skip/cancel (no_subscription, visit_passed).
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz,
  -- Одно напоминание каждого вида на запись: защита от дубля на уровне данных.
  unique (appointment_id, kind)
);

-- Тик выбирает только pending и только просроченные — частичный индекс дешевле полного.
create index if not exists reminders_due_idx on reminders (due_at) where status = 'pending';
create index if not exists reminders_appointment_idx on reminders (appointment_id);

-- Журнал тиков: по нему админка показывает, что напоминания живы,
-- и на нём строится алерт «система молчала N часов».
create table if not exists cron_runs (
  id bigserial primary key,
  -- cronjob | qstash | admin | webhook | manual | external
  source text not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  picked integer not null default 0,
  sent integer not null default 0,
  failed integer not null default 0,
  error text
);

create index if not exists cron_runs_started_idx on cron_runs (started_at desc);

-- Бэкфилл: напоминания, отправленные до появления очереди, помечаем sent.
-- Без этого первый тик после деплоя разослал бы их повторно.
insert into reminders (appointment_id, kind, due_at, status, sent_at)
select id, 'master_t60', starts_at - interval '60 minutes', 'sent', reminder_sent_at
  from appointments
 where reminder_sent_at is not null
on conflict (appointment_id, kind) do nothing;

insert into reminders (appointment_id, kind, due_at, status, sent_at)
select id, 'client_t60', starts_at - interval '60 minutes', 'sent', client_reminder_sent_at
  from appointments
 where client_reminder_sent_at is not null
on conflict (appointment_id, kind) do nothing;

-- --- AI-администратор: запись из чата в эту БД ---
-- source='ai' отличает запись, созданную агентом, от ручной и онлайн-формы:
-- без этого «что сделал агент» не отделить в аналитике и в отчёте.
-- external_ref — ключ идемпотентности из модуля (`ai-<uuid>`): повтор POST после
-- таймаута возвращает существующую запись, а не создаёт вторую.
alter table appointments add column if not exists external_ref text;
create unique index if not exists appointments_external_ref_idx
  on appointments (external_ref) where external_ref is not null;

alter table appointments drop constraint if exists appointments_source_check;
alter table appointments add constraint appointments_source_check
  check (source in ('admin', 'online', 'dikidi', 'ai'));

-- --- Доступ к данным: RLS включён, политик нет ---
-- Supabase Advisor ругается «RLS Disabled in Public» на каждую таблицу public, к которой
-- может обратиться PostgREST с publishable-ключом. Приложение ходит в базу ролью `postgres`
-- (владелец таблиц, pg напрямую, без Supabase SDK), поэтому RLS его не затрагивает.
-- Для anon/authenticated включённый RLS без политик — это deny-all: даже при утечке
-- publishable-ключа данные не отдадутся. Новые таблицы обязаны добавляться сюда же.
alter table admin_users                enable row level security;
alter table admin_sessions             enable row level security;
alter table app_settings               enable row level security;
alter table appointment_services       enable row level security;
alter table appointments               enable row level security;
alter table cron_runs                  enable row level security;
alter table dikidi_auth                enable row level security;
alter table master_schedule_default    enable row level security;
alter table master_schedule_overrides  enable row level security;
alter table reminders                  enable row level security;
alter table services                   enable row level security;

-- --- Подтверждение записи из AI-чата (пентест 2026-12-10) ---
-- Запись из чата приходит от анонимного посетителя: имя и телефон ничем не
-- подтверждены, поэтому она создаётся как заявка (`pending`) и ждёт решения мастера
-- в Telegram или в расписании админки. /book и записи из админки сюда не попадают
-- (`null`). Отклонённая заявка отменяется мягко — история остаётся.
alter table appointments add column if not exists ai_confirmation text;
alter table appointments drop constraint if exists appointments_ai_confirmation_check;
alter table appointments add constraint appointments_ai_confirmation_check
  check (ai_confirmation is null or ai_confirmation in ('pending', 'confirmed', 'declined'));

-- Админка и уведомления ищут только ожидающие заявки.
create index if not exists appointments_ai_pending_idx
  on appointments (starts_at) where ai_confirmation = 'pending';
