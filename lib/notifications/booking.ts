import { isTelegramConfigured, sendTelegramMessage } from '@/lib/telegram';
import { belarusLongDate, belarusTime } from '@/lib/dikidi/time';

/**
 * Уведомление мастеру о новой записи. Раньше Telegram использовался только для
 * событий DIKIDI и напоминаний: запись из /book появлялась лишь в админке,
 * и мастер мог узнать о клиенте с опозданием.
 *
 * Запись из AI-чата (канал `ai`) приходит от анонимного посетителя, поэтому
 * уведомление — это заявка с кнопками «Подтвердить»/«Отклонить». Пока мастер не
 * нажал, запись ждёт (`ai_confirmation = 'pending'`); отклонение мягко отменяет её.
 */
export async function notifyMasterAboutBooking(input: {
  id: number;
  clientName: string;
  clientPhone: string;
  serviceName: string;
  startsAt: Date;
  durationMin: number;
  price: number;
  channel: 'online' | 'admin' | 'ai';
}): Promise<void> {
  if (!isTelegramConfigured()) {
    return;
  }

  const isAi = input.channel === 'ai';
  const title = isAi
    ? 'Заявка из AI-чата — подтвердите или отклоните'
    : input.channel === 'online'
      ? 'Новая онлайн-запись'
      : 'Новая запись из админки';

  const text = [
    title,
    `${input.clientName}, ${input.clientPhone}`,
    `${input.serviceName} · ${input.durationMin} мин · ${input.price} BYN`,
    `${belarusLongDate(input.startsAt)}, ${belarusTime(input.startsAt)}`,
    `Запись №${input.id}`,
  ].join('\n');

  // callback_data ≤ 64 байт: `aiconf:<id>:ok` укладывается с большим запасом.
  const replyMarkup = isAi
    ? {
        inline_keyboard: [
          [
            { text: '✅ Подтвердить', callback_data: `aiconf:${input.id}:ok` },
            { text: '❌ Отклонить', callback_data: `aiconf:${input.id}:no` },
          ],
        ],
      }
    : undefined;

  try {
    await sendTelegramMessage(text, replyMarkup);
  } catch {
    // Уведомление не должно отменять уже созданную запись.
  }
}
