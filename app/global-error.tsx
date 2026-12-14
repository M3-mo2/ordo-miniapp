"use client";

// app/global-error.tsx — the fallback for an error thrown by the root layout.
//
// A global error replaces `app/layout.tsx`, so it must emit its own document
// and import the global stylesheet (the root layout's import does not apply).
// The screen itself is the same Arabic-first error UI as `error.tsx`.

import "./globals.css";
import { ErrorScreen } from "./error";

export default function GlobalError({
  error,
  reset,
  retry,
}: {
  error: unknown;
  reset?: () => void;
  retry?: () => void;
}) {
  return (
    <html lang="en" dir="ltr" className="dark h-full antialiased">
      <body className="flex h-[100dvh] flex-col overflow-hidden bg-background text-foreground">
        <ErrorScreen error={error} reset={reset} retry={retry} />
      </body>
    </html>
  );
}
