'use server';

import { after } from 'next/server';
import { cookies, headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { verifyPassword } from '@/lib/auth/password';
import {
  createSession,
  destroySession,
  requireUser,
  revokeAllSessions,
} from '@/lib/auth/session';
import { query, withTransaction } from '@/lib/db';
import { checkDikidiSlot } from '@/lib/dikidi/availability';
import { syncDikidiOnLogin } from '@/lib/dikidi/sync';
import { removeDikidiRecord, sendAppointmentToDikidi } from '@/lib/dikidi/send';
import { fetchDikidiSchedule } from '@/lib/dikidi/source';
import { addDays, belarusDateKey, toBelarusDate } from '@/lib/dikidi/time';
import { resetReminder, runDispatch } from '@/lib/notifications/reminders';
import { withQuery } from '@/lib/url';
import {
  attemptsLeft,
  clientKey,
  recordFailure,
  resetAttempts,
} from '@/lib/rate-limit';
import { hashIp } from '@/lib/ip';
import {
  clientIpFromHeaders,
  consumeRateLimit,
  rateLimitKey,
  resetRateLimit,
} from '@/lib/rate-limit/redis';

const PHONE_PATTERN = /^\+?\d[\d\s()-]{6,19}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^\d{2}:\d{2}$/;

function fail(code: string): never {
  redirect(`/admin/login?error=${code}`);
}

const LOGIN_LIMIT = 5;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;

export async function loginAction(formData: FormData): Promise<void> {
  const login = String(formData.get('login') ?? '').trim().toLowerCase();
  const password = String(formData.get('password') ?? '');

  if (!login || !password) {
    fail('empty');
  }

  // Перебор пароля: 5 попыток с одного IP за 10 минут. Redis считает окно общим
  // для всех инстансов Vercel (находка 5 пентеста); память — запасной вариант,
  // когда REDIS_URL не задан или Redis недоступен.
  const requestHeaders = await headers();
  const key = clientKey(requestHeaders, 'login');
  const redisKey = rateLimitKey('login', clientIpFromHeaders(requestHeaders));
  const redisDecision = await consumeRateLimit(redisKey, LOGIN_LIMIT, LOGIN_WINDOW_MS);

  if (redisDecision) {
    if (!redisDecision.allowed) {
      fail('rate_limited');
    }
  } else if (attemptsLeft(key, LOGIN_LIMIT) <= 0) {
    fail('rate_limited');
  }

  const { rows } = await query<{ id: string; password_hash: string }>(
    'select id, password_hash from admin_users where login = $1',
    [login],
  );

  const user = rows[0];
  const valid = user ? await verifyPassword(password, user.password_hash) : false;

  if (!user || !valid) {
    // Небольшая задержка выравнивает время ответа для несуществующего логина.
    await new Promise((resolve) => setTimeout(resolve, 300));
    // В Redis попытка уже посчитана вызовом consumeRateLimit — второй раз не считаем.
    if (!redisDecision) {
      recordFailure(key, LOGIN_WINDOW_MS);
    }
    fail('invalid');
  }

  resetAttempts(key);
  await resetRateLimit(redisKey);
  // Ротация: новый токен на входе, все прежние сессии этого логина гасятся.
  // Устройство и псевдоним IP видит страница «Сессии» (адрес не хранится).
  await createSession(Number(user.id), {
    revokeOtherDevices: true,
    userAgent: requestHeaders.get('user-agent'),
    ipHash: hashIp(clientIpFromHeaders(requestHeaders)),
  });

  // Синхронизация DIKIDI больше не задерживает вход: она выполняется после ответа.
  after(async () => {
    try {
      await syncDikidiOnLogin();
    } catch {
      // Вход не должен падать из-за синхронизации.
    }
  });

  redirect('/admin/schedule');
}

export async function logoutAction(): Promise<void> {
  await destroySession();
  redirect('/admin/login');
}

/** «Выйти везде»: гасит все сессии пользователя, включая текущую. */
export async function logoutEverywhereAction(): Promise<void> {
  const user = await requireUser();
  await revokeAllSessions(user.id);
  await destroySession();
  redirect('/admin/login?logged_out=everywhere');
}

export async function createAppointment(formData: FormData): Promise<void> {
  const user = await requireUser();

  const clientName = String(formData.get('clientName') ?? '').trim();
  const clientPhone = String(formData.get('clientPhone') ?? '').trim();
  const serviceIds = formData
    .getAll('serviceIds')
    .map((v) => String(v).trim())
    .filter(Boolean)
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter((v) => /^\d+$/.test(v));
  if (serviceIds.length === 0) {
    const sid = String(formData.get('serviceId') ?? '').trim();
    if (sid) serviceIds.push(sid);
  }
  const date = String(formData.get('date') ?? '').trim();
  const time = String(formData.get('time') ?? '').trim();
  const comment = String(formData.get('comment') ?? '').trim();
  const syncToDikidi = formData.get('syncToDikidi') === 'on';

  if (clientName.length < 2 || clientName.length > 80) {
    redirect('/admin/new?error=invalid_name');
  }
  if (!PHONE_PATTERN.test(clientPhone)) {
    redirect('/admin/new?error=invalid_phone');
  }
  if (comment.length > 500) {
    redirect('/admin/new?error=comment_too_long');
  }
  if (!DATE_PATTERN.test(date) || !TIME_PATTERN.test(time)) {
    redirect('/admin/new?error=invalid_datetime');
  }

  const startsAt = toBelarusDate(date, time);
  if (!startsAt) {
    redirect('/admin/new?error=invalid_datetime');
  }

  const { rows: serviceRows } = await query<{
    id: string;
    name: string;
    price: string;
    duration_min: number;
    dikidi_service_id: string | null;
  }>(
    `select id, name, price, duration_min, dikidi_service_id
       from services
      where id = any($1::bigint[]) and is_active = true`,
    [serviceIds.map(Number)],
  );

  if (serviceRows.length === 0 || serviceRows.length !== serviceIds.length) {
    redirect('/admin/new?error=invalid_service');
  }

  const totalDuration = serviceRows.reduce((sum, s) => sum + s.duration_min, 0);
  const totalPrice = serviceRows.reduce((sum, s) => sum + Number(s.price), 0);
  const serviceName = serviceRows.map((s) => s.name).join(' + ');
  const primaryServiceId = Number(serviceRows[0].id);
  const primaryDikidiServiceId = serviceRows[0].dikidi_service_id;

  // Ручная запись тоже не должна вставать на занятое время: проверка и вставка
  // в одной транзакции под локом на дату — как в /book, без гонки двух админов.
  const endAt = new Date(startsAt.getTime() + totalDuration * 60_000);
  const appointmentId = await withTransaction(async (client) => {
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [
      `zaiko-booking:${date}`,
    ]);

    const { rows: conflicts } = await client.query(
      `select 1 from appointments
        where cancelled_at is null
          and starts_at < $2
          and starts_at + (duration_min * interval '1 minute') > $1
        limit 1`,
      [startsAt, endAt],
    );
    if (conflicts.length > 0) return null;

    const { rows: inserted } = await client.query<{ id: string }>(
      `insert into appointments
         (client_name, client_phone, service_id, service_name, starts_at,
          duration_min, price, comment, source, sync_status, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'admin', 'local', $9)
       returning id`,
      [
        clientName,
        clientPhone,
        primaryServiceId,
        serviceName,
        startsAt,
        totalDuration,
        totalPrice,
        comment,
        user.id,
      ],
    );

    const id = Number(inserted[0].id);

    for (const s of serviceRows) {
      await client.query(
        `insert into appointment_services (appointment_id, service_id, service_name, price, duration_min)
         values ($1, $2, $3, $4, $5)`,
        [id, Number(s.id), s.name, Number(s.price), s.duration_min],
      );
    }

    return id;
  });

  if (appointmentId === null) {
    redirect('/admin/new?error=slot_conflict');
  }

  // Сохраняем выбор пользователя: дублировать ли запись в DIKIDI.
  const cookieStore = await cookies();
  cookieStore.set('zaiko_dikidi_sync', syncToDikidi ? '1' : '0', {
    sameSite: 'lax',
    path: '/',
    maxAge: 60 * 60 * 24 * 365,
  });

  // Отправка в DIKIDI через api-anything — только если пользователь поставил галочку.
  if (syncToDikidi) {
    // Предпроверка графика: вне окна мастера DIKIDI отказывает без внятной причины,
    // поэтому заранее оставляем запись локальной и пишем причину в sync_error.
    const availability = await checkDikidiSlot({
      dateKey: belarusDateKey(startsAt),
      startsAt,
      durationMin: totalDuration,
    });

    if (availability.verdict === 'blocked') {
      await query(
        `update appointments set sync_status = 'local', sync_error = $2 where id = $1`,
        [appointmentId, availability.reason.slice(0, 500)],
      );

      revalidatePath('/admin');
      revalidatePath('/admin/schedule');
      redirect(`/admin/new?created=${appointmentId}&sync=local`);
    }

    const sendResult = await sendAppointmentToDikidi({
      clientName,
      clientPhone,
      serviceName: serviceName,
      dikidiServiceId: primaryDikidiServiceId,
      startsAt,
      durationMin: totalDuration,
      price: totalPrice,
      comment,
    });

    if (sendResult.status === 'synced') {
      await query(
        `update appointments
            set sync_status = 'synced', sync_error = null, dikidi_id = $2
          where id = $1`,
        [appointmentId, sendResult.dikidiId],
      );
    } else if (sendResult.status === 'failed') {
      await query(
        `update appointments set sync_status = 'failed', sync_error = $2 where id = $1`,
        [appointmentId, sendResult.error.slice(0, 500)],
      );
    }
  }

  revalidatePath('/admin');
  revalidatePath('/admin/schedule');
  redirect(`/admin/new?created=${appointmentId}`);
}

