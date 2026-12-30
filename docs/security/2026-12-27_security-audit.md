# 2026-12-27 — security audit zaiko.by (`zaiko_ta_nextjs`)

**Объект:** `zaiko_ta/zaiko_ta_nextjs` (сайт zaiko.by), коммит `811839b`.
**Формат:** статический аудит кода и зависимостей, без изменений кода и без активных проверок прода.
**Прод, прод-БД, `.env` и внешний модуль `JTBD_llm_module` не проверялись.**

## Итог

| ID | Важность | Находка | Статус |
|---|---|---|---|
| F1 | Critical/High | `next@16.3.2` с критическими и высокими CVE (26 уязвимостей в аудите, из них 6 critical) | исправлено 2026-12-27: `next` 16.5.3 |
| F2 | High | IDOR на `/book?booked=<id>`: чужие записи и `client_token` для напоминаний | исправлено 2026-12-27 |
| F3 | High | `/api/web/chat` отправляет все cookie (включая `zaiko_admin_session`) во внешний AI-модуль | исправлено 2026-12-27 |
| F4 | Medium | `/book` и `/api/availability` остаются без лимита при отсутствии/падении Redis; fallback в памяти не реализован | исправлено 2026-12-27 (проверить `REDIS_URL` в проде) |
| F5 | Medium | ПДн (имя, телефон, комментарий) попадают в URL при ошибке формы `/book` | исправлено 2026-12-27: черновик в `sessionStorage` |
| F6 | Medium | CSP в режиме Report-Only и с `unsafe-inline`/`unsafe-eval` | исправлено 2026-12-27 (`style-src 'unsafe-inline'` остаётся) |
| F7 | Low | Сравнение секретов cron/webhook через `!==`, текст внутренней ошибки в ответе cron | исправлено 2026-12-27 |
| F8 | Low | `backTo` в `decideAiBooking` не проходит `safeBackTo` | исправлено 2026-12-27 |
| F9 | Low | `RATE_LIMIT_SALT` по умолчанию `'zaiko'` | исправлено 2026-12-27 |
| F10 | Low | Гонки/слоты при ручной правке записи в админке, доверие скрытым полям DIKIDI-формы | исправлено 2026-12-27 |
| F11 | Low | Токен и cookies DIKIDI лежат в `dikidi_auth` в открытом виде | исправлено 2026-12-27: AES-256-GCM |

Проверено инструментами: `bun audit`, `pnpm audit --prod`, `semgrep --config=auto`, `semgrep --config=p/owasp-top-ten`, `graft map/ask/grep/callers`, `git ls-files`, ручной просмотр файлов.

---

## F1. Уязвимые зависимости: Next.js 16.3.2

**Где:** `package.json:18` — `"next": "16.3.2"`.

`bun audit`: **26 уязвимостей (6 critical, 4 high, 15 moderate, 1 low)**.
Основные по `next`:

- `GHSA-p293-qw3h-jr36` — critical: RCE на Windows-серверах (закрыто с 16.3.3);
- `GHSA-2xp9-vwfh-vxw4` — critical: RCE в Image Optimization с AVIF (закрыто с 16.3.3);
- `GHSA-vcvr-r3jv-pc5j` — critical: RCE в `next/og` ImageResponse (закрыто с 16.3.6);
- `GHSA-2464-fhr4-w9xw` — critical: RCE в Image Optimization со SVG (закрыто с 16.4.1);
- `GHSA-673q-mjm6-r5xr` — critical: RCE в `use cache` с typed arrays (закрыто с 16.4.1);
- `GHSA-cjq9-62q9-8jv4` — high: SSRF в Image Optimization (закрыто с 16.3.8);
- `GHSA-p3m5-59mp-jv5r` — high: DoS App Router через Server Actions (закрыто позже; смотри актуальный аудит);
- плюс moderate: cache poisoning SSG/ISR, утечки «use cache», SVG-байпас и др.

