import type { Metadata } from "next";
import { Geist, IBM_Plex_Sans_Arabic } from "next/font/google";
import Script from "next/script";
import { ToastHost } from "@/components/toast-host";
import "./globals.css";

const geist = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
  display: "swap",
});

const plexArabic = IBM_Plex_Sans_Arabic({
  variable: "--font-arabic-sans",
  subsets: ["arabic"],
  weight: ["400", "500", "600", "700"],
  display: "swap",
});

export const metadata: Metadata = {
  title: "Ordo",
  description:
    "Ordo — a ChatGPT-style chat interface for the Ordo Telegram bot.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      dir="ltr"
      className={`dark ${geist.variable} ${plexArabic.variable} h-full antialiased`}
    >
      <body className="flex h-[100dvh] flex-col overflow-hidden">
        {/*
          Telegram's WebApp SDK. `beforeInteractive` in the root layout loads it
          from the initial server HTML, before any Next.js hydration, so
          `window.Telegram.WebApp` (and its `initData`) is available to the
          bootstrap. Without this the app is never recognized as running inside
          Telegram and shows the "Open this inside Telegram" fallback.
        */}
        <Script
          src="https://telegram.org/js/telegram-web-app.js"
          strategy="beforeInteractive"
        />
        {children}
        {/* The single app-wide toast surface. Every `toast.*` in the composer
            and the stream hook — upload refusals, `busy`, `insufficient_funds`
            — renders here; before this mount those calls were silent. */}
        <ToastHost />

      </body>
    </html>
  );
}
