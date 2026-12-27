import type { NextConfig } from "next";

/**
 * Security headers (находка 4 пентеста 2026-12-10; CSP обновлена 2026-12-27).
 *
 * CSP с nonce задаётся в `proxy.ts`: Next.js должен видеть её в заголовках
 * запроса, чтобы подставить nonce в свои inline-скрипты гидратации. Здесь
 * остаются статические заголовки для всех маршрутов, включая API.
 */

const securityHeaders = [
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
