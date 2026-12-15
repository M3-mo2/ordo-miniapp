import { ExternalLink, Send } from "lucide-react";
import { cn } from "@/lib/cn";
import { httpsUrl } from "@/lib/url";
import { Button } from "@/components/ui/button";

/**
 * Reads the bot deep link at render time so it is testable. Next inlines
 * `NEXT_PUBLIC_*` at build time; under vitest/jsdom there is no Next transform,
 * so `vi.stubEnv` can drive it.
 */
function readBotUrl(): string | undefined {
  const url = process.env.NEXT_PUBLIC_BOT_URL;
  return url && url.trim().length > 0 ? url : undefined;
}

/**
 * The `no-telegram` screen (Task 6; hardened by the session-binding fix).
 *
 * Rendered whenever `window.Telegram.WebApp.initData` is empty, i.e. the page
 * was opened in a plain browser rather than inside the Telegram webview
 * (docs/miniapp-api.md §2 step 1). No `/api/session` call is made in this state:
 * there is no real launch to exchange. The screen is explicit about that and
 * offers the bot link the balance wall already uses.
 */
export function OpenInTelegram({ className }: { className?: string }) {
  const botUrl = httpsUrl(readBotUrl());

  return (
    <main
      data-testid="open-in-telegram"
      className={cn(
        "flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center",
        className,
      )}
    >
      <div className="flex size-16 items-center justify-center rounded-2xl bg-primary/10 text-primary ring-1 ring-primary/25">
        <Send className="size-7" aria-hidden="true" />
      </div>
      <h1 className="text-xl font-semibold tracking-tight text-foreground">
        Open this inside Telegram
      </h1>
      <p className="max-w-xs text-sm text-muted-foreground">
        This Mini App only works inside the Telegram webview. Open it from the
        Ordo bot in Telegram to start chatting.
      </p>
      {botUrl ? (
        <Button asChild size="lg" className="w-full max-w-sm">
          <a
            data-testid="open-in-telegram-bot"
            href={botUrl}
            target="_blank"
            rel="noreferrer noopener"
          >
            Open in Telegram
            <ExternalLink aria-hidden="true" />
          </a>
        </Button>
      ) : null}
    </main>
  );
}