**Что реально применимо к сайту:** ОС проекта — Linux/Vercel, поэтому Windows-RCE не применим. В проекте есть `next/image` (`components/About.tsx`, `Contacts.tsx` и др.), Server Actions (`app/admin/actions.ts`, `app/book/actions.ts`) и нет `use cache`/`unstable_cache`/`next/og`. Даже с учётом этого остаются критичные Image Optimization и Server Actions DoS. Дев-зависимости (`eslint` → `cross-spawn`, `minimatch`, `semver`) в прод-бандл не попадают, но обновление зависимостей нужно.

**Рекомендация:** обновить `next` до актуальной 16.x (на дату отчёта `npm view next version` → **16.5.3**, минимум — версии из патчей CVE выше), затем повторить `bun audit`, `npx tsc --noEmit`, `bun run build`. Проверить, что `bun.lock` и `pnpm-lock.yaml` не расходятся после обновления (в репозитории лежат оба lock-файла).

**Сделано 2026-12-27:** `next` обновлён до `16.5.3` (`package.json`, `pnpm-lock.yaml`, `bun.lock`). `pnpm audit --prod` — «No known vulnerabilities found»; `npx tsc --noEmit` и `bun run build` проходят. В `bun audit` остались 7 уязвимостей только в dev-зависимостях (`eslint` → `cross-spawn`, `minimatch`, `semver`), в прод-бандл они не входят.

---

## F2. IDOR: `/book?booked=<id>` раскрывает чужие записи и токен напоминаний

**Где:**
- `app/book/page.tsx:82-100` — `booked` берётся из `?booked=` и запрашивается по `id` без привязки к пользователю;
- `app/book/page.tsx:150-173` — отдаёт услугу, дату, время, цену и ссылку `https://t.me/<bot>?start=<client_token>`;
- `app/book/actions.ts:195` — после записи редирект идёт на `?booked=<числовой id>`;
- `app/api/telegram/webhook/route.ts:243-246` — по `client_token` перезаписывает `client_chat_id` на чат того, кто первым откроет `/start`.

**Как эксплуатируется:** id записей — `bigserial`, перебираются подряд. Запрос `GET /book?booked=123` без авторизации показывает детали записи и, если клиент ещё не привязал Telegram, отдаёт `client_token`. С этим токеном можно открыть бота и привязать свой чат; вебхук перезапишет `client_chat_id` и напоминание (а также данные о визите) уйдёт чужому человеку. Ранее привязанный чат тоже перезаписывается — отдельной проверки «уже привязан» в вебхуке нет.

**Рекомендация:**
1. Не показывать детали записи по числовому id. Передавать в URL случайный `client_token` (или подписанную ссылку) и искать запись по паре `id + token`: `where id = $1 and client_token = $2`.
2. Не отдавать ссылку с `client_token` в HTML для произвольного id.
3. В вебхуке не перезаписывать уже заполненный `client_chat_id` без подтверждения (или выдавать новый токен только после отвязки).

**Сделано 2026-12-27:** `BookPage` грузит детали только при паре `id + client_token` (18 hex-символов); после записи `bookAppointment` передаёт случайный `clientToken` из `createBooking`. Вебхук Telegram отказывает, если запись уже привязана к другому чату, и не перезаписывает `client_chat_id` (условный `update`, проверка `rowCount`).

---

## F3. `/api/web/chat` пересылает cookie админки во внешний AI-модуль

**Где:**
- `app/api/web/chat/route.ts:53` — `cookie: request.headers.get('cookie') ?? ''` пересылает **весь** заголовок Cookie в `AI_ADMIN_URL`;
- `app/layout.tsx:101-103` — `embed.js` AI-чата подключён в корневом layout, то есть и на страницах `/admin/*`;
- `lib/auth/session.ts:6,67` — сессия админки живёт в cookie `zaiko_admin_session` (HttpOnly).