type StoredAppointment = {
  id: string;
  client_name: string;
  client_phone: string;
  service_id: string | null;
  starts_at: Date;
  dikidi_id: string | null;
  sync_status: 'local' | 'synced' | 'failed';
};

/** Куда возвращать пользователя после действия — только свои страницы. */
function safeBackTo(value: string | null, fallback = '/admin/schedule'): string {
  return value && value.startsWith('/admin') ? value : fallback;
}



/**
 * Отмена записи.
 *
 * Локальная запись помечается `cancelled_at` и выпадает из расписания, но остаётся в БД.
 * Если запись была в DIKIDI, удаляем её и там; ошибка удаления не отменяет локальную отмену,
 * а сохраняется в `sync_error` и показывается пользователю.
 */
export async function cancelAppointment(formData: FormData): Promise<void> {
  await requireUser();

  const id = Number(formData.get('appointmentId') ?? 0);
  const backTo = safeBackTo(String(formData.get('backTo') ?? ''), '/admin/schedule');

  if (!Number.isFinite(id) || id <= 0) {
    redirect(withQuery(backTo, { error: 'invalid_id' }));
  }

  const { rows } = await query<StoredAppointment>(
    `select id, client_name, client_phone, service_id, starts_at, dikidi_id, sync_status
       from appointments
      where id = $1 and source in ('admin', 'online', 'ai') and cancelled_at is null`,
    [id],
  );

  const appointment = rows[0];

  if (!appointment) {
    redirect(withQuery(backTo, { error: 'not_found' }));
  }

  let dikidiError: string | null = null;

  if (appointment.dikidi_id) {
    const removed = await removeDikidiRecord(appointment.dikidi_id);
    if (removed.status === 'failed') {
      dikidiError = removed.error.slice(0, 500);
    }
  }

  await query(
    `update appointments
        set cancelled_at = now(),
            cancelled_source = 'admin',
            updated_at = now(),
            sync_error = $2
      where id = $1`,
    [id, dikidiError],
  );

  revalidatePath('/admin');
  revalidatePath('/admin/schedule');

  redirect(
    withQuery(backTo, {
      cancelled: String(id),
      sync: dikidiError ? 'failed' : undefined,
      error: undefined,
    }),
  );
}

