import { NextResponse } from 'next/server';
import { secureEqual } from '@/lib/secure-equal';
import { query } from '@/lib/db';
import {
  answerTelegramCallback,
  editTelegramMessage,
  isMasterChat,
  sendTelegramToChat,
  readEnv,
} from '@/lib/telegram';
import {
  clientReminderLeadText,
  CLIENT_REMINDER_HOURS,
} from '@/lib/notifications/client-reminders';
import { ensureReminder, resetReminder, sendReminderNow } from '@/lib/notifications/reminders';
import { belarusLongDate, belarusTime } from '@/lib/dikidi/time';

/**
 * Вебхук Telegram-бота напоминаний.
 *
 * Клиент после записи нажимает «Получить напоминание в Telegram», открывает бота
 * с deep-link `?start=<token>` и жмёт /start. Здесь мы привязываем chat_id к записи
 * и отвечаем подтверждением; напоминание за CLIENT_REMINDER_HOURS до визита отправит планировщик.
 *
 * Вебхук нужен **обоим** ботам: клиентскому (напоминания) и админскому.
 * Админский бот присылает мастеру кнопки «Подтвердить/Отклонить» заявки из AI-чата,
 * а нажатие кнопки Telegram отдаёт только через вебхук. Без вебхука на админском боте
 * кнопки не работают, и заявка остаётся `pending` до решения в админке.
 *
 * Настройка (один раз, после деплоя):
 *   TELEGRAM_CLIENT_BOT_TOKEN, TELEGRAM_CLIENT_BOT_USERNAME,
 *   TELEGRAM_CLIENT_WEBHOOK_SECRET, TELEGRAM_MASTER_BOT_TOKEN, TELEGRAM_MASTER_CHAT_ID
 *   curl "https://api.telegram.org/bot<токен zaiko_ta_bot>/setWebhook?url=https://zaiko.by/api/telegram/webhook&secret_token=<secret>"
 *   curl "https://api.telegram.org/bot<токен zaiko_ta_admin_bot>/setWebhook?url=https://zaiko.by/api/telegram/webhook&secret_token=<secret>"
 *
 * Секрет у обоих вебхуков один и тот же (TELEGRAM_CLIENT_WEBHOOK_SECRET): адрес один,
 * поэтому маршрут различает ботов только проверкой chat_id мастера.
 */

type TelegramUpdate = {
  message?: {
    text?: string;
    chat?: { id?: number | string };
    from?: { first_name?: string };
  };
  callback_query?: {
    id?: string;
    data?: string;
    message?: {
      message_id?: number;
      text?: string;
      chat?: { id?: number | string };
    };
  };
};

/** `aiconf:<id>:ok|no` — кнопки в уведомлении о заявке из AI-чата. */
const AI_CONFIRM_PATTERN = /^aiconf:(\d{1,18}):(ok|no)$/;
const NOTE_CONFIRMED = '✅ Принято';
const NOTE_DECLINED = '❌ Отклонено, окно освобождено';

/** Итог решения дописывается один раз: повторный тап не дублирует приписку. */
function appendDecisionNote(text: string, note: string): string {
  if (text.includes(note)) {
    return text;
  }
  return text ? `${text}\n\n${note}` : note;
}

/** Текущее состояние заявки нужно, когда мастер тапнул кнопку уже обработанной заявки. */
async function currentDecisionNote(appointmentId: number): Promise<string> {
  const { rows } = await query<{ ai_confirmation: string | null; cancelled_at: Date | null }>(
    'select ai_confirmation, cancelled_at from appointments where id = $1',
    [appointmentId],
  );
  const row = rows[0];
  if (!row) {
    return 'Заявка не найдена';
  }
  if (row.ai_confirmation === 'confirmed' && !row.cancelled_at) {
    return NOTE_CONFIRMED;
  }
  if (row.ai_confirmation === 'declined' || row.cancelled_at) {
    return NOTE_DECLINED;
  }
  return 'Заявка уже обработана';
}

