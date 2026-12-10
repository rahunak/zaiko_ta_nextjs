# 2026-12-10 — закрытие находок §3–§6 пентеста

Полный отчёт — `JTBD_llm_module/docs/security/PENTEST_2026-12-10.md`.

## Что изменено

| Находка | Решение | Файлы |
| --- | --- | --- |
| Спам публичной записи и перебор `/api/availability` | Redis-лимит: `/book` 5 записей/час с IP, `/api/availability` 60/10 мин; ключ — хэш IP с солью, окно `INCR`+`PEXPIRE` в Lua (атомарно, одно на все инстансы) | `lib/rate-limit/redis.ts`, `app/book/actions.ts`, `app/api/availability/route.ts` |
| Нет security-заголовков | CSP (Report-Only), `nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy`, `Permissions-Policy` | `next.config.ts` |
| Перебор входа в админку | То же Redis-окно на `/admin/login`: 5 попыток/10 мин на IP | `app/admin/actions.ts` |
| Вебхук fail-open | Без `TELEGRAM_CLIENT_WEBHOOK_SECRET` → `503`, а не «пускаем всех» | `app/api/telegram/webhook/route.ts` |
| Запись из чата без подтверждения | Заявка `ai_confirmation='pending'` + Telegram-кнопки мастеру + кнопки в расписании админки | `db/schema.sql`, `lib/booking.ts`, `lib/telegram.ts`, `lib/notifications/booking.ts`, `app/api/booking/route.ts`, `app/api/telegram/webhook/route.ts`, `app/admin/actions.ts`, `app/admin/(protected)/schedule/page.tsx`, `lib/schedule.ts`, `lib/dikidi/types.ts` |

Без `REDIS_URL` лимиты работают по-старому (счётчик в памяти инстанса): форма и вход не
падают из-за недоступного кэша, но защита между инстансами не действует.

## Деплой (порядок важен)

1. **Схема**: `bun run db:init` — добавляет `appointments.ai_confirmation`. Без этого шага
   запись из чата упадёт на отсутствующей колонке (ошибка `42703`).
2. **Env на Vercel**:
   - `REDIS_URL` — обязателен, чтобы лимиты были общими (Upstash, Redis Cloud, свой);
   - `RATE_LIMIT_SALT` — по желанию;
   - `TELEGRAM_CLIENT_WEBHOOK_SECRET` — уже задан (иначе вебхук теперь отвечает 503);
   - `TELEGRAM_MASTER_BOT_TOKEN`, `TELEGRAM_MASTER_CHAT_ID` — нужны для кнопок
     подтверждения; без них заявка просто ждёт решения в админке.
3. **Деплой** и проверка:
   - `curl -sI https://zaiko.by | grep -i "content-security\|x-frame\|nosniff"` — заголовки есть;
   - 61 запрос к `/api/availability` → последний `429` с `retry-after`;
   - запись из чата → в БД `ai_confirmation='pending'` → в Telegram приходит заявка с
     кнопками → «Подтвердить» → `confirmed`; «Отклонить» → `declined` и `cancelled_at`.

## Проверено локально

- `bun run build` — успешно; eslint по изменённым файлам — чисто.
- Redis в контейнере: 60 × `200`, затем `429` и `retry-after: 599`; в Redis ключ
  `rl:availability:<hash>`, IP в открытом виде не хранится.
- Заявка из чата: создание → `pending`; callback от chat_id мастера → `confirmed`;
  чужой chat_id → `403` без изменения; «Отклонить» → `declined` + `cancelled_at`.
- Сервер без `TELEGRAM_CLIENT_WEBHOOK_SECRET` → `503` и без заголовка, и с произвольным.
- Заголовки отдаются локальным прод-сервером.

## Осталось

- Ротация сессии при входе и «выйти на всех устройствах».
- Перевод CSP из Report-Only в боевой режим (нужен nonce для inline-скриптов Next).