/** Строка формы DIKIDI: id записи в журнале. */
const DIKIDI_ID_PATTERN = /^\d{1,20}$/;

/**
 * Отмена записи, которая существует только в DIKIDI (не заводилась в админке).
 *
 * Удаляем её в кабинете мастера через `remove-record`; локальной строки может не быть,
 * поэтому заодно закрываем возможную связанную запись админки (`dikidi_id`).
 * Причина отказа DIKIDI возвращается в адрес — иначе пользователь не поймёт, почему запись цела.
 */
export async function cancelDikidiAppointment(formData: FormData): Promise<void> {
  await requireUser();

  const backTo = safeBackTo(String(formData.get('backTo') ?? ''), '/admin/schedule');
  const dikidiId = String(formData.get('dikidiId') ?? '').trim();

  if (!DIKIDI_ID_PATTERN.test(dikidiId)) {
    redirect(withQuery(backTo, { error: 'invalid_dikidi' }));
  }

  const removed = await removeDikidiRecord(dikidiId);

  if (removed.status === 'failed') {
    redirect(
      withQuery(backTo, {
        removeError: dikidiId,
        reason: removed.error.slice(0, 200),
      }),
    );
  }

  await query(
    `update appointments
        set cancelled_at = now(),
            cancelled_source = 'admin',
            updated_at = now(),
            sync_error = null
      where dikidi_id = $1 and cancelled_at is null`,
    [dikidiId],
  );

  revalidatePath('/admin');
  revalidatePath('/admin/schedule');

  redirect(withQuery(backTo, { removed: dikidiId, error: undefined }));
}

