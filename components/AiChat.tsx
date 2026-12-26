'use client';

/**
 * AI-чат на сайте (режим B, спека 2026-12-08).
 *
 * Порт `JTBD_llm_module/apps/web/app/chat-widget.tsx`: тот же контракт и та же логика
 * (чистое поле на каждый визит, история порциями, метки времени), но палитра сайта и
 * запросы в свой `/api/web/chat`, который проксирует их в модуль.
 *
 * Отличия от оригинала — только те, что нужны на лендинге:
 * - поллинг раз в 2.5 с и только при видимой вкладке: режим B считает инвокации дважды
 *   (прокси + модуль), а оставленная на ночь вкладка иначе съедает лимит;
 * - открытие по событию `ai-chat:open` из блока «Контакты» — на мобиле плавающий пузырь
 *   конкурировал бы с кнопкой «Записаться онлайн».
 */

import { useCallback, useEffect, useRef, useState } from 'react';

/** Разметку кликабельного текста считает сервер (`web/messages.ts` в модуле). */
type ChatSegment = { text: string; send: string | null };
/** Кнопки «да/нет» под карточкой подтверждения — тоже с сервера. */
type ChatSuggestion = { label: string; send: string };

type ChatGreetingService = { name: string; price: string; duration: string };
type ChatGreetingLayout = {
  paragraphs: string[];
  services: ChatGreetingService[];
  visible_count: number;
  more_label: string | null;
};

type ChatMessage = {
  id: string;
  direction: 'in' | 'out';
  body: string;
  createdAt: string;
  segments?: ChatSegment[];
  suggestions?: ChatSuggestion[];
};

/** Два вызова на один тик (прокси + модуль) — интервал вдвое больше, чем на chat.zaiko.by. */
const POLL_INTERVAL_MS = 2_500;
/**
 * Сколько ждём ответа, прежде чем убрать индикатор. Диалог, переданный мастеру, бот
 * молчит по правилам, и вечный спиннер выглядел бы как зависший чат.
 */
const REPLY_TIMEOUT_MS = 30_000;
const HISTORY_PAGE_SIZE = 20;
export const OPEN_EVENT = 'ai-chat:open';

const BOT_DISABLED_NOTICE =
  'Бот отключён, но вы можете оставить сообщение, мастер обязательно увидит его.';

/** Пометка об ИИ (совпадает с AI_MESSAGE_MARKER в packages/core/src/agent/text.ts). */
export const AI_MESSAGE_MARKER = 'Сообщение сгенерировано ИИ-администратором.';

/** Отделяет служебную пометку об ИИ от текста ответа: она рисуется мелкой сноской. */
export function splitAiFootnote(body: string): { text: string; footnote: string | null } {
  if (!body.endsWith(AI_MESSAGE_MARKER)) {
    return { text: body, footnote: null };
  }

  return {
    text: body.slice(0, -AI_MESSAGE_MARKER.length).replace(/\s+$/, ''),
    footnote: AI_MESSAGE_MARKER,
  };
}

/** Обрезает у сегментов хвост, который уже вынесен в сноску. */
function trimSegmentsTail(segments: ChatSegment[], cut: number): ChatSegment[] {
  const result: ChatSegment[] = [];
  let keep = segments.reduce((sum, segment) => sum + segment.text.length, 0) - cut;

  for (const segment of segments) {
    if (keep <= 0) {
      break;
    }
    const text = segment.text.slice(0, keep);
    keep -= segment.text.length;
    if (text.length > 0) {
      result.push({ ...segment, text });
    }
  }

  return result;
}

function formatMessageTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '';
  }

  return new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

/**
 * Названия услуг и времена в сообщениях бота — кликабельный текст: нажатие отправляет
 * точное значение (название услуги или «11:15») обычным сообщением, и флоу записи
 * распознаёт его так же, как набранное вручную. Куски приходят с сервера, поэтому
 * своей копии правил разметки у сайта нет.
 */
function MessageText({
  body,
  segments,
  onSend,
}: {
  body: string;
  segments?: ChatSegment[] | undefined;
  onSend: (value: string) => void;
}) {
  if (!segments || segments.length === 0) {
    return <>{body}</>;
  }

  return (
    <>
      {segments.map((segment, index) => {
        const { text, send } = segment;

        return send ? (
          <button
            key={index}
            type="button"
            onClick={() => onSend(send)}
            className="inline cursor-pointer text-left align-baseline font-medium text-rose-dark underline decoration-dotted underline-offset-2 transition hover:opacity-70"
          >
            {text}
          </button>
        ) : (
          <span key={index}>{text}</span>
        );
      })}
    </>
  );
}

