import { Send } from "lucide-react";
import { cn } from "cn";

/**
 * The `no-telegram` screen (Task 6).
 *
 * Rendered whenever `window.Telegram.WebApp.initData` is empty, i.e. the page
 * was opened in a plain browser rather than inside the Telegram webview
 * (docs/miniapp-api.md §2 step 1). The plan's off-line safety rule is explicit:
 * the app must show a clear message here and **never a blank screen**.
 *
 * This component is presentational only — it has no props and no hooks — so it
 * can be reused at any breakpoint of the bootstrap flow.
 */
export function OpenInTelegram({ className }: { className?: string }) {
  return (
    <main
      data-testid="open-in-telegram"
      className={cn(
        "flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center",
        className,
      )}
    >
      <div className="flex size-14 items-center justify-center rounded-full bg-primary/10 text-primary">
        <Send className="size-6" aria-hidden="true" />
      </div>
      <h1 className="text-xl font-semibold tracking-tight text-foreground">
        Open this inside Telegram
      </h1>
      <p className="max-w-xs text-sm text-muted-foreground">
        This Mini App only works inside the Telegram webview. Open it from the
        Ordo bot in Telegram to start chatting.
      </p>
    </main>
  );
}
