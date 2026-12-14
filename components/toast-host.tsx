"use client";

// components/toast-host.tsx — the one visible surface for `lib/toast`.
//
// Mounted once from the root layout. It subscribes with
// `useSyncExternalStore`, so a toast fired from anywhere (the composer's upload
// refusal, the stream hook's `busy`) appears without a provider and without
// pulling a toast library into the first-load bundle. `error` is assertive
// (`role="alert"`); everything else is polite (`role="status"`).

import { AlertCircle, Check, Info, X } from "lucide-react";
import { useSyncExternalStore } from "react";
import { cn } from "@/lib/utils";
import {
  dismiss,
  getServerToasts,
  getToasts,
  subscribeToasts,
  type ToastKind,
} from "@/lib/toast";

const ICONS = {
  error: AlertCircle,
  success: Check,
  info: Info,
  warning: Info,
} as const;

const TONES: Record<ToastKind, string> = {
  error: "text-destructive",
  success: "text-emerald-400",
  info: "text-foreground",
  warning: "text-amber-400",
};

export function ToastHost() {
  const toasts = useSyncExternalStore(
    subscribeToasts,
    getToasts,
    getServerToasts,
  );

  if (toasts.length === 0) return null;

  return (
    <div
      data-testid="toast-host"
      // D9: the host sits above the conversation at the top edge, so a toast can
      // never cover the composer (which owns the bottom of the shell).
      className="pointer-events-none fixed inset-x-0 top-[calc(0.5rem+env(safe-area-inset-top,0px))] z-[60] flex flex-col items-center gap-2 px-3"
    >
      {toasts.map((item) => {
        const Icon = ICONS[item.kind];
        return (
          <div
            key={item.id}
            data-toast={item.kind}
            role={item.kind === "error" ? "alert" : "status"}
            className={cn(
              "pointer-events-auto flex w-full max-w-sm items-start gap-2 rounded-lg border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-lg",
              "animate-in fade-in slide-in-from-bottom-2 duration-150 motion-reduce:animate-none",
            )}
          >
            <Icon
              className={cn("mt-0.5 size-3.5 shrink-0", TONES[item.kind])}
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1">{item.message}</span>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => dismiss(item.id)}
              className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
