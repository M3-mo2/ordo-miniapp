import { cn } from "cn";

/**
 * A small "typing…" indicator — three bouncing dots — shown in the chat thread
 * while the assistant is generating (spec §9 chat screen).
 *
 * Presentational only: no props beyond an optional `className`.
 */
export function TypingIndicator({ className }: { className?: string }) {
  return (
    <div
      data-testid="typing-indicator"
      role="status"
      aria-label="Assistant is typing"
      className={cn(
        "flex items-center gap-1 text-muted-foreground",
        className,
      )}
    >
      <span className="size-1.5 animate-bounce rounded-full bg-current [animation-delay:-0.3s]" />
      <span className="size-1.5 animate-bounce rounded-full bg-current [animation-delay:-0.15s]" />
      <span className="size-1.5 animate-bounce rounded-full bg-current" />
    </div>
  );
}
