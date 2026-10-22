// Minimal ambient types for Telegram's WebApp object.
//
// The Mini App is only ever launched inside the Telegram webview, which exposes
// `window.Telegram.WebApp.initData` (docs/miniapp-api.md §2 step 1). That single
// field is all the bootstrap needs, so it is declared here by hand rather than
// pulling in the `@telegram-apps/sdk` dependency (task brief: "Do not add a
// dependency for this").
//
// `initData` has no value outside Telegram; the bootstrap treats an empty/absent
// string as "open this inside Telegram" (plan Global Constraints, off-line
// safety). WebApp is optional throughout because `window.Telegram` is simply
// undefined in a plain browser tab.

export {};

declare global {
  interface TelegramWebApp {
    initData: string;
    /**
     * Tells the Telegram client the Mini App is ready to be shown (hides its
     * loading placeholder). Optional because a plain browser tab — or an older
     * client — may not provide it.
     */
    ready?: () => void;
  }

  interface Window {
    Telegram?: {
      WebApp?: TelegramWebApp;
    };
  }
}