/**
 * Решение мастера по заявке из AI-чата. Право менять запись даёт только chat_id
 * из TELEGRAM_MASTER_CHAT_ID: сообщение с кнопками можно переслать, а подтвердить
 * чужую заявку — нет.
 */
async function handleAiConfirmation(query_: NonNullable<TelegramUpdate['callback_query']>) {
  const callbackId = query_.id;
  const chatId = query_.message?.chat?.id;

  if (!isMasterChat(chatId)) {
    if (callbackId) await answerTelegramCallback(callbackId, 'Недостаточно прав');
    return NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 });
  }

  const match = AI_CONFIRM_PATTERN.exec(query_.data ?? '');
  if (!match) {
    if (callbackId) await answerTelegramCallback(callbackId, 'Неизвестное действие');
    return NextResponse.json({ ok: true, skipped: true });
  }

  const appointmentId = Number(match[1]);
  const confirm = match[2] === 'ok';

  try {
    const { rowCount } = confirm
      ? await query(
          `update appointments
              set ai_confirmation = 'confirmed', updated_at = now()
            where id = $1 and ai_confirmation = 'pending' and cancelled_at is null`,
          [appointmentId],
        )
      : await query(
          `update appointments
              set ai_confirmation = 'declined', cancelled_at = now(),
                  cancelled_source = 'master', updated_at = now()
            where id = $1 and ai_confirmation = 'pending' and cancelled_at is null`,
          [appointmentId],
        );

    const handled = (rowCount ?? 0) > 0;
    const message = handled
      ? confirm
        ? 'Запись подтверждена'
        : 'Заявка отклонена, время освобождено'
      : 'Заявка уже обработана';

    if (callbackId) await answerTelegramCallback(callbackId, message);

    const messageId = query_.message?.message_id;
    const originalText = query_.message?.text ?? '';
    const note = handled
      ? confirm
        ? NOTE_CONFIRMED
        : NOTE_DECLINED
      : await currentDecisionNote(appointmentId);
    await editTelegramMessage(
      chatId,
      messageId,
      appendDecisionNote(originalText, note),
      { inline_keyboard: [] },
    );

    return NextResponse.json({ ok: true, handled, decision: confirm ? 'confirmed' : 'declined' });
  } catch {
    if (callbackId) await answerTelegramCallback(callbackId, 'Не получилось, попробуйте ещё раз');
    return NextResponse.json({ ok: false, error: 'update_failed' }, { status: 500 });
  }
}

type AppointmentRow = {
  id: string;
  client_name: string;
  service_name: string;
  starts_at: Date;
  duration_min: number;
  cancelled_at: Date | null;
  client_chat_id: string | null;
};

const SITE = 'https://zaiko.by';

