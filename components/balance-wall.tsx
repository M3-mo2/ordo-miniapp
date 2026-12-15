"use client";

// components/balance-wall.tsx — the balance wall (Task 9).
//
// docs/miniapp-api.md §3 `no_balance` (wallet balance <= 0) and §8(b) step 2
// (`no_balance` → balance wall). The wall is shown whenever the balance is
// exhausted — either from the bootstrap `GET /api/me` or a live `403
// no_balance` — and tells the user how to continue.
//
// §9 non-goal: "No balance top-up inside the Mini App." So the wall never
// tries to sell anything. Its primary action is a **Telegram deep link** back
// to the bot (`NEXT_PUBLIC_BOT_URL`, the only browser-visible env var — Ruling
// F5), opened in a new tab. A secondary action, `onRetry`, re-checks the
// balance after the user has topped up in the bot.
//
// Design (Ruling F2): presentational and parent-driven. This component never
// fetches and never navigates the app; the parent injects `onRetry` and, on
// success, re-runs its own bootstrap. Only `components/balance-wall.tsx` and
// its test are owned by Task 9.

import { httpsUrl } from "@/lib/url";
import { useState } from "react";
import { ExternalLink, Loader2, RotateCcw, Wallet } from "lucide-react";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/button";
import { formatCents } from "@/components/top-bar";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

type BalanceWallProps = {
  /** The exhausted balance in cents (typically `0`, from `GET /api/me`). */
  balanceCents: number;
  /**
   * Re-checks the balance after the user tops up in the bot. Backed by the
   * parent (e.g. re-running bootstrap / `GET /api/me`). May be sync or async;
   * this component never fetches itself.
   */
  onRetry: () => Promise<void> | void;
  className?: string;
};

/**
 * Reads the bot deep link at **render time** so the value is testable.
 *
 * Next inlines `process.env.NEXT_PUBLIC_*` at build time in production; under
 * vitest/jsdom there is no Next transform, so this expression is evaluated
 * against the live `process.env` and `vi.stubEnv` can drive it (see the task
 * report). `undefined`/empty are treated the same: no usable link, so we must
 * not render a broken `href`.
 */
function readBotUrl(): string | undefined {
  const url = process.env.NEXT_PUBLIC_BOT_URL;
  return url && url.trim().length > 0 ? url : undefined;
}

/**
 * The balance wall: explains the block, deep-links to the bot to top up, and
 * offers a retry that re-checks the balance.
 */
export function BalanceWall({
  balanceCents,
  onRetry,
  className,
}: BalanceWallProps) {
  const [pending, setPending] = useState(false);
  const botUrl = httpsUrl(readBotUrl());

  async function handleRetry() {
    if (pending) return;
    setPending(true);
    try {
      await onRetry();
    } finally {
      // Always clear, even if the re-check rejects, so the button is never
      // left permanently disabled.
      setPending(false);
    }
  }

  return (
    <main
      data-testid="balance-wall"
      className={cn(
        "flex flex-1 flex-col items-center justify-center gap-5 p-6 text-center",
        className,
      )}
    >
      <div className="flex size-16 items-center justify-center rounded-2xl bg-primary/10 text-primary ring-1 ring-primary/25">
        <Wallet className="size-7" aria-hidden="true" />
      </div>

      <div className="flex flex-col gap-1.5">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          Out of balance
        </h1>
        <p className="max-w-xs text-sm text-muted-foreground">
          Your wallet balance is empty, so new messages are paused. Top up in
          the Ordo bot, then check again to continue.
        </p>
      </div>

      <Card size="sm" className="w-full max-w-sm text-left">
        <CardHeader>
          <CardTitle>Wallet</CardTitle>
          <CardDescription>You need a positive balance to chat.</CardDescription>
        </CardHeader>
        <CardContent className="flex items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">Current balance</span>
          <span
            data-testid="balance-wall-balance"
            className="rounded-full border border-border bg-muted px-2.5 py-1 text-xs font-medium tabular-nums text-foreground"
          >
            {formatCents(balanceCents)}
          </span>
        </CardContent>
      </Card>

      {botUrl ? (
        <Button asChild size="lg" className="w-full max-w-sm">
          <a href={botUrl} target="_blank" rel="noreferrer noopener">
            Top up in Telegram
            <ExternalLink aria-hidden="true" />
          </a>
        </Button>
      ) : (
        // No usable NEXT_PUBLIC_BOT_URL: never render an empty/false href.
        <p
          data-testid="balance-wall-no-bot-url"
          role="status"
          className="max-w-xs text-sm text-destructive"
        >
          The bot link is not configured. Open the Ordo bot in Telegram
          directly to top up, then check again.
        </p>
      )}

      <Button
        type="button"
        variant="outline"
        size="lg"
        className="w-full max-w-sm"
        aria-busy={pending}
        disabled={pending}
        onClick={handleRetry}
      >
        {pending ? (
          <>
            <Loader2 className="animate-spin" aria-hidden="true" />
            Checking…
          </>
        ) : (
          <>
            <RotateCcw aria-hidden="true" />
            Check again
          </>
        )}
      </Button>
    </main>
  );
}
