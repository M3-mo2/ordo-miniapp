// app/not-found.tsx — unmatched routes and explicit `notFound()` calls.
//
// Static on purpose: no data fetch, so the 404 is cheap and works even before
// the session bootstrap.

import Link from "next/link";
import { AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";

export default function NotFound() {
  return (
    <main
      data-testid="not-found"
      className="flex flex-1 flex-col items-center justify-center gap-5 p-6 text-center"
    >
      <div className="flex size-16 items-center justify-center rounded-2xl bg-primary/10 text-primary ring-1 ring-primary/25">
        <AlertCircle className="size-7" aria-hidden="true" />
      </div>

      <div className="flex flex-col gap-1.5">
        <h1
          lang="ar"
          dir="rtl"
          className="text-xl font-semibold tracking-tight text-foreground"
        >
          هذه الصفحة غير موجودة
        </h1>
        <p lang="en" dir="ltr" className="text-sm font-medium text-foreground/90">
          This page does not exist
        </p>
        <p
          lang="ar"
          dir="rtl"
          className="mx-auto max-w-xs text-sm text-muted-foreground"
        >
          قد يكون الرابط قديماً أو تمت إزالته.
        </p>
        <p
          lang="en"
          dir="ltr"
          className="mx-auto max-w-xs text-xs text-muted-foreground"
        >
          The link may be outdated or removed.
        </p>
      </div>

      <Button asChild size="lg" className="w-full max-w-sm">
        <Link href="/" data-testid="not-found-home">
          <span className="flex flex-col items-center leading-tight">
            <span lang="ar" dir="rtl">العودة إلى الرئيسية</span>
            <span
              lang="en"
              dir="ltr"
              className="text-[0.7rem] font-normal opacity-80"
            >
              Back to home
            </span>
          </span>
        </Link>
      </Button>
    </main>
  );
}
