"use client";

// components/composer.tsx — the message composer (Task 11).
//
// A rounded textarea with a send button (↑) and a stop button while a turn is
// streaming. Keyboard contract: **Enter sends**, **Shift+Enter inserts a
// newline** (the standard chat affordance).
//
// Presentational + parent-driven (Ruling F2): it holds only the draft text and
// calls the injected `onSend` / `onStop`. Task 12 later extends this component
// with a document picker — the file header and the `disabled`/`onSend` seam are
// intentionally left clean for that.

import { useState, type KeyboardEvent } from "react";
import { ArrowUp, Square } from "lucide-react";
import { cn } from "cn";
import { Button } from "@/components/ui/button";

type ComposerProps = {
  /** Disable input + send (e.g. no conversation is selected yet). */
  disabled?: boolean;
  /** Send the typed text. */
  onSend: (text: string) => void;
  /** Interrupt the in-flight turn. */
  onStop: () => void;
  /** True while a turn's stream is open (shows the stop button). */
  streaming?: boolean;
  className?: string;
};

export function Composer({
  disabled = false,
  onSend,
  onStop,
  streaming = false,
  className,
}: ComposerProps) {
  const [text, setText] = useState("");

  function submit() {
    const trimmed = text.trim();
    // Blank input is never sent (docs/miniapp-api.md §4 `empty_text` is a
    // server error; the client must not provoke it).
    if (trimmed.length === 0) return;
    onSend(trimmed);
    setText("");
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter") return;
    if (event.shiftKey) return; // Shift+Enter → newline (default behaviour).
    event.preventDefault();
    submit();
  }

  const canSend = !disabled && text.trim().length > 0;

  return (
    <form
      data-testid="composer"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      className={cn(
        "flex items-end gap-2 border-t border-border bg-background p-2",
        className,
      )}
    >
      <textarea
        aria-label="Message"
        rows={1}
        value={text}
        disabled={disabled}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder="Message Ordo…"
        className="max-h-40 min-h-9 flex-1 resize-none rounded-2xl border border-input bg-transparent px-3 py-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
      />

      {streaming ? (
        <Button
          type="button"
          size="icon"
          variant="outline"
          aria-label="Stop"
          onClick={onStop}
        >
          <Square aria-hidden="true" />
        </Button>
      ) : (
        <Button type="submit" size="icon" aria-label="Send" disabled={!canSend}>
          <ArrowUp aria-hidden="true" />
        </Button>
      )}
    </form>
  );
}
