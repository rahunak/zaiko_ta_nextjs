import type { NextConfig } from "next";

/**
 * Security headers (находка 4 пентеста 2026-12-10).
 *
 * CSP пока в режиме Report-Only: Next.js вставляет inline-скрипты гидратации, и
 * жёсткая политика без nonce сломала бы страницу. Отчёты собираются, а перевод в
 * боевой режим — отдельный шаг с nonce.
 *
 * `frame-ancestors 'self'` и X-Frame-Options закрывают кликджекинг админки:
 * встроить /admin в чужой iframe больше нельзя, свой домен остаётся разрешённым.
 */

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy-Report-Only", value: CONTENT_SECURITY_POLICY },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const nextConfig: NextConfig = {
  async headers() {
    // Служебные файлы (favicon с хешем Turbopack и шрифты из /_next/static/media)
    // Google сканирует как отдельные URL и держит в отчёте «Просканирована,
    // но пока не проиндексирована». В поиске они не нужны: файлы остаются
    // доступны браузеру и Googlebot для рендеринга, но не индексируются.
    const noindex = [{ key: "X-Robots-Tag", value: "noindex" }];
    return [
      { source: "/:path*", headers: securityHeaders },
      { source: "/favicon.ico", headers: noindex },
      { source: "/_next/static/media/:path*", headers: noindex },
    ];
  },
};

export default nextConfig;