/**
 * Правка записи, которая пришла из журнала DIKIDI.
 *
 * Чтобы правка уходила в ту же запись DIKIDI (без дубля), заводим связанную строку админки
 * с `dikidi_id` и статусом `synced` и открываем её — дальше работает обычная форма правки.
 * Если строка уже есть (например, запись создавали в админке), просто открываем её.
 */
export async function claimDikidiAppointment(formData: FormData): Promise<void> {
  const user = await requireUser();

  const backTo = safeBackTo(String(formData.get('backTo') ?? ''), '/admin/schedule');
  const dikidiId = String(formData.get('dikidiId') ?? '').trim();
  const startsAtIso = String(formData.get('startsAtIso') ?? '').trim();

  if (!DIKIDI_ID_PATTERN.test(dikidiId)) {
    redirect(withQuery(backTo, { error: 'invalid_dikidi' }));
  }

  // Скрытые поля формы не доверенные: дата из формы — только подсказка, где
  // искать запись в журнале DIKIDI. Имя, телефон, услуга и время берутся из журнала.
  const hintStart = new Date(startsAtIso);
  if (Number.isNaN(hintStart.getTime())) {
    redirect(withQuery(backTo, { error: 'invalid_datetime' }));
  }

  const hintDate = belarusDateKey(hintStart);
  const journal = await fetchDikidiSchedule(
    addDays(hintDate, -1),
    addDays(hintDate, 1),
    { fresh: true },
  );
  const entry = journal.ok
    ? journal.entries.find((item) => item.dikidiId === dikidiId)
    : undefined;

  if (!entry) {
    redirect(withQuery(backTo, { error: journal.ok ? 'dikidi_not_found' : 'dikidi_unavailable' }));
  }

  const clientName = entry.clientName.trim().slice(0, 80);
  const clientPhone = entry.clientPhone.trim().slice(0, 30);
  const serviceName = (entry.services[0] ?? '').trim().slice(0, 120);
  const comment = entry.comment.trim().slice(0, 500);
  const startsAt = new Date(entry.startsAtIso);
  if (Number.isNaN(startsAt.getTime())) {
    redirect(withQuery(backTo, { error: 'invalid_datetime' }));
  }
  const durationMin = entry.durationMin;
  const price = entry.price;

  const { rows: existingRows } = await query<{ id: string; cancelled_at: Date | null }>(
    'select id, cancelled_at from appointments where dikidi_id = $1',
    [dikidiId],
  );

  const existing = existingRows[0];

  if (existing && !existing.cancelled_at) {
    redirect(`/admin/appointments/${existing.id}`);
  }

  // Связанная строка уже отменена: воскрешать её молча нельзя.
  if (existing) {
    redirect(withQuery(backTo, { error: 'dikidi_already_cancelled' }));
  }

  const { rows: serviceRows } = serviceName
    ? await query<{ id: string; name: string; price: string; duration_min: number }>(
        `select id, name, price, duration_min from services
          where is_active = true and lower(name) = lower($1)
          limit 1`,
        [serviceName],
      )
    : { rows: [] as Array<{ id: string; name: string; price: string; duration_min: number }> };

  let insertedId: string;

  try {
    const { rows: inserted } = await query<{ id: string }>(
      `insert into appointments
         (client_name, client_phone, service_id, service_name, starts_at,
          duration_min, price, comment, source, dikidi_id, sync_status, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'dikidi', $9, 'synced', $10)
       returning id`,
      [
        clientName || 'Клиент DIKIDI',
        clientPhone,
        serviceRows[0]?.id ?? null,
        serviceName || 'Услуга DIKIDI',
        startsAt,
        Number.isFinite(durationMin) && durationMin > 0 ? Math.round(durationMin) : 30,
        Number.isFinite(price) && price > 0 ? price : 0,
        comment,
        dikidiId,
        user.id,
      ],
    );    insertedId = inserted[0].id;

    if (serviceRows[0]) {
      await query(
        `insert into appointment_services (appointment_id, service_id, service_name, price, duration_min)
         values ($1, $2, $3, $4, $5)`,
        [insertedId, Number(serviceRows[0].id), serviceRows[0].name, Number(serviceRows[0].price), serviceRows[0].duration_min],
      );
    }

  } catch (error) {
    // Параллельный клик по той же записи: dikidi_id уникален — открываем уже созданную строку.
    if ((error as { code?: string }).code === '23505') {
      const { rows: again } = await query<{ id: string }>(
        'select id from appointments where dikidi_id = $1',
        [dikidiId],
      );

      if (again[0]) {
        redirect(`/admin/appointments/${again[0].id}`);
      }
    }

    throw error;
  }

  revalidatePath('/admin');
  revalidatePath('/admin/schedule');

  redirect(`/admin/appointments/${insertedId}`);
}

