"use client";

import { Menu, Plus, Settings, Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";

/**
 * Formats a cents amount as a USD string, e.g. `250` → `"$2.50"`.
 *
 * Exported as a named pure function so the money rendering can be unit-tested
 * without rendering the bar (the balance pill uses the same value).
 */
export function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

type TopBarProps = {
  /** Conversation title shown centered in the bar. */
  title: string;
  /** Wallet balance in cents, rendered as `$X.XX` (spec decision 14). */
  balanceCents: number;
  /** Opens the conversations sidebar (☰). */
  onOpenSidebar: () => void;
  /** Starts a new conversation (`+`). */
  onNewChat: () => void;
  className?: string;
};

/**
 * The chat top bar: ☰ and `+` in a segmented capsule top-left, the title
 * centered (on wider screens), and a balance pill plus a settings gear
 * top-right. A translucent blurred surface with hairline-separated control
 * clusters keeps it feeling modern against the scrolling thread.
 *
 * The settings gear is a v1 placeholder — visible but inert (spec decision 5),
 * so it is rendered disabled and carries no handler.
 */
export function TopBar({
  title,
  balanceCents,
  onOpenSidebar,
  onNewChat,
  className,
}: TopBarProps) {
  return (
    <header
      data-testid="top-bar"
      className={cn(
        "relative z-10 flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background/80 px-2 py-2 backdrop-blur-xl supports-[backdrop-filter]:bg-background/55 sm:px-3",
        className,
      )}
    >
      {/* Left: a single segmented capsule so ☰ and + read as one control. */}
      <div className="flex items-center gap-0.5 rounded-xl border border-border/60 bg-muted/40 p-0.5 shadow-sm">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Conversations"
          onClick={onOpenSidebar}
        >
          <Menu aria-hidden="true" />
        </Button>
        <span className="h-4 w-px bg-border/70" aria-hidden="true" />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="New chat"
          onClick={onNewChat}
        >
          <Plus aria-hidden="true" />
        </Button>
      </div>

      <h1
        className="pointer-events-none absolute left-1/2 hidden max-w-[45%] -translate-x-1/2 truncate text-sm font-semibold tracking-tight text-foreground sm:block"
        title={title}
      >
        {title}
      </h1>

      <div className="flex items-center gap-1.5">
        <span
          data-testid="balance-pill"
          className="inline-flex h-7 items-center gap-1.5 rounded-full border border-primary/25 bg-primary/10 pr-3 pl-1.5 text-xs font-semibold tabular-nums text-foreground shadow-sm"
        >
          <span className="flex size-4.5 items-center justify-center rounded-full bg-primary/20">
            <Wallet className="size-3 text-primary" aria-hidden="true" />
          </span>
          {formatCents(balanceCents)}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Settings"
          disabled
        >
          <Settings aria-hidden="true" />
        </Button>
      </div>
    </header>
  );
}
