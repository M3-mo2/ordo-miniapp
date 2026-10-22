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
    /**
     * Recolors the Mini App header bar to a single color (`#RRGGBB`, a
     * `"key"` from the client theme, or `"bg_color"` / `"secondary_bg_color"`).
     * Pass `"bg_color"` to inherit the client theme, or a literal hex to force
     * the bar to match the app's own canvas. Optional: pre-6.1 clients (and a
     * plain browser tab) do not provide it.
     */
    setHeaderColor?: (color: string) => void;
    /**
     * Recolors the area behind the Mini App while it loads. Set alongside
     * `setHeaderColor` so the header and the canvas read as one surface.
     */
    setBackgroundColor?: (color: string) => void;
  }

  interface Window {
    Telegram?: {
      WebApp?: TelegramWebApp;
    };
  }
}