/**
 * Правка записи из админки.
 *
 * Без галочки правка остаётся в БД. С галочкой:
 * - у записи уже есть `dikidi_id` — DIKIDI обновляется той же записью (`master-records-update`);
 * - `dikidi_id` нет — запись создаётся в DIKIDI, id сохраняется в БД (повторная отправка).
 * Перед отправкой проверяется график мастера: вне окна запись остаётся локальной с причиной.
 */
/**
 * Ручной тик со страницы «Напоминания». Тот же код, что у внешнего планировщика:
 * кнопка полезна, когда cron молчит или после починки нужен догоняющий прогон.
 */
export async function runRemindersNow(): Promise<void> {
  await requireUser();

  try {
    await runDispatch({ source: 'admin' });
  } catch (error) {
    console.error(
      '[admin] ручной тик напоминаний упал:',
      error instanceof Error ? error.message : String(error),
    );
  }

  revalidatePath('/admin/reminders');
}

/** Возвращает пропущенное/упавшее напоминание в очередь и сразу прогоняет тик. */
export async function resendReminder(formData: FormData): Promise<void> {
  await requireUser();

  const id = String(formData.get('reminderId') ?? '').trim();
  if (!/^\d{1,20}$/.test(id)) {
    redirect('/admin/reminders?error=invalid_id');
  }

  const reset = await resetReminder(id);
  if (!reset) {
    redirect('/admin/reminders?error=not_reset');
  }

  try {
    await runDispatch({ source: 'admin' });
  } catch (error) {
    console.error(
      '[admin] переотправка напоминания упала:',
      error instanceof Error ? error.message : String(error),
    );
  }

  revalidatePath('/admin/reminders');
  redirect('/admin/reminders?resent=1');
}

