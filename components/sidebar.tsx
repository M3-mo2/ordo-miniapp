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

import { useEffect, useRef, useState } from "react";
import { MessageSquarePlus, Plus, X } from "lucide-react";
import { cn } from "@/lib/cn";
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

/** Buckets a newest-first list by age so the sheet reads as sections, not a wall. */
export function groupByAge(
  ordered: Conversation[],
  now: number = Date.now(),
): { label: string; items: Conversation[] }[] {
  const DAY = 86_400_000;
  const buckets: { label: string; items: Conversation[] }[] = [
    { label: "Today", items: [] },
    { label: "Previous 7 days", items: [] },
    { label: "Earlier", items: [] },
  ];
  for (const conversation of ordered) {
    const then = Date.parse(conversation.updated_at);
    // An unparsable date is treated as old rather than dropped.
    const age = Number.isNaN(then) ? Infinity : now - then;
    const bucket = age < DAY ? 0 : age < 7 * DAY ? 1 : 2;
    buckets[bucket].items.push(conversation);
  }
  return buckets.filter((bucket) => bucket.items.length > 0);
}

/**
 * The conversations overlay: a dimmed chat behind a sliding panel with a
 * header, a `+ New` action, and a scrollable list of conversation rows grouped
 * by age. Each row shows the title and a relative time from `updated_at`; the
 * current conversation is marked with `aria-current="true"`.
 */
export function Sidebar(props: SidebarProps) {
  // Unmount when closed (see the overlay-pattern note in the file header), so a
  // closed sheet cannot hold focus or timers. The panel is a separate component
  // because the hooks below may not run conditionally.
  if (!props.open) return null;
  return <SidebarPanel {...props} open />;
}

function SidebarPanel({
  conversations,
  currentId,
  onSelect,
  onNew,
  onClose,
  className,
}: SidebarProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  // A visible relative clock, so an open sheet does not keep claiming
  // "just now" for minutes (the sheet stays mounted while the user reads).
  const [now, setNow] = useState(() => Date.now());
  // The parent passes an inline `onClose`; keep the latest in a ref so the
  // focus/keys effect mounts once (re-running it would re-focus the panel and
  // restore focus on every parent render).
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  // Modal semantics: move focus in, keep Tab inside, close on Escape, and put
  // focus back on the control that opened the sheet.
  useEffect(() => {
    openerRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const panel = panelRef.current;
    panel?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const focusables = panel?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (!focusables || focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      openerRef.current?.focus?.();
    };
  }, []);

  // Newest-first: the server already sorts by `updated_at`, but sorting here
  // makes the component independent of that guarantee.
  const ordered = [...conversations].sort(
    (a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at),
  );
  const groups = groupByAge(ordered, now);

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
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Conversations"
        tabIndex={-1}
        className="safe-top safe-bottom safe-inline relative flex h-full w-80 max-w-[85%] flex-col overflow-hidden border-r border-white/10 bg-[#070707]/[0.98] shadow-[8px_0_40px_-12px_rgba(0,0,0,0.9)] backdrop-blur-xl animate-in slide-in-from-left duration-300"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex items-center justify-between gap-2 px-4 pb-3 pt-4">
          <div className="flex items-baseline gap-2">
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              Chats
            </h2>
            <span
              data-testid="sidebar-count"
              className="text-xs tabular-nums text-white/50"
            >
              {ordered.length}
            </span>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Close conversations"
            className="rounded-full text-white/50 hover:bg-white/10 hover:text-white"
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </Button>
        </header>

        <div className="px-2 pb-2">
          <button
            type="button"
            data-testid="sidebar-new"
            onClick={handleNew}
            className="group flex w-full items-center gap-2.5 rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2.5 text-sm font-medium text-white/90 transition-[background-color,border-color,transform] duration-150 hover:border-white/20 hover:bg-white/[0.08] active:scale-[0.99]"
          >
            <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/35">
              <Plus className="size-3.5" aria-hidden="true" />
            </span>
            New chat
          </button>
        </div>

        <nav
          aria-label="Conversation history"
          className="flex-1 overflow-y-auto px-2 pb-4 [scrollbar-color:rgba(255,255,255,0.18)_transparent] [scrollbar-width:thin] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-white/20 [&::-webkit-scrollbar-track]:bg-transparent"
        >
          {ordered.length === 0 ? (
            <div
              data-testid="sidebar-empty"
              className="flex flex-col items-center gap-3 px-6 py-12 text-center"
            >
              <span className="flex size-12 items-center justify-center rounded-2xl bg-white/[0.04] text-white/45 ring-1 ring-white/10">
                <MessageSquarePlus className="size-5" aria-hidden="true" />
              </span>
              <div className="flex flex-col gap-1">
                <p className="text-sm font-medium text-foreground">
                  No conversations yet
                </p>
                <p className="text-xs leading-relaxed text-white/45">
                  Tap New chat to start your first one.
                </p>
              </div>
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.label}>
                <p className="px-3 pb-1.5 pt-2.5 text-[11px] font-medium uppercase tracking-wider text-white/45">
                  {group.label}
                </p>
                <ul className="flex flex-col gap-1">
                  {group.items.map((conversation) => {
                    const isCurrent = conversation.id === currentId;
                    return (
                      <li key={conversation.id}>
                        <button
                          type="button"
                          data-testid="sidebar-conversation"
                          aria-current={isCurrent ? "true" : undefined}
                          onClick={() => handleSelect(conversation.id)}
                          className={cn(
                            "group relative flex w-full items-center gap-2 rounded-xl px-3 py-2.5 text-left transition-colors duration-150",
                            isCurrent
                              ? "bg-amber-500/[0.10] ring-1 ring-inset ring-amber-500/25"
                              : "hover:bg-white/[0.05]",
                          )}
                        >
                          {isCurrent ? (
                            <span
                              aria-hidden="true"
                              className="absolute left-0 top-1/2 h-5 w-0.5 -translate-y-1/2 rounded-r-full bg-amber-500"
                            />
                          ) : null}
                          <span
                            className={cn(
                              "min-w-0 flex-1 truncate text-sm",
                              isCurrent
                                ? "font-semibold text-white"
                                : "font-medium text-white/75 group-hover:text-white",
                            )}
                          >
                            {conversation.title}
                          </span>
                          <span className="shrink-0 text-[11px] tabular-nums text-white/50">
                            {formatRelativeTime(conversation.updated_at, now)}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))
          )}
        </nav>
      </div>
    </div>
  );
}
