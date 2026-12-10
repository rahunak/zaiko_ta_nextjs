import { createHash, randomBytes } from 'node:crypto';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { query } from '@/lib/db';

export const SESSION_COOKIE = 'zaiko_admin_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type AdminUser = {
  id: number;
  login: string;
};

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Удаляет все сессии пользователя (все устройства). Возвращает число строк.
 *
 * Используется ротацией при входе и кнопкой «Выйти везде»: токен, выданный
 * раньше, перестаёт работать сразу, а не через 7 дней.
 */
export async function revokeAllSessions(userId: number): Promise<number> {
  const { rowCount } = await query('delete from admin_sessions where user_id = $1', [userId]);
  return rowCount ?? 0;
}

/**
 * Создаёт серверную сессию в БД и ставит httpOnly-cookie.
 *
 * При входе (`revokeOtherDevices`) сначала гасятся прежние сессии пользователя:
 * новый токен не сосуществует со старым, поэтому украденная cookie умирает на
 * следующем входе владельца. Вход на нескольких устройствах тогда требует
 * повторного входа на первом — это осознанный выбор в пользу ротации.
 */
export async function createSession(
  userId: number,
  options: {
    revokeOtherDevices?: boolean;
    /** Браузер из заголовка: строка «Активные сессии» показывает устройство. */
    userAgent?: string | null;
    /** Хэш IP (lib/ip.ts): сам адрес не хранится. */
    ipHash?: string | null;
  } = {},
): Promise<void> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  await query('delete from admin_sessions where expires_at < now()');
  if (options.revokeOtherDevices) {
    await revokeAllSessions(userId);
  }
  await query(
    `insert into admin_sessions (user_id, token_hash, expires_at, user_agent, ip_hash)
     values ($1, $2, $3, $4, $5)`,
    [
      userId,
      hashToken(token),
      expiresAt,
      options.userAgent ? options.userAgent.slice(0, 200) : null,
      options.ipHash ?? null,
    ],
  );

  const cookieStore = await cookies();
  cookieStore.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    expires: expiresAt,
  });
}

/** Возвращает администратора по cookie или null, если сессии нет/истекла. */
export async function getCurrentUser(): Promise<AdminUser | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE)?.value;

  if (!token) {
    return null;
  }

  const { rows } = await query<{ id: string; login: string }>(
    `select u.id, u.login
       from admin_sessions s
       join admin_users u on u.id = s.user_id
      where s.token_hash = $1 and s.expires_at > now()`,
    [hashToken(token)],
  );

  const user = rows[0];
  return user ? { id: Number(user.id), login: user.login } : null;
}

/** Удаляет текущую сессию из БД и сбрасывает cookie. Вызывать только в Server Function. */
export async function destroySession(): Promise<void> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE)?.value;

  if (token) {
    await query('delete from admin_sessions where token_hash = $1', [
      hashToken(token),
    ]);
  }

  cookieStore.delete(SESSION_COOKIE);
}

export type ActiveSession = {
  id: number;
  createdAt: Date;
  expiresAt: Date;
  userAgent: string | null;
  ipHash: string | null;
};

/** Активные (не истёкшие) сессии администратора для страницы «Сессии». */
export async function listActiveSessions(userId: number): Promise<ActiveSession[]> {
  const { rows } = await query<{
    id: string;
    created_at: Date;
    expires_at: Date;
    user_agent: string | null;
    ip_hash: string | null;
  }>(
    `select id, created_at, expires_at, user_agent, ip_hash
       from admin_sessions
      where user_id = $1 and expires_at > now()
      order by created_at desc`,
    [userId],
  );

  return rows.map((row) => ({
    id: Number(row.id),
    createdAt: new Date(row.created_at),
    expiresAt: new Date(row.expires_at),
    userAgent: row.user_agent,
    ipHash: row.ip_hash,
  }));
}

/**
 * Точечный отзыв: `where user_id` обязателен, иначе чужой id из формы снял бы
 * сессию другого администратора (IDOR).
 */
export async function revokeSessionById(userId: number, sessionId: number): Promise<boolean> {
  const { rowCount } = await query(
    'delete from admin_sessions where id = $1 and user_id = $2',
    [sessionId, userId],
  );
  return (rowCount ?? 0) > 0;
}

/** id сессии текущей cookie — чтобы страница отметила «это устройство». */
export async function getCurrentSessionId(): Promise<number | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE)?.value;
  if (!token) {
    return null;
  }

  const { rows } = await query<{ id: string }>(
    'select id from admin_sessions where token_hash = $1 and expires_at > now()',
    [hashToken(token)],
  );
  return rows[0] ? Number(rows[0].id) : null;
}

/** Защита страниц /admin: без активной сессии — редирект на форму входа. */
export async function requireUser(): Promise<AdminUser> {
  const user = await getCurrentUser();

  if (!user) {
    redirect('/admin/login');
  }

  return user;
}
