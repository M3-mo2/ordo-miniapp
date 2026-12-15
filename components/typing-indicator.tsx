import { cn } from "@/lib/cn";

/**
 * A small "typing…" indicator — three pulsing dots — shown in the chat thread
 * while the assistant is generating.
 *
 * Presentational only: no props beyond an optional `className`.
 */
export function TypingIndicator({ className }: { className?: string }) {
  return (
    <div
      data-testid="typing-indicator"
      role="status"
      aria-label="Assistant is typing"
      className={cn("flex items-center gap-1.5 py-1 text-muted-foreground", className)}
    >
      <span className="size-1.5 animate-pulse rounded-full bg-current [animation-delay:-0.4s] [animation-duration:1s]" />
      <span className="size-1.5 animate-pulse rounded-full bg-current [animation-delay:-0.2s] [animation-duration:1s]" />
      <span className="size-1.5 animate-pulse rounded-full bg-current [animation-duration:1s]" />
    </div>
  );
}
