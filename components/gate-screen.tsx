"use client";

// components/gate-screen.tsx — the subscription gate (Task 8).
//
// docs/miniapp-api.md §8(a) steps 2-3: when `GET /api/gate` answers
// `subscribed: false`, the app shows this screen — one row per pending channel
// with a Join link, plus an "I've joined — continue" button that re-runs the
// live check (`POST /api/gate/check`).
//
// Design: the component owns the *action* — it calls `POST /api/gate/check`
// itself (the contract's live re-check, §8(a) step 3) — and reflects the
// outcome it gets back:
//   - admitted (`subscribed: true`) → show a brief success state and ask the
//     parent (`onRecheck`) to re-evaluate `useBootstrap`, which switches to
//     the chat shell.
//   - not subscribed → stay on the blocked screen, refreshed with the
//     `channels` from the check response, and explain that one is still
//     missing.
//   - error (network/5xx/unparsable) → show a retry affordance; never a silent
//     no-op.
// The parent still owns navigation (Ruling F2), so it injects `onRecheck`
// only for the post-admission bootstrap refresh.

import { useState } from "react";
import { CheckCircle2, ExternalLink, Loader2, Send } from "lucide-react";
import { cn } from "@/lib/cn";
import { httpsUrl } from "@/lib/url";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import type { GateState } from "@/lib/types";

type GateScreenProps = {
  /** The pending gate from `GET /api/gate` (`subscribed: false`). */
  gate: GateState;
  /**
   * Re-evaluates `useBootstrap` after an admitted check, so the parent can
   * switch to the chat shell. Injected by the parent.
   */
  onRecheck: () => Promise<boolean>;
  className?: string;
};

/**
 * `idle` → ready to check; `pending` → check in flight; success/still-blocked
 * after an answer; `error` → the check itself failed (retry offered).
 */
type RecheckStatus = "idle" | "pending" | "success" | "still-blocked" | "error";

/**
 * The blocked screen: explain the gate, list every pending channel with a Join
 * link, and offer the recheck button. See the file header for the outcome
 * design.
 */
export function GateScreen({ gate, onRecheck, className }: GateScreenProps) {
  const [status, setStatus] = useState<RecheckStatus>("idle");
  // The check response can refresh the pending list; until it does, show the
  // snapshot the parent was given.
  const [checkedChannels, setCheckedChannels] = useState<
    GateState["channels"] | null
  >(null);
  const channels = checkedChannels ?? gate.channels;
  const pending = status === "pending";

  async function handleRecheck() {
    if (pending) return;
    setStatus("pending");

    let next: GateState;
    try {
      const res = await fetch("/api/gate/check", {
        method: "POST",
        credentials: "include",
      });
      if (!res.ok) {
        setStatus("error");
        return;
      }
      next = (await res.json()) as GateState;
    } catch {
      setStatus("error");
      return;
    }

    if (typeof next?.subscribed !== "boolean") {
      setStatus("error");
      return;
    }

    if (next.subscribed) {
      // In: show success while the parent's bootstrap re-evaluation switches
      // the shell.
      setStatus("success");
      try {
        await onRecheck();
      } catch {
        // The parent's own guard should make this unreachable; a rejection
        // must not leave the button stuck pending.
      }
      return;
    }

    // Still gated: refresh the list from the check response (channels appears
    // only on not_subscribed) and keep the blocked screen.
    setCheckedChannels(
      Array.isArray((next as { channels?: unknown }).channels)
        ? next.channels
        : [],
    );
    setStatus("still-blocked");
  }

  return (
    <main
      data-testid="gate-screen"
      className={cn(
        "flex flex-1 flex-col items-center justify-center gap-5 p-6 text-center",
        className,
      )}
    >
      <div className="flex size-16 items-center justify-center rounded-2xl bg-primary/10 text-primary ring-1 ring-primary/25">
        <Send className="size-7" aria-hidden="true" />
      </div>

      <div className="flex flex-col gap-1.5">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          Join our channels to continue
        </h1>
        <p className="max-w-xs text-sm text-muted-foreground">
          Ordo is available to members only. Join the channel
          {channels.length === 1 ? "" : "s"} below, then tap the button to
          continue.
        </p>
      </div>

      <Card size="sm" className="w-full max-w-sm text-left">
        <CardHeader>
          <CardTitle>Required channels</CardTitle>
          <CardDescription>
            {channels.length === 0
              ? "Nothing is pending right now."
              : "Open each channel and tap Join, then come back here."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {channels.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No channels to join — tap continue to re-check your membership.
            </p>
          ) : (
            channels.map((channel, index) => {
              // `channel.url` comes from Ordo's channel record, not from us:
              // a `javascript:`/`data:` value would land in our own origin's
              // href with the session cookie live. httpsUrl() drops it and the
              // row degrades to a label instead of a link.
              const href = httpsUrl(channel.url);
              return (
                <div key={channel.target} className="flex flex-col gap-3">
                  {index > 0 ? <Separator /> : null}
                  <div className="flex items-center justify-between gap-3">
                    <span className="min-w-0 truncate text-sm font-medium text-foreground">
                      {channel.title}
                    </span>
                    {href ? (
                      <Button asChild variant="outline" size="sm">
                        <a href={href} target="_blank" rel="noreferrer noopener">
                          Join
                          <ExternalLink aria-hidden="true" />
                        </a>
                      </Button>
                    ) : (
                      <span
                        data-testid="gate-channel-unavailable"
                        className="shrink-0 text-xs text-muted-foreground"
                      >
                        Link unavailable
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </CardContent>
      </Card>

      {status === "still-blocked" ? (
        <p
          data-testid="gate-still-blocked"
          role="status"
          className="max-w-xs text-sm text-destructive"
        >
          Still not subscribed — you may have missed a channel. Join every
          channel above, then try again.
        </p>
      ) : null}

      {status === "success" ? (
        <p
          data-testid="gate-success"
          role="status"
          className="flex items-center gap-1.5 text-sm font-medium text-primary"
        >
          <CheckCircle2 className="size-4" aria-hidden="true" />
          You&apos;re in — taking you to the chat.
        </p>
      ) : null}

      {status === "error" ? (
        <p
          data-testid="gate-check-error"
          role="alert"
          className="max-w-xs text-sm text-destructive"
        >
          Couldn&apos;t check your membership. Check your connection and try
          again.
        </p>
      ) : null}

      <Button
        type="button"
        size="lg"
        className="w-full max-w-sm"
        aria-busy={pending}
        disabled={pending}
        onClick={handleRecheck}
      >
        {pending ? (
          <>
            <Loader2 className="animate-spin" aria-hidden="true" />
            Checking…
          </>
        ) : status === "error" ? (
          "Try again"
        ) : (
          "I've joined — continue"
        )}
      </Button>
    </main>
  );
}
