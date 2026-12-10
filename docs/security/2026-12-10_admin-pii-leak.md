# 2026-12-10 — критично: ПДн клиентов в `/admin/*` без авторизации

**Severity:** Critical. **Статус:** исправлено в коде, требуется деплой.

## Проблема

`app/admin/(protected)/layout.tsx` проверяет сессию (`requireUser()`), но в Next.js App
Router layout и page рендерятся параллельно: страница успевает выполнить запросы к БД, и
её HTML/RSC попадает в ответ до `redirect()` на `/admin/login`. Ответ — `200`, в теле —
имена, телефоны и комментарии клиентов.

PoC (прод, до исправления):

```bash
curl -sS https://zaiko.by/admin/schedule | grep -o '+375[0-9 ()-]\{7,\}' | sort -u
# 7 телефонов клиентов + clientPhone/clientName в hidden-полях форм
```

## Исправление

`await requireUser()` добавлен в начало страниц до загрузки данных:

- `app/admin/(protected)/schedule/page.tsx`
- `app/admin/(protected)/new/page.tsx`
- `app/admin/(protected)/services/page.tsx`
- `app/admin/(protected)/reminders/page.tsx`
- `app/admin/(protected)/appointments/[id]/page.tsx`

Правильный образец — `app/admin/(protected)/availability/page.tsx`: проверка стоит в самой
странице, поэтому данных в ответе нет.

## Проверка

- `bun run build` — успешно.
- Локально: тестовая запись `+375 (29) 000-11-22` в БД → `GET /admin/schedule` не содержит
  ни телефона, ни имени, отдаёт редирект на `/admin/login`.
- После деплоя повторить PoC: в выводе не должно быть ни одного телефона.

## Правило на будущее

Каждая защищённая страница проверяет сессию сама. Layout — не граница безопасности, он
лишь рисует шапку; данные не должны загружаться до `requireUser()`.

Полный отчёт по обоим репозиториям — `JTBD_llm_module/docs/security/PENTEST_2026-12-10.md`.