**Риск:** если администратор открывает виджет чата, браузер отправляет `zaiko_admin_session` на `zaiko.by/api/web/chat` (same-origin). Роут пересылает cookie вместе с `x-web-proxy-token` во внешний модуль `chat.zaiko.by`. При компрометации модуля, доступе к его логам или ошибке конфигурации `AI_ADMIN_URL` токен админки утекает наружу — это полный доступ к ПДн клиентов и действиям админки. Даже без виджета на `/admin` админ может открыть публичную страницу и чат, оставаясь залогиненным.

**Рекомендация:** пересылать только cookie модуля чата по явному allowlist/префиксу (например, `web_chat_sid`), а `zaiko_admin_session` и остальные cookie отбрасывать. Дополнительно — не подключать `embed.js` на `/admin` (условный рендер по пути) и вынести прокси на отдельный поддомен, если архитектура позволяет.

**Сделано 2026-12-27:** в `app/api/web/chat/route.ts` добавлен фильтр `forwardableCookies`: он отбрасывает `zaiko_admin_session` и все cookie с префиксом `zaiko_admin_`, в модуль уходят только остальные. Подключение `embed.js` на `/admin` осталось как отдельная гигиеническая задача (утечки cookie админки там больше нет).

---

## F4. Лимиты `/book` и `/api/availability` без запасного счётчика

**Где:**
- `app/book/actions.ts:91-97` — только `consumeRateLimit` из Redis, результат `null` означает «лимита нет»;
- `app/api/availability/route.ts:15-25` — то же;
- `lib/rate-limit/redis.ts:42-49,113-124` — без `REDIS_URL` или при ошибке Redis возвращает `null`;
- `docs/security/2026-12-10_hardening.md:17` — утверждается, что без Redis работает счётчик в памяти;
- на деле fallback в памяти есть только у входа (`app/admin/actions.ts:61-68`).

**Риск:** если `REDIS_URL` не задан на Vercel или Redis недоступен, публичные `/book` и `/api/availability` не ограничены вообще. `/book` создаёт записи и шлёт уведомления в Telegram; `/api/availability` читает БД и для каждого запроса ходит в DIKIDI (несколько 7-дневных чанков). Это спам, расход квоты и DoS. `serviceIds` в `/api/availability` не ограничен по количеству id.

**Рекомендация:** добавить fallback в памяти (как у `loginAction`) или явный fail-closed/алерт по Redis; ограничить число `serviceIds` (например, 10); проверить, что `REDIS_URL` задан в проде; перепроверить лимит 429 на `/api/availability`.

**Сделано 2026-12-27:** в `lib/rate-limit.ts` добавлен `consumeMemoryRateLimit`; `/book` и `/api/availability` используют его, если Redis вернул `null`. В `/api/availability` добавлен предел 10 услуг в запросе. Осталось проверить `REDIS_URL` в переменных Vercel (агент env не читает).

---

## F5. ПДн в URL при ошибке `/book`

**Где:** `app/book/actions.ts:57-65` — при ошибке в редирект уходят `name`, `phone`, `comment`; `app/book/page.tsx:82-...` восстанавливает их из query.

**Риск:** имена, телефоны и комментарии оседают в истории браузера, логах Vercel/прокси, могут попасть в Referer или при копировании ссылки. Для ПДн это лишняя поверхность. Дополнительно `app/book/page.tsx:84` отражает неизвестный `?error=...` как текст сообщения (React экранирует, XSS нет, но это подмена текста на странице).

**Примечание:** в `AGENTS.md` проекта это поведение описано как намеренное (восстановление сцены 2). Если от него не отказываются, хотя бы не передавать телефон/имя/комментарий в URL: держать состояние в короткоживущей серверной cookie/подписанной сессии или обрабатывать ошибку без редиректа.

