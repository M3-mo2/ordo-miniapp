// The Telegram WebApp SDK is vendored, not loaded from telegram.org.
//
// The old `<Script src="https://telegram.org/js/telegram-web-app.js">` had no
// SRI and no crossorigin: a compromise of that origin (or any hop that could
// rewrite it) would run arbitrary JavaScript in the app's own origin, with the
// session cookie attached. The file is now served from this origin, the URL is
// stable, and SRI makes an accidental local edit fail loudly instead of
// silently shipping a different SDK.
//
// `public/telegram-web-app.js` is the exact bytes downloaded from
// `https://telegram.org/js/telegram-web-app.js?59` (Telegram SDK build 59).
// `lib/__tests__/telegram-sdk.test.ts` recomputes the hash from the file.

export const TELEGRAM_SDK_SRC = "/telegram-web-app.js";

export const TELEGRAM_SDK_INTEGRITY =
  "sha384-Vfd/BDDodKSHihoWEYUp7viIzknmkv8bWNw7o3LJsq4ziOpCagWvXEZLJH5cAgh0";