export async function POST(request: Request): Promise<NextResponse> {
  // Fail-closed (находка 6 пентеста 2026-12-10): без секрета вебхук не работает.
  // Раньше отсутствие env означало «пускаем всех», и забытая переменная на превью
  // открывала запись в календарь и привязку chat_id любому желающему.
  const secret = readEnv('TELEGRAM_CLIENT_WEBHOOK_SECRET');
  if (!secret) {
    return NextResponse.json(
      { ok: false, error: 'webhook_secret_not_configured' },
      { status: 503 },
    );
  }
  const providedSecret = request.headers.get('x-telegram-bot-api-secret-token') ?? '';
  if (!secureEqual(providedSecret, secret)) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  }

  let update: TelegramUpdate;
  try {
    update = (await request.json()) as TelegramUpdate;
  } catch {
    return NextResponse.json({ ok: false, error: 'invalid_json' }, { status: 400 });
  }

  if (update.callback_query) {
    return handleAiConfirmation(update.callback_query);
  }

  const text = update.message?.text?.trim() ?? '';
  const chatId = update.message?.chat?.id;

  if (!chatId || !text) {
    return NextResponse.json({ ok: true, skipped: true });
  }

  const chat = String(chatId);
  const [command, payload = ''] = text.split(/\s+/);

  const answer = async (message: string) => {
    const delivered = await sendTelegramToChat(chat, message);
    // Провал доставки нельзя прятать за 200: иначе бот молчит, а getWebhookInfo показывает
    // здоровый вебхук. С 5xx Telegram повторит апдейт и запишет причину в last_error_message.
    if (!delivered) {
      return NextResponse.json({ ok: false, error: 'delivery_failed' }, { status: 502 });
    }
    return NextResponse.json({ ok: true, text: message });
  };

  if (!command.startsWith('/start')) {
    return answer(
      `Этот бот присылает напоминания о записи. Записаться можно на ${SITE}/book`,
    );
  }

  if (!payload) {
    return answer(
      `Чтобы включить напоминание, запишитесь на ${SITE}/book и нажмите кнопку «Получить напоминание в Telegram».`,
    );
  }

  const { rows } = await query<AppointmentRow>(
    `select id, client_name, service_name, starts_at, duration_min, cancelled_at, client_chat_id
       from appointments
      where client_token = $1`,
    [payload],
  );

  const appointment = rows[0];

  if (!appointment) {
    return answer('Не нашёл такую запись. Возможно, ссылка устарела — запишитесь заново.');
  }

  if (appointment.cancelled_at) {
    return answer('Эта запись отменена, напоминание не нужно. Записаться можно на сайте.');
  }

  // Токен уже привязан к другому чату: не перезаписываем и не раскрываем детали записи.
  if (appointment.client_chat_id && appointment.client_chat_id !== chat) {
    return answer(
      'Напоминание для этой записи уже включено в другом чате. Если нужен новый чат — напишите мастеру.',
    );
  }

  const { rowCount: bound } = await query(
    `update appointments
        set client_chat_id = $2
      where id = $1 and (client_chat_id is null or client_chat_id = $2)`,
    [appointment.id, chat],
  );

  if ((bound ?? 0) === 0) {
    return answer(
      'Напоминание для этой записи уже включено в другом чате. Если нужен новый чат — напишите мастеру.',
    );
  }

  const startsAt = new Date(appointment.starts_at);

  if (startsAt.getTime() <= Date.now()) {
    return answer('Эта запись уже прошла. Записаться на новое время можно на сайте.');
  }

  // Строку напоминания обычно создаёт тик, но клиент может нажать кнопку раньше
  // первого тика — тогда создаём её здесь и работаем с ней.
  const reminder = await ensureReminder(Number(appointment.id), 'client_t60');

  if (!reminder) {
    return answer('Не получилось включить напоминание. Запишитесь заново или позвоните мастеру.');
  }

  // Визит ближе срока напоминания: отправляем сразу той же функцией, что и тик,
  // чтобы не появилось второй точки отправки со своими правилами.
  if (startsAt.getTime() - CLIENT_REMINDER_HOURS * 3_600_000 <= Date.now()) {
    await resetReminder(reminder.id, ['pending', 'failed', 'skipped']);
    const outcome = await sendReminderNow(reminder.id, 'webhook');

    if (outcome === 'sent') {
      return NextResponse.json({ ok: true, text: 'reminder_sent' });
    }
    if (outcome === 'not_claimable') {
      // Строка уже отправлена (повторный /start) — второй раз не шлём.
      return NextResponse.json({ ok: true, text: 'already_sent' });
    }
    // 5xx/429: строку подхватит следующий тик.
    return NextResponse.json({ ok: true, text: 'reminder_pending' });
  }

  // Повторная подписка после блокировки бота: возвращаем строку в работу,
  // чтобы тик отправил напоминание в срок. Отправленные строки не трогаем.
  await resetReminder(reminder.id);

  return answer(
    [
      'Напоминание включено.',
      `Запись: ${belarusLongDate(startsAt)}, ${belarusTime(startsAt)} — ${appointment.service_name}.`,
      `Напомню ${clientReminderLeadText()} до визита.`,
    ].join('\n'),
  );
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ ok: true, endpoint: 'telegram-webhook' });
}