export async function updateAppointment(formData: FormData): Promise<void> {
  await requireUser();

  const id = Number(formData.get('appointmentId') ?? 0);
  const clientName = String(formData.get('clientName') ?? '').trim();
  const clientPhone = String(formData.get('clientPhone') ?? '').trim();
  const serviceIds = formData
    .getAll('serviceIds')
    .map((v) => String(v).trim())
    .filter(Boolean)
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter((v) => /^\d+$/.test(v));
  if (serviceIds.length === 0) {
    const sid = String(formData.get('serviceId') ?? '').trim();
    if (sid) serviceIds.push(sid);
  }
  const date = String(formData.get('date') ?? '').trim();
  const time = String(formData.get('time') ?? '').trim();
  const comment = String(formData.get('comment') ?? '').trim();
  const syncToDikidi = formData.get('syncToDikidi') === 'on';
  const editPath = `/admin/appointments/${id}`;

  if (!Number.isFinite(id) || id <= 0) {
    redirect('/admin/new?error=invalid_id');
  }
  if (clientName.length < 2 || clientName.length > 80) {
    redirect(`${editPath}?error=invalid_name`);
  }
  if (!PHONE_PATTERN.test(clientPhone)) {
    redirect(`${editPath}?error=invalid_phone`);
  }
  if (comment.length > 500) {
    redirect(`${editPath}?error=comment_too_long`);
  }
  if (!DATE_PATTERN.test(date) || !TIME_PATTERN.test(time)) {
    redirect(`${editPath}?error=invalid_datetime`);
  }

  const startsAt = toBelarusDate(date, time);
  if (!startsAt) {
    redirect(`${editPath}?error=invalid_datetime`);
  }

  const { rows: serviceRows } = await query<{
    id: string;
    name: string;
    price: string;
    duration_min: number;
    dikidi_service_id: string | null;
  }>(
    `select id, name, price, duration_min, dikidi_service_id
       from services
      where id = any($1::bigint[]) and is_active = true`,
    [serviceIds.map(Number)],
  );

  if (serviceRows.length === 0 || serviceRows.length !== serviceIds.length) {
    redirect(`${editPath}?error=invalid_service`);
  }

  const totalDuration = serviceRows.reduce((sum, s) => sum + s.duration_min, 0);
  const totalPrice = serviceRows.reduce((sum, s) => sum + Number(s.price), 0);
  const serviceName = serviceRows.map((s) => s.name).join(' + ');
  const primaryServiceId = Number(serviceRows[0].id);
  const primaryDikidiServiceId = serviceRows[0].dikidi_service_id;

  const { rows: currentRows } = await query<StoredAppointment>(
    `select id, client_name, client_phone, service_id, starts_at, dikidi_id, sync_status
       from appointments
      where id = $1 and source in ('admin', 'online', 'ai') and cancelled_at is null`,
    [id],
  );

  const current = currentRows[0];
  if (!current) {
    redirect('/admin/new?error=not_found');
  }

  const endAt = new Date(startsAt.getTime() + totalDuration * 60_000);
  const updated = await withTransaction(async (client) => {
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [
      `zaiko-booking:${date}`,
    ]);

    const { rows: conflicts } = await client.query(
      `select 1 from appointments
        where id <> $3 and cancelled_at is null
          and starts_at < $2
          and starts_at + (duration_min * interval '1 minute') > $1
        limit 1`,
      [startsAt, endAt, id],
    );
    if (conflicts.length > 0) return false;

    await client.query(
      `update appointments
          set client_name = $2,
              client_phone = $3,
              service_id = $4,
              service_name = $5,
              starts_at = $6,
              duration_min = $7,
              price = $8,
              comment = $9,
              updated_at = now()
        where id = $1`,
      [
        id,
        clientName,
        clientPhone,
        primaryServiceId,
        serviceName,
        startsAt,
        totalDuration,
        totalPrice,
        comment,
      ],
    );

    // Обновляем детализацию услуг в той же транзакции.
    await client.query(`delete from appointment_services where appointment_id = $1`, [id]);
    for (const s of serviceRows) {
      await client.query(
        `insert into appointment_services (appointment_id, service_id, service_name, price, duration_min)
         values ($1, $2, $3, $4, $5)`,
        [id, Number(s.id), s.name, Number(s.price), s.duration_min],
      );
    }

    return true;
  });

  if (!updated) {
    redirect(`${editPath}?error=slot_conflict`);
  }

  if (!syncToDikidi) {
    revalidatePath('/admin');
    revalidatePath('/admin/schedule');
    redirect(`/admin/new?updated=${id}&sync=local`);
  }

  const availability = await checkDikidiSlot({
    dateKey: belarusDateKey(startsAt),
    startsAt,
    durationMin: totalDuration,
    ignoreDikidiId: current.dikidi_id,
  });

  if (availability.verdict === 'blocked') {
    // Если запись уже была в DIKIDI, там осталась старая версия — это честно показываем как
    // ошибку синхронизации, а не как «локальную запись».
    const blockedReason = current.dikidi_id
      ? `${availability.reason} В DIKIDI осталась прежняя версия записи — исправьте время и сохраните с галочкой ещё раз.`
      : availability.reason;

    await query(
      `update appointments set sync_status = $3, sync_error = $2 where id = $1`,
      [id, blockedReason.slice(0, 500), current.dikidi_id ? 'failed' : 'local'],
    );

    revalidatePath('/admin');
    revalidatePath('/admin/schedule');
    redirect(`/admin/new?updated=${id}&sync=${current.dikidi_id ? 'failed' : 'blocked'}`);
  }

  const sendResult = await sendAppointmentToDikidi({
    clientName,
    clientPhone,
    serviceName: serviceName,
    dikidiServiceId: primaryDikidiServiceId,
    startsAt,
    durationMin: totalDuration,
    price: totalPrice,
    comment,
    dikidiId: current.dikidi_id,
  });

  if (sendResult.status === 'synced') {
    await query(
      `update appointments
          set sync_status = 'synced', sync_error = null, dikidi_id = $2
        where id = $1`,
      [id, sendResult.dikidiId],
    );
  } else {
    await query(
      `update appointments set sync_status = 'failed', sync_error = $2 where id = $1`,
      [id, sendResult.error.slice(0, 500)],
    );
  }

  revalidatePath('/admin');
  revalidatePath('/admin/schedule');

  redirect(`/admin/new?updated=${id}&sync=${sendResult.status === 'synced' ? 'synced' : 'failed'}`);
}

