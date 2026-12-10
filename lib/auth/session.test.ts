/**
 * Отзыв сессий админки (`revokeAllSessions`) на настоящей схеме.
 *
 * Регрессия 2026-12-10 (находка 5 пентеста): сессия жила 7 дней и не отзывалась,
 * поэтому «Выйти везде» и ротация токена при входе должны гасить все строки
 * пользователя — и только его, чужие сессии остаются.
 *
 * Боевую БД тест не трогает: без локального `BOOKING_TEST_DATABASE_URL` он
 * пропускается.
 *
 * Запуск:
 *   createdb -h 127.0.0.1 -p 5434 -U zaiko zaiko_booking_test
 *   BOOKING_TEST_DATABASE_URL='postgres://zaiko:zaiko_dev_password@127.0.0.1:5434/zaiko_booking_test' \
 *     bun test lib/auth/session.test.ts
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';

const TEST_URL = process.env.BOOKING_TEST_DATABASE_URL ?? '';

/** Только локальная БД: случайно переданный прод-URL должен пропускать, а не писать. */
function isLocalDatabaseUrl(raw: string): boolean {
  try {
    const { hostname } = new URL(raw);
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  } catch {
    return false;
  }
}

const HAS_LOCAL_DB = isLocalDatabaseUrl(TEST_URL);

// `lib/db` читает DATABASE_URL при импорте, поэтому env ставится до импорта модуля.
if (HAS_LOCAL_DB) {
  process.env.DATABASE_URL = TEST_URL;
}

const session = HAS_LOCAL_DB ? await import('./session') : null;

const LOGIN_OWNER = 'session-test-owner';
const LOGIN_OTHER = 'session-test-other';

describe.skipIf(!HAS_LOCAL_DB)('сессии админки', () => {
  const admin = new Client({ connectionString: TEST_URL });
  let ownerId = 0;
  let otherId = 0;

  async function insertUser(login: string): Promise<number> {
    const { rows } = await admin.query<{ id: string }>(
      `insert into admin_users (login, password_hash)
       values ($1, 'scrypt:test:test')
       on conflict (login) do update set password_hash = excluded.password_hash
       returning id`,
      [login],
    );
    return Number(rows[0].id);
  }

  async function insertSession(userId: number, hash: string): Promise<void> {
    await admin.query(
      `insert into admin_sessions (user_id, token_hash, expires_at)
       values ($1, $2, now() + interval '7 days')`,
      [userId, hash],
    );
  }

  beforeAll(async () => {
    await admin.connect();

    const schemaPath = fileURLToPath(new URL('../../db/schema.sql', import.meta.url));
    await admin.query(readFileSync(schemaPath, 'utf8'));

    await admin.query('delete from admin_users where login in ($1, $2)', [
      LOGIN_OWNER,
      LOGIN_OTHER,
    ]);

    ownerId = await insertUser(LOGIN_OWNER);
    otherId = await insertUser(LOGIN_OTHER);

    await insertSession(ownerId, 'session-test-owner-1');
    await insertSession(ownerId, 'session-test-owner-2');
    await insertSession(otherId, 'session-test-other-1');
  });

  afterAll(async () => {
    // Каскад снесёт и сессии; шаблон покрывает пользователей из отдельных тестов.
    await admin.query("delete from admin_users where login like 'session-test-%'");
    await admin.end();
  });

  it('гасит все сессии пользователя и возвращает их число', async () => {
    const revoked = await session!.revokeAllSessions(ownerId);
    expect(revoked).toBe(2);

    const { rows } = await admin.query<{ count: string }>(
      'select count(*)::text as count from admin_sessions where user_id = $1',
      [ownerId],
    );
    expect(rows[0].count).toBe('0');
  });

  it('не трогает сессии другого администратора', async () => {
    await insertSession(ownerId, 'session-test-owner-3');
    await session!.revokeAllSessions(ownerId);

    const { rows } = await admin.query<{ count: string }>(
      'select count(*)::text as count from admin_sessions where user_id = $1',
      [otherId],
    );
    expect(rows[0].count).toBe('1');
  });

  it('повторный отзыв безопасен и возвращает 0', async () => {
    expect(await session!.revokeAllSessions(ownerId)).toBe(0);
  });

  it('показывает только активные сессии пользователя', async () => {
    const userId = await insertUser('session-test-list');
    await insertSession(userId, 'session-test-list-1');
    await insertSession(userId, 'session-test-list-2');
    await admin.query(
      `insert into admin_sessions (user_id, token_hash, expires_at)
       values ($1, 'session-test-list-expired', now() - interval '1 minute')`,
      [userId],
    );

    const sessions = await session!.listActiveSessions(userId);
    expect(sessions.length).toBe(2);
    expect(sessions.every((row) => row.expiresAt.getTime() > Date.now())).toBe(true);
  });

  it('точечный отзыв не даёт снять чужую сессию (IDOR)', async () => {
    const userId = await insertUser('session-test-idor');
    const otherId = await insertUser('session-test-idor-other');
    await insertSession(userId, 'session-test-list-3');
    await insertSession(otherId, 'session-test-list-other-2');

    const { rows: foreignRows } = await admin.query<{ id: string }>(
      'select id from admin_sessions where user_id = $1',
      [otherId],
    );
    const foreignId = Number(foreignRows[0].id);

    expect(await session!.revokeSessionById(userId, foreignId)).toBe(false);

    const { rows: stillThere } = await admin.query<{ count: string }>(
      'select count(*)::text as count from admin_sessions where id = $1',
      [foreignId],
    );
    expect(stillThere[0].count).toBe('1');
  });

  it('точечный отзыв гасит свою сессию и оставляет остальные', async () => {
    const userId = await insertUser('session-test-revoke');
    await insertSession(userId, 'session-test-revoke-1');
    await insertSession(userId, 'session-test-revoke-2');

    const sessions = await session!.listActiveSessions(userId);
    const target = sessions[0].id;

    expect(await session!.revokeSessionById(userId, target)).toBe(true);

    const left = await session!.listActiveSessions(userId);
    expect(left.length).toBe(1);
    expect(left[0].id).not.toBe(target);
  });
});
