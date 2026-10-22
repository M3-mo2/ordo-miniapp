"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "cn";

type MessageActionsProps = {
  /** Text copied to the clipboard by the Copy action. */
  text: string;
  /** Called when Edit is chosen (omitted → Edit is not offered). */
  onEdit?: () => void;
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
 * reveals it via `revealed` (the parent's long-press).
 */
export function MessageActions({
  text,
  onEdit,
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
        "absolute top-0 z-10 flex -translate-y-[calc(100%+4px)] items-center gap-0.5 rounded-lg border border-border bg-popover p-0.5 shadow-lg transition-opacity duration-150",
        "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
        revealed && "opacity-100",
        className,
      )}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={copied ? "Copied" : "Copy message"}
        onClick={() => void handleCopy()}
      >
        {copied ? (
          <Check className="text-amber-500" aria-hidden="true" />
        ) : (
          <Copy aria-hidden="true" />
        )}
      </Button>

      {onEdit ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Edit message"
          onClick={onEdit}
        >
          <Pencil aria-hidden="true" />
        </Button>
      ) : null}
    </div>
  );
}