**Сделано 2026-12-27:** в URL уходит только `?error=<код>`. `BookingForm` сохраняет имя, телефон, комментарий, услуги, дату и время в `sessionStorage` этого таба перед отправкой и восстанавливает их после редиректа с ошибкой; после успешной записи черновик удаляется. Сцена 2 и выбранный слот восстанавливаются как раньше, но ПДн больше не попадают в историю, логи и Referer.

---

## F6. CSP всё ещё Report-Only и с `unsafe-inline`/`unsafe-eval`

**Где:** `next.config.ts:16,28` — `Content-Security-Policy-Report-Only`, `script-src 'self' 'unsafe-inline' 'unsafe-eval'`.

**Риск:** CSP не блокирует XSS (только пишет отчёт), а `unsafe-inline`/`unsafe-eval` ослабят и боевой режим. Из прошлого аудита перенос в боевой режим остался открытым. При включении понадобится nonce для inline-скриптов Next и allowlist для `mc.yandex.ru`, `www.googletagmanager.com`, `analytics.google.com`, `chat.zaiko.by`.

**Рекомендация:** вынести nonce, убрать `unsafe-eval`, добавить `upgrade-insecure-requests`, перевести в `Content-Security-Policy` (не Report-Only) после проверки. `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy` уже заданы.

**Сделано 2026-12-27:** добавлен `proxy.ts`: на каждый запрос генерируется одноразовый nonce, заголовок `Content-Security-Policy` теперь боевой (не Report-Only), `script-src` — `'self' 'nonce-…' 'strict-dynamic'` без `unsafe-inline`/`unsafe-eval` в production (в dev `unsafe-eval` остаётся для React). Nonce передаётся во все inline-скрипты и JSON-LD (`lib/csp.ts`), включая `app/layout.tsx`, `/book`, главную, блог и гео-лендинги. В CSP добавлены домены аналитики (GA4, Метрика), виджета чата и `fonts.googleapis.com`/`fonts.gstatic.com` для `character.html`; inline-скрипты `character.html` разрешены по sha256-хешам. `style-src 'unsafe-inline'` остаётся из-за style-атрибутов компонентов. Все HTML-страницы стали динамическими (nonce-требование Next.js), статическими остались только `robots.txt` и `sitemap.xml`. Проверено: `tsc`, `bun run build`, заголовки и nonce в HTML на `/`, `/book`, `/admin/login`, headless Chrome — 0 CSP-нарушений на этих страницах.

---

## F7. Сравнение секретов и текст ошибки cron

**Где:**
- `lib/notifications/cron-http.ts:23` — `request.headers.get('authorization') !== \`Bearer ${secret}\`` (не constant-time);
- `lib/notifications/cron-http.ts:37` — при исключении возвращает `error: message` наружу;
- `app/api/telegram/webhook/route.ts:179` — `x-telegram-bot-api-secret-token !== secret`;
- для сравнения: `lib/booking-api/auth.ts:35-41` уже использует `timingSafeEqual`.

**Риск:** низкий из-за энтропии секретов, но для единообразия стоит сравнивать хэши через `timingSafeEqual`. В ответе 500 cron лучше отдавать общий код, а детали писать в лог.

**Рекомендация:** общий помощник `safeEqualSecret` (SHA-256 + `timingSafeEqual`) для cron и Telegram; в 500 — `{ ok: false, error: 'dispatch_failed' }`.

**Сделано 2026-12-27:** добавлен `lib/secure-equal.ts` (`secureEqual`), используется в `lib/notifications/cron-http.ts` и `app/api/telegram/webhook/route.ts`. Ответ cron 500 теперь `{ ok: false, error: 'dispatch_failed' }`, детали остаются в `console.error`.

---

## F8. `decideAiBooking` и `backTo`

**Где:** `app/admin/actions.ts:766` — `backTo` берётся из формы без `safeBackTo`, хотя в `cancelAppointment`, `cancelDikidiAppointment`, `claimDikidiAppointment` фильтр есть.

**Риск:** низкий (нужна активная сессия админа и обход Origin-проверки Server Actions), но при подмене поля возможен редирект на внешний URL через `withQuery`.