/**
 * Структурированное приветствие: абзацы и прайс строками. Название услуги — кнопка,
 * цена и длительность — справа мелким шрифтом. Длинный список раскрывается кнопкой.
 */
function GreetingServices({
  layout,
  expanded,
  onToggle,
  onSend,
}: {
  layout: ChatGreetingLayout;
  expanded: boolean;
  onToggle: () => void;
  onSend: (value: string) => void;
}): React.ReactElement {
  const limit = Math.max(1, Math.trunc(layout.visible_count) || 1);
  const visible = expanded ? layout.services : layout.services.slice(0, limit);
  const hasMore = layout.services.length > limit;

  return (
    <>
      {layout.paragraphs.map((line, index) => (
        <p key={index} className={index === 0 ? undefined : 'mt-1'}>
          {line}
        </p>
      ))}
      {visible.length > 0 ? (
        <ul className="mt-2">
          {visible.map((service) => (
            <li
              key={service.name}
              className="border-t border-border first:border-t-0"
            >
              <button
                type="button"
                onClick={() => onSend(service.name)}
                className="flex w-full items-baseline justify-between gap-2 py-1.5 text-left"
              >
                <span className="font-medium text-rose-dark underline decoration-dotted underline-offset-2 transition hover:opacity-70">
                  {service.name}
                </span>
                <span className="shrink-0 text-[11px] whitespace-nowrap text-muted">
                  {service.price} · {service.duration}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {hasMore && layout.more_label ? (
        <button
          type="button"
          onClick={onToggle}
          className="mt-1.5 text-[11px] text-muted underline underline-offset-2 hover:text-charcoal"
        >
          {expanded ? 'Свернуть' : layout.more_label}
        </button>
      ) : null}
    </>
  );
}

function MessageBubble({
  message,
  onSend,
}: {
  message: ChatMessage;
  onSend: (value: string) => void;
}) {
  const fromBot = message.direction === 'out';
  const { text, footnote } = fromBot
    ? splitAiFootnote(message.body)
    : { text: message.body, footnote: null };
  const segments =
    footnote && message.segments
      ? trimSegmentsTail(message.segments, message.body.length - text.length)
      : message.segments;

  return (
    <div
      className={
        fromBot
          ? 'mr-6 rounded-2xl rounded-bl-sm bg-rose-light px-3 py-2'
          : 'ml-6 rounded-2xl rounded-br-sm bg-rose px-3 py-2'
      }
    >
      <p
        className={`text-sm leading-relaxed break-words whitespace-pre-wrap ${
          fromBot ? 'text-charcoal' : 'text-white'
        }`}
      >
        {/* Кликабельность — только у ответов бота: в своём сообщении это был бы клик по себе. */}
        {fromBot ? (
          <MessageText body={text} segments={segments} onSend={onSend} />
        ) : (
          text
        )}
      </p>
      {footnote ? (
        <p className="mt-1.5 text-[11px] leading-snug tracking-[0.01em] text-muted italic">
          {footnote}
        </p>
      ) : null}
      <p
        className={`mt-1 text-right text-[10px] leading-none ${
          fromBot ? 'text-rose-dark/60' : 'text-white/75'
        }`}
      >
        <time dateTime={message.createdAt}>{formatMessageTime(message.createdAt)}</time>
      </p>
      {fromBot && message.suggestions && message.suggestions.length > 0 ? (
        <div className="mt-2 flex flex-wrap justify-end gap-2">
          {message.suggestions.map((suggestion) => (
            <button
              key={suggestion.send}
              type="button"
              onClick={() => onSend(suggestion.send)}
              className="rounded-full border border-rose-dark bg-white px-3 py-1 text-xs font-medium text-rose-dark transition hover:bg-cream"
            >
              {suggestion.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export default function AiChat() {
  const [open, setOpen] = useState(false);
  /** Только сообщения этого визита: поле открывается чистым. */
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  /** Прошлый диалог, старые сверху, грузится кнопкой над ним. */
  const [history, setHistory] = useState<ChatMessage[]>([]);
  const [greeting, setGreeting] = useState<string | null>(null);
  const [greetingSegments, setGreetingSegments] = useState<ChatSegment[] | undefined>();
  const [greetingLayout, setGreetingLayout] = useState<ChatGreetingLayout | null>(null);
  const [showAllServices, setShowAllServices] = useState(false);
  const [hasHistory, setHasHistory] = useState(false);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  /** Между отправкой и ответом показываем, что сообщение обрабатывается. */
  const [awaitingReply, setAwaitingReply] = useState(false);
  const awaitingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [botEnabled, setBotEnabled] = useState(true);
  /** Старт грузится один раз на визит: повторное открытие не плодит таймеры и курсоры. */
  const started = useRef(false);
  const lastCursor = useRef<string | null>(null);
  /** Самый старый серверный ряд страницы: от него шагаем назад, дубликаты не мешают. */
  const historyCursor = useRef<string | null>(null);
  const messagesBox = useRef<HTMLDivElement | null>(null);

  const stopWaiting = useCallback(() => {
    if (awaitingTimer.current) {
      clearTimeout(awaitingTimer.current);
      awaitingTimer.current = null;
    }
    setAwaitingReply(false);
  }, []);

  const startWaiting = useCallback(() => {
    if (awaitingTimer.current) {
      clearTimeout(awaitingTimer.current);
    }
    setAwaitingReply(true);
    awaitingTimer.current = setTimeout(() => {
      awaitingTimer.current = null;
      setAwaitingReply(false);
    }, REPLY_TIMEOUT_MS);
  }, []);

  useEffect(
    () => () => {
      if (awaitingTimer.current) {
        clearTimeout(awaitingTimer.current);
      }
    },
    [],
  );

  const mergeMessages = useCallback((incoming: ChatMessage[]) => {
    if (incoming.length === 0) {
      return;
    }

    setMessages((current) => {
      const seen = new Set(current.map((message) => message.id));
      const fresh = incoming.filter((message) => !seen.has(message.id));
      return fresh.length === 0 ? current : [...current, ...fresh];
    });
  }, []);

  /**
   * Курсор двигают только серверные метки: у оптимистичного эха часы браузера, и такой
   * курсор пропустил бы строки, записанные пока часы расходятся.
   */
  const applyIncoming = useCallback(
    (incoming: ChatMessage[]) => {
      mergeMessages(incoming);

      // Ответ бота или мастера пришёл — ждать больше нечего.
      if (incoming.some((message) => message.direction === 'out')) {
        stopWaiting();
      }

      const newest = incoming[incoming.length - 1];
      if (newest) {
        lastCursor.current = newest.createdAt;
      }
    },
    [mergeMessages, stopWaiting],
  );

  const loadStart = useCallback(async () => {
    const response = await fetch('/api/web/chat', { cache: 'no-store' });
    if (!response.ok) {
      return;
    }

    const payload = (await response.json()) as {
      greeting?: string | null;
      greeting_layout?: ChatGreetingLayout;
      greeting_segments?: ChatSegment[];
      cursor?: string;
      has_history?: boolean;
      bot_enabled?: boolean;
    };

    if (typeof payload.greeting === 'string') {
      setGreeting(payload.greeting);
    }
    if (payload.greeting_layout && Array.isArray(payload.greeting_layout.paragraphs)) {
      setGreetingLayout(payload.greeting_layout);
    }
    if (Array.isArray(payload.greeting_segments)) {
      setGreetingSegments(payload.greeting_segments);
    }
    if (typeof payload.cursor === 'string') {
      lastCursor.current = payload.cursor;
    }
    if (typeof payload.has_history === 'boolean') {
      setHasHistory(payload.has_history);
    }
    if (typeof payload.bot_enabled === 'boolean') {
      setBotEnabled(payload.bot_enabled);
    }
  }, []);

  const poll = useCallback(async () => {
    const cursor = lastCursor.current;
    if (!cursor) {
      return;
    }

    const response = await fetch(`/api/web/chat?after=${encodeURIComponent(cursor)}`, {
      cache: 'no-store',
    });
    if (!response.ok) {
      return;
    }

    const payload = (await response.json()) as { messages?: ChatMessage[]; bot_enabled?: boolean };
    applyIncoming(payload.messages ?? []);

    if (typeof payload.bot_enabled === 'boolean') {
      setBotEnabled(payload.bot_enabled);
    }
  }, [applyIncoming]);

  // Ответ мастера приходит поллингом: без прокрутки он оказывается ниже сгиба, и клиентка
  // продолжает ждать ответа, которого не видит. Загруженная история вьюпорт не двигает.
  useEffect(() => {
    const box = messagesBox.current;
    if (box) {
      box.scrollTop = box.scrollHeight;
    }
  }, [messages.length, awaitingReply, open]);

  /**
   * Открытие и первая загрузка — из обработчиков событий, а не из эффекта: так состояние
   * меняется по действию пользователя, и линтер React Compiler не ругается на каскадные
   * рендеры. Эффект ниже остаётся только на подписку — таймер и видимость вкладки.
   */
  const start = useCallback(async () => {
    if (started.current) {
      return;
    }
    started.current = true;

    await loadStart();
    await poll();
  }, [loadStart, poll]);

  const openChat = useCallback(() => {
    setOpen(true);
    void start();
  }, [start]);

  useEffect(() => {
    window.addEventListener(OPEN_EVENT, openChat);
    return () => window.removeEventListener(OPEN_EVENT, openChat);
  }, [openChat]);

  useEffect(() => {
    if (!open) {
      return;
    }

    // Скрытая вкладка не опрашивает сервер: иначе оставленный на ночь чат жжёт лимит.
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void poll();
      }
    }, POLL_INTERVAL_MS);

    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void poll();
      }
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [open, poll]);

  const loadHistory = useCallback(async () => {
    if (loadingHistory) {
      return;
    }

    setLoadingHistory(true);
    try {
      const params = new URLSearchParams({
        history: '1',
        limit: String(HISTORY_PAGE_SIZE),
      });
      const oldest = historyCursor.current;
      if (oldest) {
        params.set('before', oldest);
      }

      const response = await fetch(`/api/web/chat?${params.toString()}`, { cache: 'no-store' });
      if (!response.ok) {
        return;
      }

      const payload = (await response.json()) as { messages?: ChatMessage[]; has_more?: boolean };
      const incoming = payload.messages ?? [];

      const pageOldest = incoming[0];
      if (pageOldest) {
        historyCursor.current = pageOldest.createdAt;
      }

      // Первая страница — самый новый кусок диалога и пересекается с сообщениями визита;
      // точное слияние дают только id.
      setHistory((current) => {
        const seen = new Set([...current, ...messages].map((message) => message.id));
        const fresh = incoming.filter((message) => !seen.has(message.id));
        return fresh.length === 0 ? current : [...fresh, ...current];
      });
      setHistoryHasMore(Boolean(payload.has_more));
      setHistoryLoaded(true);
    } catch {
      setError('Не получилось загрузить прошлый диалог. Попробуйте ещё раз.');
    } finally {
      setLoadingHistory(false);
    }
  }, [loadingHistory, messages]);

  async function send(valueOverride?: string): Promise<void> {
    const value = (valueOverride ?? text).trim();
    if (!value || sending) {
      return;
    }

    setSending(true);
    setError(null);
    startWaiting();

    try {
      const response = await fetch('/api/web/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: value }),
      });

      if (response.status === 429) {
        setError('Слишком много сообщений. Подождите пару минут.');
        stopWaiting();
        return;
      }
      if (!response.ok) {
        setError('Не получилось отправить. Попробуйте ещё раз.');
        stopWaiting();
        return;
      }

      setText('');
      const payload = (await response.json()) as { bot_enabled?: boolean; message_id?: string };

      // Сообщение уже в БД; показываем его сразу, чтобы поле не пустовало до поллинга.
      if (typeof payload.message_id === 'string') {
        mergeMessages([
          {
            id: payload.message_id,
            direction: 'in',
            body: value,
            createdAt: new Date().toISOString(),
          },
        ]);
      }

      if (typeof payload.bot_enabled === 'boolean') {
        setBotEnabled(payload.bot_enabled);
      }
      await poll();
    } catch {
      setError('Нет связи с сервером. Проверьте интернет.');
      stopWaiting();
    } finally {
      setSending(false);
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={openChat}
        // На мобиле снизу уже стоит «Записаться онлайн» — там чат открывается из «Контактов».
        className="fixed right-4 bottom-4 z-40 hidden items-center gap-2 rounded-full bg-rose-dark px-5 py-3 text-sm font-medium text-white shadow-lg transition hover:opacity-90 sm:flex"
      >
        <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M8 10h.01M12 10h.01M16 10h.01M21 12c0 4.418-4.03 8-9 8a9.8 9.8 0 01-4-.8L3 20l1.3-3.9A7.6 7.6 0 013 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
          />
        </svg>
        Спросить AI-администратора
      </button>
    );
  }

  const showHistoryButton = hasHistory && (!historyLoaded || historyHasMore);

  return (
    <section
      aria-label="Чат с администратором"
      className="fixed inset-0 z-[60] flex h-full w-full flex-col overflow-hidden bg-white sm:inset-auto sm:right-4 sm:bottom-4 sm:h-[30rem] sm:w-[min(22rem,calc(100vw-2rem))] sm:rounded-2xl sm:border sm:border-border sm:shadow-xl"
    >
      <header
        className="flex items-center justify-between gap-2 px-4 py-3 text-white"
        style={{ backgroundColor: '#8B4A63' }}
      >
        <div>
          <p className="text-sm font-semibold">AI-администратор</p>
          <p className="text-xs text-white/80">zaiko.by</p>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void send('Позовите мастера')}
            title="Если нужен человек — сообщение увидит мастер"
            disabled={sending}
            className="rounded-lg border border-white/50 px-2.5 py-1 text-xs font-medium whitespace-nowrap text-white hover:bg-white/15 disabled:opacity-50"
          >
            Позвать мастера
          </button>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label="Закрыть чат"
            className="rounded px-2 py-1 text-lg leading-none hover:bg-white/15"
          >
            ×
          </button>
        </div>
      </header>

      {!botEnabled ? (
        <p className="border-b border-border bg-cream px-4 py-2 text-xs text-muted">
          {BOT_DISABLED_NOTICE}
        </p>
      ) : null}

      <div
        ref={messagesBox}
        className="flex-1 space-y-2 overflow-y-auto px-3 py-3"
        data-testid="chat-messages"
      >
        {/* Сверху: история листается вверх, и кнопка сразу говорит, что прошлый диалог есть. */}
        {showHistoryButton ? (
          <div className="flex justify-center py-1">
            <button
              type="button"
              onClick={() => void loadHistory()}
              disabled={loadingHistory}
              className="rounded-full border border-border bg-white px-3 py-1 text-xs text-muted transition hover:border-rose-dark hover:text-rose-dark disabled:opacity-50"
            >
              {loadingHistory ? 'Загружаю…' : historyLoaded ? 'Ещё' : 'Загрузить последний диалог'}
            </button>
          </div>
        ) : null}

        <div className="mr-6 rounded-2xl rounded-bl-sm bg-rose-light px-3 py-2 text-sm leading-relaxed break-words whitespace-pre-wrap text-charcoal">
          {!botEnabled ? (
            <MessageText body={BOT_DISABLED_NOTICE} onSend={(value) => void send(value)} />
          ) : greetingLayout ? (
            <GreetingServices
              layout={greetingLayout}
              expanded={showAllServices}
              onToggle={() => setShowAllServices((value) => !value)}
              onSend={(value) => void send(value)}
            />
          ) : (
            <MessageText
              body={greeting ?? 'Напишите вопрос — отвечу в течение нескольких секунд.'}
              segments={greetingSegments}
              onSend={(value) => void send(value)}
            />
          )}
        </div>

        {history.map((message) => (
          <MessageBubble key={message.id} message={message} onSend={(value) => void send(value)} />
        ))}

        {messages.map((message) => (
          <MessageBubble key={message.id} message={message} onSend={(value) => void send(value)} />
        ))}

        {awaitingReply ? (
          <div
            className="mr-6 flex w-fit items-center gap-2 rounded-2xl rounded-bl-sm bg-rose-light px-3 py-2"
            role="status"
            aria-live="polite"
            data-testid="chat-awaiting-reply"
          >
            <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-rose-dark/30 border-t-rose-dark" />
            <span className="text-xs text-charcoal/70">Обрабатываю сообщение…</span>
          </div>
        ) : null}
      </div>

      {error ? (
        <p className="px-4 pb-1 text-xs leading-relaxed text-red-700" role="status">
          {error}
        </p>
      ) : null}

      <form
        className="flex items-end gap-2 border-t border-border p-3"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            // Ctrl+Enter (Cmd+Enter на Mac) отправляет, Enter остаётся переносом строки.
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              void send();
            }
          }}
          rows={2}
          maxLength={2000}
          placeholder="Ваш вопрос…"
          className="max-h-24 flex-1 resize-none rounded-lg border border-border px-3 py-2 text-sm outline-none focus:border-rose-dark"
        />
        <button
          type="submit"
          disabled={sending}
          className="rounded-lg px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
          style={{ backgroundColor: '#8B4A63' }}
        >
          Отправить
        </button>
      </form>
    </section>
  );
}
