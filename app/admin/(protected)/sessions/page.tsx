import {
  getCurrentSessionId,
  listActiveSessions,
  requireUser,
  type ActiveSession,
} from '@/lib/auth/session';
import { revokeSessionAction } from './actions';

/**
 * Активные входы в админку.
 *
 * Token hash в БД, поэтому показать можно только устройство и даты входа — этого
 * достаточно, чтобы узнать «чужой» вход и снять его, не разлогинивая себя.
 */

const DATE_FORMAT = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Minsk',
  dateStyle: 'short',
  timeStyle: 'short',
});

/** Короткая подпись из User-Agent: браузер и ОС без версий и лишнего шума. */
function deviceLabel(userAgent: string | null): string {
  if (!userAgent) {
    return 'устройство не определено';
  }

  const browser = /YaBrowser/i.test(userAgent)
    ? 'Yandex Browser'
    : /Edg\//i.test(userAgent)
      ? 'Edge'
      : /OPR\//i.test(userAgent)
        ? 'Opera'
        : /Firefox\//i.test(userAgent)
          ? 'Firefox'
          : /Chrome\//i.test(userAgent)
            ? 'Chrome'
            : /Safari\//i.test(userAgent)
              ? 'Safari'
              : 'браузер';

  const platform = /iPhone|iPad|iPod/i.test(userAgent)
    ? 'iOS'
    : /Android/i.test(userAgent)
      ? 'Android'
      : /Windows/i.test(userAgent)
        ? 'Windows'
        : /Mac OS X/i.test(userAgent)
          ? 'macOS'
          : /Linux/i.test(userAgent)
            ? 'Linux'
            : '';

  return platform ? `${browser} · ${platform}` : browser;
}

function SessionRow({ session, current }: { session: ActiveSession; current: boolean }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1 break-words text-sm">
        <p className="text-charcoal">
          {deviceLabel(session.userAgent)}
          {current ? (
            <span className="ml-2 whitespace-nowrap rounded-full bg-rose-light px-2 py-0.5 text-xs text-rose-dark">
              это устройство
            </span>
          ) : null}
        </p>
        <p className="mt-0.5 text-xs text-muted">
          вход {DATE_FORMAT.format(session.createdAt)} · действует до{' '}
          {DATE_FORMAT.format(session.expiresAt)}
        </p>
      </div>

      {current ? (
        <span className="text-xs text-muted">снимается кнопкой «Выйти»</span>
      ) : (
        <form action={revokeSessionAction}>
          <input type="hidden" name="sessionId" value={String(session.id)} />
          <button
            type="submit"
            className="min-h-9 rounded-lg border border-border bg-cream/40 px-3 py-1.5 text-xs text-muted transition hover:border-rose hover:bg-cream hover:text-rose-dark"
          >
            Отозвать
          </button>
        </form>
      )}
    </li>
  );
}

export default async function SessionsPage({
  searchParams,
}: {
  searchParams: Promise<{ revoked?: string; error?: string }>;
}) {
  const user = await requireUser();
  const params = await searchParams;
  const [sessions, currentId] = await Promise.all([
    listActiveSessions(user.id),
    getCurrentSessionId(),
  ]);

  return (
    <div className="space-y-5">
      <div>
        <h1 className="font-display text-2xl">Сессии</h1>
        <p className="mt-1 text-sm text-muted">
          Все активные входы в админку этого логина. Отзыв завершает сессию на устройстве
          сразу — на нём потребуется войти заново. «Выйти везде» в шапке снимает все, включая
          текущую.
        </p>
      </div>

      {params.revoked ? (
        <p className="rounded-lg border border-border bg-white px-4 py-3 text-sm">
          Сессия отозвана.
        </p>
      ) : null}
      {params.error ? (
        <p
          role="alert"
          className="rounded-lg border border-gold-light bg-gold-light px-4 py-3 text-sm text-gold"
        >
          {params.error === 'not_found'
            ? 'Сессия уже завершена или не найдена.'
            : 'Не удалось выполнить действие.'}
        </p>
      ) : null}

      <section className="rounded-2xl border border-border bg-white p-4 shadow-sm sm:p-5">
        {sessions.length === 0 ? (
          <p className="text-sm text-muted">Активных сессий нет.</p>
        ) : (
          <ul className="divide-y divide-border">
            {sessions.map((session) => (
              <SessionRow
                key={session.id}
                session={session}
                current={session.id === currentId}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
