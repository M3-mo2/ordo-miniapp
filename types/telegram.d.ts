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

/** The native back button Telegram draws in the Mini App header. */
interface TelegramBackButton {
  isVisible?: boolean;
  show?: () => void;
  hide?: () => void;
  onClick?: (callback: () => void) => void;
  offClick?: (callback: () => void) => void;
}

/** Device safe-area insets in CSS pixels (Bot API 8.0+). */
interface TelegramSafeAreaInset {
  top?: number;
  bottom?: number;
  left?: number;
  right?: number;
}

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
    /**
     * Expands the Mini App to the full available height. `isExpanded` lets us
     * skip the call when the client already opened it expanded. Both optional:
     * older clients and plain browser tabs do not provide them.
     */
    isExpanded?: boolean;
    expand?: () => void;
    /**
     * Stops an upward drag inside the app from minimizing/closing the Mini App
     * (Bot API 7.7+). Optional for older clients.
     */
    disableVerticalSwipes?: () => void;
    /** The stable viewport height in CSS pixels, ignoring transient chrome. */
    viewportStableHeight?: number;
    /** The current viewport height in CSS pixels. */
    viewportHeight?: number;
    /** Device safe-area insets (notch/home indicator). */
    safeAreaInset?: TelegramSafeAreaInset;
    /** Inset available for content inside the Telegram chrome. */
    contentSafeAreaInset?: TelegramSafeAreaInset;
    /**
     * SDK event subscription (`viewportChanged`, `safeAreaChanged`, …). Pass
     * the same handler to `offEvent` to unsubscribe.
     */
    onEvent?: (eventType: string, eventHandler: () => void) => void;
    offEvent?: (eventType: string, eventHandler: () => void) => void;
    /** The client's native back button. */
    BackButton?: TelegramBackButton;
    /**
     * Shows the client's **native** download prompt for a file (Bot API 8.0+).
     *
     * This is the only way to save a file inside the Telegram webview: an
     * `<a download>`/Blob save is ignored there. `url` must be absolute HTTPS
     * (`https://core.telegram.org/bots/webapps#downloadfileparams`), and the
     * response should carry `Content-Disposition: attachment` plus
     * `Access-Control-Allow-Origin: https://web.telegram.org` (set by our proxy
     * route). Optional callbacks/older clients simply fall back to the browser
     * save.
     */
    downloadFile?: (
      params: { url: string; file_name?: string },
      callback?: (accepted: boolean) => void,
    ) => void;
  }

  interface Window {
    Telegram?: {
      WebApp?: TelegramWebApp;
    };
  }
}