/**
 * Решение мастера по заявке из AI-чата, если он не в Telegram.
 *
 * Подтверждение снимает флаг `pending`; отклонение мягко отменяет запись и
 * освобождает время. Повторное нажатие безопасно: обе операции условны по
 * `ai_confirmation = 'pending'`, поэтому «уже обработано» вместо ошибки.
 */
export async function decideAiBooking(formData: FormData): Promise<void> {
  await requireUser();

  const appointmentId = Number(String(formData.get('appointmentId') ?? ''));
  const decision = String(formData.get('decision') ?? '');
  const backTo = safeBackTo(String(formData.get('backTo') ?? ''), '/admin/schedule');

  if (!Number.isFinite(appointmentId) || appointmentId <= 0) {
    redirect(withQuery(backTo, { error: 'invalid_id' }));
  }
  if (decision !== 'confirm' && decision !== 'decline') {
    redirect(withQuery(backTo, { error: 'invalid_decision' }));
  }

  if (decision === 'confirm') {
    await query(
      `update appointments
          set ai_confirmation = 'confirmed', updated_at = now()
        where id = $1 and ai_confirmation = 'pending'`,
      [appointmentId],
    );
  } else {
    await query(
      `update appointments
          set ai_confirmation = 'declined', cancelled_at = now(),
              cancelled_source = 'master', updated_at = now()
        where id = $1 and ai_confirmation = 'pending' and cancelled_at is null`,
      [appointmentId],
    );
  }

  revalidatePath('/admin/schedule');
  revalidatePath('/admin/reminders');

  redirect(withQuery(backTo, { ai: decision === 'confirm' ? 'confirmed' : 'declined' }));
}
