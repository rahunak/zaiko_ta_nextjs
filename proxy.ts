import { NextRequest, NextResponse } from 'next/server';

/**
 * CSP с одноразовым nonce на каждый запрос (находка F6 аудита 2026-12-27).
 *
 * Next.js сам подставляет nonce в свои inline-скрипты гидратации и в `<Script>`
 * с пропом `nonce`. `'strict-dynamic'` разрешает скрипты, которые загружают уже
 * доверенные бандлы (gtag.js, tag.js Метрики, embed.js чата). В dev остаётся
 * `'unsafe-eval'` — React использует eval для отладочных стеков.
 *
 * `style-src 'unsafe-inline'` остаётся: компоненты активно используют style-атрибуты.
 * Все страницы с nonce рендерятся динамически — это цена строгого CSP.
 */
function buildCsp(nonce: string): string {
  const isDev = process.env.NODE_ENV === 'development';

  // character.html — статический iframe: его inline-скрипты разрешены по хешам
  // (sha256), а не nonce. Если код в character.html меняется — обновить хеши.
  const characterHashes = [
    "'sha256-At+xveljs/iJRR609pakeJGmSASkph4IJgwQgSGV0nI='",
    "'sha256-xmkEBLYjlKAPOGWaskHpAPzrQlpYbnEgIXPn4xT2uMY='",
  ].join(' ');

  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' ${characterHashes} https://www.googletagmanager.com https://mc.yandex.ru https://chat.zaiko.by${isDev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "img-src 'self' data: https:",
    "font-src 'self' data: https://fonts.gstatic.com",
    "connect-src 'self' https://www.google-analytics.com https://*.google-analytics.com https://analytics.google.com https://*.analytics.google.com https://stats.g.doubleclick.net https://www.google.com https://mc.yandex.ru https://mc.yandex.com https://chat.zaiko.by wss://chat.zaiko.by",
    "frame-src 'self' https://mc.yandex.ru https://mc.yandex.com https://chat.zaiko.by",
    "frame-ancestors 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    'upgrade-insecure-requests',
  ].join('; ');
}

export function proxy(request: NextRequest): NextResponse {
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const csp = buildCsp(nonce);

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  matcher: [
    {
      source: '/((?!api|_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