**Рекомендация:** `safeBackTo(String(formData.get('backTo') ?? ''))`.

**Сделано 2026-12-27:** `decideAiBooking` переведён на `safeBackTo`.

---

## F9. Соль для хэша IP по умолчанию

**Где:** `lib/ip.ts:11` — `process.env.RATE_LIMIT_SALT?.trim() || 'zaiko'`.

**Риск:** при утечке Redis/дампа сессий хэши IP с известной солью можно перебрать. Адреса клиентов не логируются, но соль стоит задать обязательной в проде (и добавить в `.env.example` комментарий уже есть).

**Рекомендация:** в production без `RATE_LIMIT_SALT` использовать случайную соль на инстанс с предупреждением или падать при старте; проверить наличие переменной на Vercel.

**Сделано 2026-12-27:** `hashIp` берёт `RATE_LIMIT_SALT`, а при его отсутствии — производную от серверного секрета (`CRON_SECRET`, `TELEGRAM_CLIENT_WEBHOOK_SECRET`, `AI_ADMIN_TOKEN` или `DATABASE_URL`). В production без любого из этих значений функция падает; в dev используется отдельная локальная соль. `.env.example` обновлён. Соль лучше задать явно в Vercel: при её смене поменяются хэши IP в уже сохранённых сессиях и ключи лимитов.

---

## F10. Ручные записи в админке: слоты и скрытые поля

**Где:**
- `app/admin/actions.ts:188-208` — `hasTimeConflict` и `insert` не в одной транзакции: параллельные ручные записи могут занять один слот (в `/book` защита есть — `advisory_xact_lock`);
- `app/admin/actions.ts:578` — `updateAppointment` не проверяет локальный конфликт времени (проверка только через DIKIDI при галочке);
- `app/admin/actions.ts:424-522` — `claimDikidiAppointment` принимает `clientName`, `clientPhone`, `serviceName`, `startsAtIso`, `durationMin`, `price` из скрытых полей формы.

**Риск:** низкий, только авторизованный админ; это целостность данных и защита от ошибок, а не внешний взлом. Для `claimDikidiAppointment` лучше брать данные из журнала DIKIDI по `dikidiId`, а не из формы.

**Сделано 2026-12-27:**
- `createAppointment` и `updateAppointment` выполняют проверку пересечения времени, запись и обновление услуг в одной транзакции под `pg_advisory_xact_lock` на дату; при конфликте показывается `slot_conflict` (включая страницу правки);
- `claimDikidiAppointment` использует `startsAtIso` только как подсказку даты, загружает журнал DIKIDI за ±1 день (`fresh: true`) и берёт имя, телефон, услугу, время, длительность и цену из записи журнала с тем же `dikidiId`; при недоступном журнале или отсутствии записи возвращает `dikidi_unavailable` / `dikidi_not_found`. Из формы убраны лишние скрытые поля.

---

## F11. Секреты DIKIDI в БД

**Где:** `db/schema.sql:118-126`, `lib/dikidi/session.ts` — `token` и полный `cookies` лежат в `dikidi_auth` открытым текстом.

**Риск:** доступ к БД (или утечка дампа Supabase) даёт доступ к кабинету DIKIDI и ПДн клиентов. Это уже отмечено в спеке DIKIDI как принятый компромисс. RLS на таблице включён (`db/schema.sql:268`), но приложение ходит под пользователем БД, который RLS обходит.

**Рекомендация:** ограничить права роли БД, не выводить таблицу в клиентские дашборды, ротировать токен при подозрении, по возможности шифровать `token`/`cookies` на стороне приложения.

