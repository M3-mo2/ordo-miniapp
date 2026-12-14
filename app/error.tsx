"use client";

// app/error.tsx — the route error boundary's fallback.
//
// Next replaces the page segment with this component when a client or server
// render throws below the root layout. Copy is Arabic-first with an English
// line underneath, matching the direction-aware chat UI. The thrown error's
// `message` is deliberately never rendered: it can carry upstream detail (the
// client-side analogue of the server's `errorBody()` rule). `digest` is the
// only safe identifier, and it is what makes a report traceable in the logs.

import { AlertCircle, RotateCcw, Send } from "lucide-react";
import { cn } from "cn";
import { Button } from "@/components/ui/button";

type ErrorLike = {
  digest?: unknown;
};

/** Reads only the server-generated digest; never `message`. */
function readDigest(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const digest = (error as ErrorLike).digest;
  if (typeof digest === "string" && digest.trim() !== "") return digest;
  if (typeof digest === "number") return String(digest);
  return null;
}

export type ErrorScreenProps = {
  /** The thrown value forwarded by Next's error boundary. */
  error: unknown;
  /** Clears the boundary and re-renders the segment (Next's `reset`). */
  reset?: () => void;
  /** Next 16's stable name for the same recovery action. */
  retry?: () => void;
  className?: string;
};

/**
 * The shared error UI. Kept in `error.tsx` so `global-error.tsx` can render the
 * identical screen for failures in the root layout, where `error.tsx` itself
 * is not mounted.
 */
export function ErrorScreen({
  error,
  reset,
  retry,
  className,
}: ErrorScreenProps) {
  const digest = readDigest(error);
  const retryAction = reset ?? retry;

  return (
    <main
      data-testid="error-screen"
      className={cn(
        "flex flex-1 flex-col items-center justify-center gap-5 p-6 text-center",
        className,
      )}
    >
      <div className="flex size-16 items-center justify-center rounded-2xl bg-destructive/10 text-destructive ring-1 ring-destructive/25">
        <AlertCircle className="size-7" aria-hidden="true" />
      </div>

      <div className="flex flex-col gap-1.5">
        <h1
          lang="ar"
          dir="rtl"
          className="text-xl font-semibold tracking-tight text-foreground"
        >
          حدث خطأ
        </h1>
        <p lang="en" dir="ltr" className="text-sm font-medium text-foreground/90">
          Something went wrong
        </p>
        <p
          lang="ar"
          dir="rtl"
          className="mx-auto max-w-xs text-sm text-muted-foreground"
        >
          تعذّر عرض هذه الصفحة. يمكنك المحاولة مرة أخرى، أو إعادة تحميل التطبيق
          من تيليجرام.
        </p>
        <p
          lang="en"
          dir="ltr"
          className="mx-auto max-w-xs text-xs text-muted-foreground"
        >
          This page could not be displayed. Try again, or reload the Mini App
          from Telegram.
        </p>
      </div>

      <div className="flex w-full max-w-sm flex-col gap-2">
        <Button
          type="button"
          size="lg"
          className="w-full"
          onClick={() => retryAction?.()}
        >
          <RotateCcw aria-hidden="true" />
          <span className="flex flex-col items-center leading-tight">
            <span lang="ar" dir="rtl">إعادة المحاولة</span>
            <span
              dir="ltr"
              className="text-[0.7rem] font-normal opacity-80"
            >
              Try again
            </span>
          </span>
        </Button>
        <Button
          type="button"
          variant="outline"
          size="lg"
          className="w-full"
          onClick={() => window.location.reload()}
        >
          <Send aria-hidden="true" />
          <span className="flex flex-col items-center leading-tight">
            <span lang="ar" dir="rtl">إعادة التحميل من تيليجرام</span>
            <span
              dir="ltr"
              className="text-[0.7rem] font-normal opacity-80"
            >
              Reload from Telegram
            </span>
          </span>
        </Button>
      </div>

      {digest ? (
        <p
          data-testid="error-digest"
          className="max-w-full text-xs break-all text-muted-foreground"
        >
          <span lang="ar" dir="rtl">رمز الخطأ</span>{" "}
          <span dir="ltr" className="font-mono">
            {digest}
          </span>
        </p>
      ) : null}

      <p
        data-testid="error-conversation-note"
        className="flex max-w-xs flex-col gap-0.5 text-xs text-muted-foreground"
      >
        <span lang="ar" dir="rtl">محادثتك لم تُفقد — يمكنك العودة إليها.</span>
        <span dir="ltr">Your conversation is not lost.</span>
      </p>
    </main>
  );
}

export default function Error({ error, reset, retry }: ErrorScreenProps) {
  return <ErrorScreen error={error} reset={reset} retry={retry} />;
}
