"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";

type MessageActionsProps = {
  /** Text copied to the clipboard by the Copy action. */
  text: string;
  /**
   * Forces the toolbar visible. Desktop hover is handled purely in CSS; the
   * parent flips this on a mobile long-press.
   */
  revealed?: boolean;
  className?: string;
};

/**
 * The hover / long-press action toolbar for a message bubble.
 *
 * It is absolutely positioned so it never affects layout (no shift when it
 * appears). Desktop reveals it on bubble hover or keyboard focus-within; mobile
 * reveals it via `revealed` (the parent's long-press). The action carries a
 * visible label — a bare icon is too small and ambiguous on a phone.
 */
export function MessageActions({
  text,
  revealed = false,
  className,
}: MessageActionsProps) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }, [text]);

  return (
    <div
      data-testid="message-actions"
      data-visible={revealed ? "true" : "false"}
      className={cn(
        "absolute top-0 z-10 flex -translate-y-[calc(100%+6px)] items-center gap-0.5 rounded-full border border-border bg-popover p-0.5 shadow-lg transition-opacity duration-150",
        // Hidden means untouchable: `opacity-0` alone still hit-tests, so a
        // touch landing in the 6 px gap above a bubble silently copied it.
        // The toolbar only takes pointers where it is actually shown.
        "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100",
        revealed && "pointer-events-auto opacity-100",
        className,
      )}
    >
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label={copied ? "Copied" : "Copy message"}
        onClick={() => void handleCopy()}
        className="gap-1.5 rounded-full px-2.5 text-muted-foreground hover:text-foreground"
      >
        {copied ? (
          <>
            <Check className="text-amber-500" aria-hidden="true" />
            Copied
          </>
        ) : (
          <>
            <Copy aria-hidden="true" />
            Copy
          </>
        )}
      </Button>
    </div>
  );
}