**Сделано 2026-12-27:** добавлен `lib/dikidi/secrets.ts` — AES-256-GCM с префиксом `enc:v1:`; `saveDikidiSession` шифрует `token` и `cookies`, чтение понимает и зашифрованные, и старые открытые значения. Старая строка `dikidi_auth` перезаписывается в зашифрованном виде при первом чтении/сохранении. Ключ — `DIKIDI_ENCRYPTION_KEY`, при его отсутствии выводится из серверного секрета (`AI_ADMIN_TOKEN`, `BOOKING_API_TOKEN`, `CRON_SECRET`, `TELEGRAM_CLIENT_WEBHOOK_SECRET` или `DATABASE_URL`); в production без ключа сохранение сессии падает. `.env.example` и комментарий в `db/schema.sql` обновлены. Круговой тест шифрования/дешифрования и чтения старого формата прошёл.

---

## Что проверено и признано нормальным

- **Аутентификация:** scrypt + `timingSafeEqual` (`lib/auth/password.ts`), 32-байтный токен сессии, в БД только SHA-256 хэш (`lib/auth/session.ts`), `httpOnly`, `sameSite=lax`, `secure` в production. Ротация сессий при входе, отзыв всех/одной сессии, проверка `user_id` в `revokeSessionById` (IDOR закрыт).
- **Защищённые страницы:** `await requireUser()` стоит в самих страницах до загрузки данных: `schedule`, `new`, `services`, `reminders`, `availability`, `appointments/[id]`, `sessions`; `layout` дополнительно. Прошлая находка `2026-12-10_admin-pii-leak` в коде закрыта.
- **Server Actions:** в каждой мутации `requireUser()`, входные значения валидируются, Next проверяет Origin/Host для Server Actions. Риск open redirect только в F8.
- **SQL:** запросы параметризованы (`$1…`), динамические вставки в `lib/notifications/reminders.ts` — только константные списки колонок. `semgrep --config=p/owasp-top-ten` — 0 находок; `semgrep --config=auto` — только ложные срабатывания (`.claude/helpers/*.cjs` и `login.ts` с фиксированными именами атрибутов).
- **Публичные API:** `/api/booking/*` — bearer-токен, пустой токен = 503, сравнение через `timingSafeEqual`; `/api/cron/*` — fail-closed без `CRON_SECRET`; `/api/telegram/webhook` — fail-closed без секрета, действия по кнопкам только из `TELEGRAM_MASTER_CHAT_ID`.
- **XSS:** пользовательские данные в React-компонентах экранируются; `dangerouslySetInnerHTML` используется для JSON-LD из статических/БД-данных и для статичного inline-скрипта. Риск ниже, но JSON-LD стоит экранировать (`replace(/</g, '\\u003c')`) на будущее.
- **Заголовки:** `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` заданы. CSP — см. F6.
- **IP для лимитов:** на Vercel `x-forwarded-for` перезаписывается платформой (защита от подмены). Если перед Vercel стоит внешний прокси/CDN, стоит читать `x-vercel-forwarded-for` и не доверять левому значению XFF.
- **Секреты в git:** `git ls-files` не содержит `.env*` (кроме `.env.example`); `.env*` в `.gitignore`. Сканирование tracked-файлов на ключи/токены нашло только длинный хэш в `skills-lock.json` (не секрет) и публичный `public/indexnow-key.txt`.
- **База:** RLS включён на всех 11 таблицах; Supabase anon-ключ в коде не используется, приложение работает через `DATABASE_URL`.

---

## Сверка с прошлым аудитом (2026-12-10)

| Пункт | Статус в коде |
|---|---|
| ПДн в `/admin/*` без авторизации | закрыто (`requireUser` в каждой странице) |
| Лимит `/book` и `/api/availability` | реализован через Redis, но **без fallback в памяти** — см. F4 |
| Лимит входа в админку | есть Redis + fallback в памяти (`app/admin/actions.ts:61-68`) |
| Ротация сессий и кнопка «Выйти везде» | есть |
| Страница активных сессий и точечный отзыв | есть, IDOR закрыт фильтром `user_id` |
| Вебхук Telegram fail-closed | есть (503 без секрета) |
| Заявки AI-чата с подтверждением | есть (`ai_confirmation='pending'` + кнопки мастера) |
| Security-заголовки | есть; CSP осталась Report-Only — см. F6 |
| Перевод CSP в боевой режим | не сделан (перенесено в F6) |

