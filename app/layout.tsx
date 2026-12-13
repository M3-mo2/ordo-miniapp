import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { Geist, IBM_Plex_Sans_Arabic } from "next/font/google";
import Script from "next/script";
import { Suspense, type ReactNode } from "react";
import { SkinProvider } from "@/components/skins/skin-provider";
import { resolveSkin } from "@/lib/skins";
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

/**
 * Resolve the skin on the server. The cookie is httpOnly, so this is the only
 * place that can read the QA preview switch; the build env is inlined at build
 * time. Reading `cookies()` is request-time data, so the boundary is wrapped in
 * `<Suspense>` below: the document shell still prerenders, while the skin (and
 * the page it wraps) streams per request.
 */
async function ResolvedSkin({ children }: { children: ReactNode }) {
  const [cookie, header] = await Promise.all([
    cookies().then((store) => store.get("ordo_skin")?.value ?? null),
    headers(),
  ]);
  const skin = resolveSkin({
    env: process.env.NEXT_PUBLIC_UI_SKIN,
    cookie,
    query: header.get("x-ordo-skin-query"),
    previewEnabled: process.env.NEXT_PUBLIC_SKIN_PREVIEW === "1",
  });
  return <SkinProvider skin={skin}>{children}</SkinProvider>;
}

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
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
        <Suspense fallback={null}>
          <ResolvedSkin>{children}</ResolvedSkin>
        </Suspense>
      </body>
    </html>
  );
}
