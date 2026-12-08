import { NextResponse } from 'next/server';

/**
 * Прокси AI-чата (режим B, спека 2026-12-08).
 *
 * Браузер разговаривает только с zaiko.by: виджет зовёт `/api/web/chat` своего домена, а
 * этот роут перекладывает запрос в модуль (`AI_ADMIN_URL`). Так cookie сессии остаётся
 * first-party, нет CORS, и падение модуля не роняет страницу сайта.
 *
 * Пробрасывается то, без чего чат ломается молча: `cookie` (иначе на каждое сообщение
 * новая сессия), `user-agent`, `origin` (allowlist модуля) и реальный IP клиентки.
 *
 * IP идёт своим заголовком, а не `x-forwarded-for`: Vercel перезаписывает его адресом
 * подключения к модулю, то есть egress-IP этого сайта, и лимит 60 сообщений / 10 минут
 * стал бы общим на всех посетительниц. Модуль верит заголовку только вместе с секретом
 * `AI_ADMIN_PROXY_TOKEN`.
 */

const PROXY_TIMEOUT_MS = 15_000;

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
/** У модуля бюджет 10 с; прокси обязан пережить его ответ. */
export const maxDuration = 30;

function moduleUrl(): string | null {
  const value = process.env.AI_ADMIN_URL?.trim();
  return value ? value.replace(/\/+$/, '') : null;
}

/** Origin, который модуль проверит по allowlist. */
function requestOrigin(request: Request): string {
  return request.headers.get('origin') ?? process.env.APP_URL ?? 'https://zaiko.by';
}

/** Первый хоп — адрес браузера, его и передаём модулю. */
function clientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  return forwarded?.split(',')[0]?.trim() ?? '';
}

async function forward(request: Request): Promise<Response> {
  const base = moduleUrl();
  if (!base) {
    // Без адреса модуля страница сайта должна остаться рабочей: виджет покажет ошибку.
    return NextResponse.json({ error: 'ai_admin_not_configured' }, { status: 503 });
  }

  const url = new URL(request.url);
  const isPost = request.method === 'POST';

  const headers: Record<string, string> = {
    cookie: request.headers.get('cookie') ?? '',
    'user-agent': request.headers.get('user-agent') ?? '',
    origin: requestOrigin(request),
    'x-web-client-ip': clientIp(request),
  };

  const proxyToken = process.env.AI_ADMIN_PROXY_TOKEN?.trim();
  if (proxyToken) {
    headers['x-web-proxy-token'] = proxyToken;
  }
  if (isPost) {
    headers['content-type'] = 'application/json';
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${base}/api/web/chat${url.search}`, {
      method: request.method,
      cache: 'no-store',
      headers,
      body: isPost ? await request.text() : undefined,
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });
  } catch {
    return NextResponse.json({ error: 'chat_unavailable' }, { status: 503 });
  }

  const response = new NextResponse(await upstream.text(), { status: upstream.status });
  // `set-cookie` — сессия диалога, `retry-after` — правда о лимите для виджета.
  for (const name of ['set-cookie', 'retry-after', 'content-type']) {
    const value = upstream.headers.get(name);
    if (value) {
      response.headers.set(name, value);
    }
  }
  // История диалога персональная: ни CDN, ни браузер кэшировать её не должны.
  response.headers.set('cache-control', 'no-store');
  return response;
}

export const GET = forward;
export const POST = forward;