---

## Приоритет исправлений

1. **F1** — обновить `next` до 16.5.3+ и перепроверить `bun audit`/сборку (критичные CVE).
2. **F2** — закрыть IDOR `/book?booked=` (утечка записей и токена напоминаний).
3. **F3** — отфильтровать cookie в `/api/web/chat`, убрать AI-виджет с `/admin`.
4. **F4** — вернуть fallback лимитов и проверить `REDIS_URL` в проде.
5. **F5** — убрать ПДн из URL ошибок `/book`.
6. **F6** — CSP с nonce и боевой режим.
7. Остальное — по плану.

## Что не проверялось

- Активные атаки и PoC на `https://zaiko.by` (чтобы не создавать записи/не трогать прод).
- Прод-заголовки, прод-`REDIS_URL`, реальные значения `dikidi_auth` и RLS в Supabase.
- Авторизация под реальным админом, e2e-сценарии и нагрузочные тесты.
- Внешний модуль `JTBD_llm_module` (отдельный репозиторий) — только граница интеграции со стороны сайта.
- Проверка эксплуатацией CVE Next.js на стенде.

---

## Повторная проверка прода после деплоя (2026-12-27)

Проверка снаружи, без входа в админку и без создания записей.

| Что проверялось | Как | Результат |
|---|---|---|
| Доступность страниц | `curl` на `/`, `/book`, `/admin/login`, `/blog`, 3 гео-лендинга, `/robots.txt`, `/sitemap.xml` | все `200`, размеры в норме |
| CSP на проде | заголовок `content-security-policy` на `/`, `/book`, `/admin/login` | `script-src 'self' 'nonce-…' 'strict-dynamic'`, без `unsafe-inline` и `unsafe-eval`; nonce в CSP и в `link`-preload совпадает; хеши `character.html` на месте |
| Nonce у всех скриптов | парсинг HTML: 22/15/14 `<script>`, все с `nonce` | без nonce: `0` |
| CSP в реальном браузере | headless Chrome на `/`, `/book`, `/admin/login` | 0 сообщений о нарушении CSP; `character.html` загрузился (хеши работают) |
| Security-заголовки | `curl -I` | HSTS, `nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy`, `Permissions-Policy`, `private, no-cache, no-store` |
| Гард cron | `POST /api/cron/reminders`, `/api/cron/dispatch` без секрета | `401 {"error":"unauthorized"}` (раньше был generic-500; теперь без утечки деталей) |
| Гард Telegram-вебхука | `POST /api/telegram/webhook` без секрета | `401 {"ok":false,"error":"unauthorized"}` |
| Лимит услуг `/api/availability` | 11 услуг vs 1 услуга | `400 invalid_service`; 1 услуга — `200` с живыми слотами (прод-БД и DIKIDI доступны) |
| `/book?booked=123` без token | `curl` | `200`, деталей брони нет (только форма и её placeholder телефона) |
| `/book?booked=123&token=000…` (неверный token) | `curl` | `200`, деталей брони нет |
| `/book?error=invalid` | `curl` | `200`, в URL только код ошибки, ПДн в HTML нет |
| `/api/web/chat` с поддельной `zaiko_admin_session` | `curl` | `400 invalid_text` (виджет ожидает другое поле), 500 нет; фильтрация cookie — по коду, снаружи не видна |

Не проверено снаружи: шифрование `dikidi_auth` в прод-БД (нужен доступ к БД), реальные `REDIS_URL`, `RATE_LIMIT_SALT`, `DIKIDI_ENCRYPTION_KEY` и наличие переменных в Vercel, работа под реальным админом, загрузка GA4/Метрики/чата на проде, живой submit `/book` и Telegram-вебхук с реальным секретом.
