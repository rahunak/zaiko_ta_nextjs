import type { Metadata } from "next";
import Script from "next/script";
import { getCspNonce } from "@/lib/csp";
import { Inter, Playfair_Display } from "next/font/google";
import YandexMetrika from "@/components/YandexMetrika";
import GoogleAnalytics from "@/components/GoogleAnalytics";
import PhoneClickTracker from "@/components/PhoneClickTracker";
import ConversionTracker from "@/components/ConversionTracker";
import "./globals.css";

// AI-чат модуля (JTBD_llm_module): вся логика диалога в embed.js модуля,
// сайт только грузит скрипт. Домен сайта должен быть разрешён в модуле.
const AI_CHAT_SRC = process.env.NEXT_PUBLIC_AI_CHAT_SRC ?? "https://chat.zaiko.by/embed.js";
const AI_CHAT_WIDGET_KEY = process.env.NEXT_PUBLIC_AI_CHAT_WIDGET_KEY ?? "";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
  weight: ["300", "400", "500", "600"],
  display: "swap",
});

const playfair = Playfair_Display({
  variable: "--font-playfair",
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  style: ["normal", "italic"],
  display: "swap",
});

export const metadata: Metadata = {
  metadataBase: new URL('https://zaiko.by'),
  title: "Брови и ламинирование ресниц в Крупках — Зайко Татьяна | удобно добраться из Толочина, Новолукомля, Борисова",
  description: "Ламинирование ресниц (от 50 BYN), долговременная укладка и коррекция бровей в Крупках. 5+ лет опыта, гипоаллергенные составы, рейтинг 4.5★ на Яндекс Картах. Удобно приезжать из Толочина (40 км), Новолукомля (52 км) и Борисова (~70 км). Мастер Зайко Татьяна.",
  keywords: ["ламинирование ресниц Крупки", "долговременная укладка бровей", "мастер бровист Крупки", "коррекция бровей Крупки", "брови Толочин", "ламинирование бровей Новолукомль", "брови Борисов", "Зайко Татьяна", "beauty мастер Крупки"],
  alternates: {
    canonical: 'https://zaiko.by',
  },
  verification: {
    yandex: '5b014f5d4ea4bb79',
    google: 'XUrscGobjOcPO2HImTiKv4XxWZTtTlIYyVP8YrDx2ig',
  },
  openGraph: {
    title: "Зайко Татьяна — Брови и ламинирование ресниц в Крупках",
    description: "Ламинирование ресниц и долговременная укладка бровей в Крупках — приём в кабинете по ул. Советской, 49. Клиентки из Толочина, Новолукомля и Борисова легко доберутся. 5+ лет опыта, гипоаллергенные составы, 4.5★ на Яндекс Картах.",
    type: "website",
    locale: "ru_RU",
    url: 'https://zaiko.by',
    siteName: "Зайко Татьяна Beauty Master",
    images: [
      {
        url: "/images/og_image.webp",
        width: 1200,
        height: 630,
        alt: "Зайко Татьяна — мастер по ресницам и бровям в Крупках",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "Зайко Татьяна — Брови и ламинирование ресниц в Крупках",
    description: "Ламинирование ресниц и долговременная укладка бровей в Крупках. Кабинет удобно расположен для клиенток из Толочина, Новолукомля и Борисова.",
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      'max-video-preview': -1,
      'max-image-preview': 'large',
      'max-snippet': -1,
    },
  },
};

export default async function RootLayout({ children }: LayoutProps<"/">) {
  const isProduction = process.env.NODE_ENV === 'production';
  const nonce = await getCspNonce();

  return (
    <html
      lang="ru"
      className={`${inter.variable} ${playfair.variable}`}
    >
      <body>
        {children}

        {/* Яндекс.Метрика — поведенческие факторы Яндекса. Отложенная загрузка,
            не влияет на TBT. Номер счётчика вписать в components/YandexMetrika.tsx. */}
        {isProduction && <YandexMetrika enabled={isProduction} />}

        {/* GA4 — отложенная загрузка. ID вписать в components/GoogleAnalytics.tsx */}
        {isProduction && <GoogleAnalytics enabled={isProduction} />}

        {/* Глобальный трекер кликов по телефонным ссылкам → GA4 tel_click */}
        {isProduction && <PhoneClickTracker />}

        {/* Конверсии: WhatsApp/Viber/Telegram/DIKIDI/Instagram → GA4 */}
        {isProduction && <ConversionTracker />}

        {/* AI-администратор: виджет модуля JTBD_llm_module (embed.js) */}
        <Script
          id="ai-chat-embed"
          src={AI_CHAT_SRC}
          data-tenant={AI_CHAT_WIDGET_KEY || undefined}
          data-title="AI-администратор"
          data-subtitle="zaiko.by"
          data-accent="#8B4A63"
          data-label="Спросить AI-администратора"
          strategy="afterInteractive"
          nonce={nonce}
        />
      </body>
    </html>
  );
}
