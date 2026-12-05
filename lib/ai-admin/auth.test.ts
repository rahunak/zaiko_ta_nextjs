import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import {
  AI_ADMIN_RATE_LIMIT,
  AI_ADMIN_RATE_WINDOW_MS,
  checkRateLimit,
  isAuthorized,
  isAiAdminConfigured,
  resetRateLimit,
} from './auth';

const TOKEN = 'test-ai-admin-token';

function request(authorization?: string): Request {
  return new Request('https://zaiko.by/api/ai-admin/slots', {
    headers: authorization ? { authorization } : {},
  });
}

describe('isAuthorized', () => {
  beforeEach(() => {
    process.env.AI_ADMIN_TOKEN = TOKEN;
    resetRateLimit();
  });

  afterEach(() => {
    delete process.env.AI_ADMIN_TOKEN;
  });

  it('пускает с верным bearer-токеном', () => {
    expect(isAiAdminConfigured()).toBe(true);
    expect(isAuthorized(request(`Bearer ${TOKEN}`))).toBe(true);
    expect(isAuthorized(request(`bearer ${TOKEN}`))).toBe(true);
  });

  it('отбивает чужой, пустой и отсутствующий токен', () => {
    expect(isAuthorized(request('Bearer wrong-token'))).toBe(false);
    expect(isAuthorized(request(`Basic ${TOKEN}`))).toBe(false);
    expect(isAuthorized(request())).toBe(false);
  });

  it('без AI_ADMIN_TOKEN не пускает никого', () => {
    delete process.env.AI_ADMIN_TOKEN;
    expect(isAiAdminConfigured()).toBe(false);
    expect(isAuthorized(request(`Bearer ${TOKEN}`))).toBe(false);
  });
});

describe('checkRateLimit', () => {
  beforeEach(() => resetRateLimit());

  it('пропускает лимит и блокирует следующий запрос', () => {
    for (let index = 0; index < AI_ADMIN_RATE_LIMIT; index += 1) {
      expect(checkRateLimit('token', 1_000).allowed).toBe(true);
    }

    const blocked = checkRateLimit('token', 1_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBe(AI_ADMIN_RATE_WINDOW_MS / 1000);
  });

  it('сбрасывает счётчик после окна', () => {
    for (let index = 0; index < AI_ADMIN_RATE_LIMIT; index += 1) {
      checkRateLimit('token', 1_000);
    }

    expect(checkRateLimit('token', 1_000 + AI_ADMIN_RATE_WINDOW_MS + 1).allowed).toBe(true);
  });

  it('считает ключи раздельно', () => {
    for (let index = 0; index < AI_ADMIN_RATE_LIMIT; index += 1) {
      checkRateLimit('token-a', 1_000);
    }

    expect(checkRateLimit('token-b', 1_000).allowed).toBe(true);
  });
});
