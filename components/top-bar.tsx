"use client";

import { Menu, Plus, Settings } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "cn";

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
 * The chat top bar (spec §6.1 decision 2): ☰ and `+` grouped top-left, the
 * title centered, and the balance pill plus a settings gear top-right.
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
        "relative flex items-center justify-between gap-2 border-b border-border bg-background px-3 py-2",
        className,
      )}
    >
      <div className="flex items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Conversations"
          onClick={onOpenSidebar}
        >
          <Menu aria-hidden="true" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="New chat"
          onClick={onNewChat}
        >
          <Plus aria-hidden="true" />
        </Button>
      </div>

      <h1
        className="pointer-events-none absolute left-1/2 max-w-[50%] -translate-x-1/2 truncate text-sm font-semibold tracking-tight text-foreground"
        title={title}
      >
        {title}
      </h1>

      <div className="flex items-center gap-1">
        <span
          data-testid="balance-pill"
          className="rounded-full border border-border bg-muted px-2.5 py-1 text-xs font-medium tabular-nums text-foreground"
        >
          {formatCents(balanceCents)}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Settings"
          disabled
        >
          <Settings aria-hidden="true" />
        </Button>
      </div>
    </header>
  );
}
