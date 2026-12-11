"use client";

// components/sidebar.tsx — the conversation sidebar (Task 10).
//
// spec §2 "Conversation sidebar": a list of conversations with title +
// relative time, click to switch, "+ New" to start a new conversation.
// docs/miniapp-api.md §4/§7: rows render the conversation meta object
// `{ id, title, created_at, updated_at, message_count }`, **newest-first by
// `updated_at`**.
//
// Design (Ruling F2/F3): this component is **presentational and parent-driven**.
// It never fetches and never owns the selected conversation; it renders the
// list it is handed and calls the injected `onSelect` / `onNew` / `onClose`.
// Task 11 composes it into `app/page.tsx` (which this task must not edit).
//
// Overlay pattern (the simplest correct one): `open === false` returns `null`,
// so the panel and its backdrop are **unmounted**, not merely hidden — an
// inert-but-present overlay is a click-capture / focus hazard. The backdrop is
// a `<button>` covering the viewport under the panel, so tapping the dimmed
// chat behind closes the sheet; the panel stops propagation so clicks inside it
// never reach the backdrop. `role="dialog"` + `aria-modal="true"` name the
// sheet for screen readers.

import { ArrowUpRight, MessageSquarePlus, Plus, X } from "lucide-react";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import type { Conversation } from "@/lib/types";
/** Above this many days an older timestamp is shown as a date, not "Nd ago". */
const RELATIVE_DAY_LIMIT = 7;

/**
 * Renders a timestamp as a short relative string for a conversation row.
 *
 * Pure and dependency-free (no date library): `"just now"` under a minute,
 * `"5m ago"` / `"3h ago"` / `"2d ago"` up to a week, then a short date
 * (`"Mar 1"`, with the year when it differs from `now`'s year). A future
 * timestamp (clock skew) clamps to `"just now"`; an unparsable string yields
 * `""` so a bad row degrades quietly instead of showing `Invalid Date`.
 *
 * `now` is injectable (milliseconds since epoch) so the thresholds are
 * deterministic in tests; it defaults to the current time.
 */
export function formatRelativeTime(
  iso: string,
  now: number = Date.now(),
): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";

  const seconds = Math.floor((now - then) / 1000);
  if (seconds < 60) return "just now";

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  if (days <= RELATIVE_DAY_LIMIT) return `${days}d ago`;

  // Older than a week: show a calendar date instead of ever-growing "Nd ago".
  const thenDate = new Date(then);
  const nowDate = new Date(now);
  const sameYear = thenDate.getFullYear() === nowDate.getFullYear();
  return thenDate.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

type SidebarProps = {
  /** Conversations to render; sorted newest-first here by `updated_at`. */
  conversations: Conversation[];
  /** The selected conversation id, or `null` when none is selected. */
  currentId: string | null;
  /** Switch to a conversation; then the sidebar closes. */
  onSelect: (id: string) => void;
  /** Start a new conversation; then the sidebar closes. */
  onNew: () => void;
  /** Whether the overlay is shown. `false` unmounts it entirely. */
  open: boolean;
  /** Close the overlay (backdrop tap, ✕, or after select/new). */
  onClose: () => void;
  className?: string;
};

/**
 * The conversations overlay: a dimmed chat behind a sliding panel with a
 * header, a `+ New` action, and a scrollable list of conversation rows. Each
 * row shows the title and a relative time from `updated_at`; the current
 * conversation is marked with `aria-current="true"`.
 */
export function Sidebar({
  conversations,
  currentId,
  onSelect,
  onNew,
  open,
  onClose,
  className,
}: SidebarProps) {
  // Unmount when closed (see the overlay-pattern note in the file header).
  if (!open) return null;

  // Newest-first: the server already sorts by `updated_at`, but sorting here
  // makes the component independent of that guarantee.
  const ordered = [...conversations].sort(
    (a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at),
  );

  function handleSelect(id: string) {
    onSelect(id);
    onClose();
  }

  function handleNew() {
    onNew();
    onClose();
  }

  return (
    <div
      data-testid="sidebar"
      className={cn("fixed inset-0 z-50 flex", className)}
    >
      {/* Dimmed chat behind: a full-viewport button so the tap target matches
          what the user sees. `aria-label` gives it an accessible name. */}
      <button
        type="button"
        data-testid="sidebar-backdrop"
        aria-label="Close conversations"
        onClick={onClose}
        className="absolute inset-0 bg-black/60 backdrop-blur-sm animate-in fade-in duration-200"
      />

      {/* The panel itself: stops clicks from falling through to the backdrop. */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Conversations"
        className="safe-top safe-bottom safe-inline relative flex h-full w-80 max-w-[85%] flex-col overflow-hidden border-r border-border bg-background/95 shadow-2xl backdrop-blur-xl animate-in slide-in-from-left duration-300"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold tracking-tight text-foreground">
            Conversations
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close conversations"
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </Button>
        </header>

        <div className="border-b border-border p-3">
          <Button
            type="button"
            data-testid="sidebar-new"
            variant="outline"
            className="w-full justify-start"
            onClick={handleNew}
          >
            <Plus aria-hidden="true" />
            New
          </Button>
        </div>

        <nav
          aria-label="Conversation history"
          className="flex-1 overflow-y-auto p-2"
        >
          {ordered.length === 0 ? (
            <div
              data-testid="sidebar-empty"
              className="flex flex-col items-center gap-2 px-4 py-10 text-center"
            >
              <MessageSquarePlus
                className="size-6 text-muted-foreground"
                aria-hidden="true"
              />
              <p className="text-sm font-medium text-foreground">
                No conversations yet
              </p>
              <p className="text-xs text-muted-foreground">
                Tap New to start your first chat.
              </p>
            </div>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {ordered.map((conversation) => {
                const isCurrent = conversation.id === currentId;
                return (
                  <li key={conversation.id}>
                    <button
                      type="button"
                      data-testid="sidebar-conversation"
                      aria-current={isCurrent ? "true" : undefined}
                      onClick={() => handleSelect(conversation.id)}
                      className={cn(
                        "flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-muted",
                        isCurrent && "bg-amber-500/10",
                      )}
                    >
                      <span
                        className={cn(
                          "min-w-0 flex-1 truncate text-sm font-medium",
                          isCurrent ? "text-amber-500" : "text-foreground",
                        )}
                      >
                        {conversation.title}
                      </span>
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        {formatRelativeTime(conversation.updated_at)}
                      </span>
                      {isCurrent ? (
                        <ArrowUpRight
                          className="size-3.5 shrink-0 text-amber-500"
                          aria-hidden="true"
                        />
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </nav>
      </div>
    </div>
  );
}
