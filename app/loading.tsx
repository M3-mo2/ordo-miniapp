// app/loading.tsx — the instant fallback while the page segment loads.
//
// There is no standalone shell-skeleton component under `components/`, so this
// mirrors the chat shell's boxes directly (top bar, flexible thread, composer).
// Keeping the same `min-h-0 flex-1` thread and fixed-height bars means the real
// content drops into the same frame instead of shifting the layout.

import { Skeleton } from "@/components/ui/skeleton";

export default function Loading() {
  return (
    <main
      data-testid="app-loading"
      aria-busy="true"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <span className="sr-only">
        <span lang="ar" dir="rtl">جارٍ التحميل…</span>{" "}
        <span lang="en" dir="ltr">Loading…</span>
      </span>

      <div className="flex shrink-0 items-center justify-between border-b border-border/60 px-2 py-2 sm:px-3">
        <div className="flex items-center gap-0.5 rounded-xl border border-border/60 bg-muted/40 p-0.5 shadow-sm">
          <Skeleton className="size-7 rounded-lg" />
          <Skeleton className="size-7 rounded-lg" />
        </div>
        <Skeleton className="h-7 w-20 rounded-full" />
      </div>

      <div
        aria-hidden="true"
        className="flex min-h-0 flex-1 flex-col gap-6 overflow-hidden p-4"
      >
        <div className="flex flex-col gap-2">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-16 w-3/4 rounded-2xl" />
        </div>
        <div className="ml-auto flex w-2/3 flex-col items-end gap-2">
          <Skeleton className="h-3 w-20" />
          <Skeleton className="h-12 w-full rounded-2xl" />
        </div>
        <div className="flex flex-col gap-2">
          <Skeleton className="h-3 w-28" />
          <Skeleton className="h-24 w-4/5 rounded-2xl" />
        </div>
      </div>

      <div className="shrink-0 border-t border-border/60 p-2 sm:p-3">
        <Skeleton className="h-10 w-full rounded-xl" />
      </div>
    </main>
  );
}
