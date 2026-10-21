"use client";

// app/page.tsx — the bootstrap shell (Task 6).
//
// A client component that calls `useBootstrap()` and renders exactly one
// screen for the current state (docs/miniapp-api.md §8(a) "First open").
//
// Composition points: Ruling F2 keeps this file deliberately small. Task 11
// owns the real `ready` UI (TopBar + Sidebar + ChatThread + Composer + the
// stream hook); Tasks 8/9 own the gate and balance screens. Each screen below
// is a clearly-nameable slot so those tasks replace a single block here rather
// than re-wiring the state machine.

import { OpenInTelegram } from "@/components/open-in-telegram";
import { Skeleton } from "@/components/ui/skeleton";
import { useBootstrap, type BootstrapState } from "@/hooks/use-session";

/** `loading` — the session exchange + `/api/me` + `/api/gate` are in flight. */
function BootstrapLoading() {
  return (
    <main
      data-testid="bootstrap-loading"
      aria-busy="true"
      aria-label="Loading"
      className="flex flex-1 flex-col gap-4 p-6"
    >
      <Skeleton className="h-6 w-40" />
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-24 w-3/4" />
    </main>
  );
}

/**
 * `gate` — placeholder. Task 8 replaces this whole component with the real
 * subscription gate screen (join links + "I've joined — continue").
 */
function GateScreenPlaceholder() {
  return (
    <main
      data-testid="gate-screen"
      className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
    >
      <h1 className="text-xl font-semibold text-foreground">
        Join our channels to continue
      </h1>
      <p className="max-w-xs text-sm text-muted-foreground">
        Subscription gate placeholder — Task 8 composes the channel list and
        the “I’ve joined — continue” button here.
      </p>
    </main>
  );
}

/**
 * `no-balance` — placeholder. Task 9 replaces this whole component with the
 * real balance wall (deep-link back to the bot to top up).
 */
function BalanceWallPlaceholder() {
  return (
    <main
      data-testid="balance-wall"
      className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
    >
      <h1 className="text-xl font-semibold text-foreground">
        Your balance is empty
      </h1>
      <p className="max-w-xs text-sm text-muted-foreground">
        Balance wall placeholder — Task 9 composes the top-up deep-link to the
        bot here.
      </p>
    </main>
  );
}

/**
 * `ready` — the chat-shell composition point (Ruling F2). Task 11 replaces
 * this component body with TopBar + Sidebar + ChatThread + Composer.
 */
function ChatShellPlaceholder({ state }: { state: BootstrapState }) {
  return (
    <main
      data-testid="chat-shell"
      className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
    >
      <h1 className="text-2xl font-semibold tracking-tight text-foreground">
        Ordo
      </h1>
      <p className="max-w-xs text-sm text-muted-foreground">
        Chat shell composition point — Task 11 composes the top bar, sidebar,
        thread and composer here.
      </p>
      {state.balance ? (
        <p className="text-xs text-muted-foreground">
          Balance: ${(state.balance.balance_cents / 100).toFixed(2)}
        </p>
      ) : null}
    </main>
  );
}

/** `error` — shows the machine-readable code from the §3 error envelope. */
function BootstrapError({ state }: { state: BootstrapState }) {
  return (
    <main
      data-testid="bootstrap-error"
      className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
    >
      <h1 className="text-xl font-semibold text-foreground">
        Something went wrong
      </h1>
      <p className="max-w-xs text-sm text-muted-foreground">
        The app could not start. Reopen it from Telegram and try again.
      </p>
      <p className="font-mono text-xs text-muted-foreground">
        {state.error ?? "error"}
      </p>
    </main>
  );
}

export default function Home() {
  const state = useBootstrap();

  switch (state.status) {
    case "loading":
      return <BootstrapLoading />;
    case "no-telegram":
      return <OpenInTelegram />;
    case "gate":
      return <GateScreenPlaceholder />;
    case "no-balance":
      return <BalanceWallPlaceholder />;
    case "ready":
      return <ChatShellPlaceholder state={state} />;
    case "error":
      return <BootstrapError state={state} />;
  }
}
