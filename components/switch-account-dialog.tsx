"use client";

import { useState } from "react";
import { AlertCircle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";

type SwitchAccountDialogProps = {
  /** Replace the existing session with the incoming Telegram account. */
  onConfirm: () => Promise<unknown>;
  /** Keep the existing session and continue as the already-signed-in user. */
  onCancel: () => Promise<unknown>;
};

/**
 * The `switch_required` confirmation (security review finding 5). The session
 * route refuses to replace a live session for a different `initData` user until
 * this dialog is answered; it is never auto-confirmed.
 */
export function SwitchAccountDialog({
  onConfirm,
  onCancel,
}: SwitchAccountDialogProps) {
  const [pending, setPending] = useState<"confirm" | "cancel" | null>(null);

  async function choose(action: "confirm" | "cancel") {
    if (pending !== null) return;
    setPending(action);
    try {
      await (action === "confirm" ? onConfirm() : onCancel());
    } finally {
      setPending(null);
    }
  }

  return (
    <main
      data-testid="switch-account-dialog"
      className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center"
    >
      <div className="flex size-16 items-center justify-center rounded-2xl bg-primary/10 text-primary ring-1 ring-primary/25">
        <AlertCircle className="size-7" aria-hidden="true" />
      </div>
      <h1 className="text-xl font-semibold tracking-tight text-foreground">
        Switch account?
      </h1>
      <p className="max-w-xs text-sm text-muted-foreground">
        This browser is already signed in as another account. Switching replaces
        that session with the account that opened this Mini App.
      </p>
      <div className="flex w-full max-w-sm flex-col gap-2">
        <Button
          type="button"
          size="lg"
          aria-busy={pending === "confirm"}
          disabled={pending !== null}
          onClick={() => void choose("confirm")}
        >
          {pending === "confirm" ? (
            <>
              <Loader2 className="animate-spin" aria-hidden="true" />
              Switching…
            </>
          ) : (
            "Switch account"
          )}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="lg"
          aria-busy={pending === "cancel"}
          disabled={pending !== null}
          onClick={() => void choose("cancel")}
        >
          {pending === "cancel" ? (
            <>
              <Loader2 className="animate-spin" aria-hidden="true" />
              Keeping…
            </>
          ) : (
            "Keep current account"
          )}
        </Button>
      </div>
    </main>
  );
}
