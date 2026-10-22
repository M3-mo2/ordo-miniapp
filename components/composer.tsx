"use client";

// components/composer.tsx — the message composer (Task 11; uploads Task 12).
//
// A rounded textarea with a paperclip (attach a document), a send button (↑),
// and a stop button while a turn is streaming. Keyboard contract: **Enter
// sends**, **Shift+Enter inserts a newline** (the standard chat affordance).
//
// Presentational + parent-driven (Ruling F2): it holds the draft text and the
// pending-file chip, and calls the injected `onSend` / `onStop` / `onUploadFile`.
//
// Task 12 — document upload (docs/miniapp-api.md §6, the two-step flow):
//   - The paperclip opens a picker whose `accept` **excludes images**. The
//     server rejects images by content magic bytes (Review Focus 5, Task 1); the
//     picker mirrors that rule so the user is not led into a guaranteed failure.
//   - On pick the file is uploaded immediately via the injected `onUploadFile`
//     (the parent wires it to `lib/upload.ts`); a persistent chip shows the
//     stored filename with a remove action.
//   - The user then presses Enter/send to fire `onSend(text, filename)`. **Empty
//     text is allowed while a file is pending** — the server substitutes the
//     standard inspect-the-file instruction (§6 "Caption semantics").
//   - An `unsupported_file_type` response toasts "Images aren't supported" and
//     clears the pending file (never retry the same rejected file); a
//     `file_too_large` response toasts the 20 MB limit.
//
// Ruling F5: this is a client component — it never imports `lib/ordo.ts` or
// `lib/session.ts`; the upload itself is delegated to the injected handler.

import { useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import { ArrowUp, Loader2, Paperclip, Square, X } from "lucide-react";
import { toast } from "sonner";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { UploadError } from "@/lib/upload";

/**
 * The picker's `accept`. Documents only — every common text/office/archive
 * type, and deliberately **no `image/*`** (mirrors the server rule, §6).
 */
export const DOCUMENT_ACCEPT =
  ".pdf,.txt,.md,.markdown,.csv,.tsv,.log,.json,.xml,.yaml,.yml," +
  ".html,.css,.js,.jsx,.ts,.tsx,.py,.sql,.sh,.ini,.toml,.rtf," +
  ".doc,.docx,.odt,.xls,.xlsx,.ods,.ppt,.pptx,.odp,.epub,.zip";

type ComposerProps = {
  /** Disable input + send (e.g. no conversation is selected yet). */
  disabled?: boolean;
  /** Send the typed text, optionally referencing a stored upload filename. */
  onSend: (text: string, upload?: string) => void;
  /** Interrupt the in-flight turn. */
  onStop: () => void;
  /**
   * Uploads a picked document and resolves its stored filename (typically
   * `uploadDocument` from `lib/upload.ts`). When omitted the picker is disabled
   * (no upload path is wired).
   */
  onUploadFile?: (file: File) => Promise<{ filename: string }>;
  /** True while a turn's stream is open (shows the stop button). */
  streaming?: boolean;
  className?: string;
};

/** The human-readable message for a failed upload (docs/miniapp-api.md §3/§6). */
function uploadErrorMessage(error: unknown): string {
  if (error instanceof UploadError) {
    switch (error.code) {
      case "unsupported_file_type":
        return "Images aren't supported";
      case "file_too_large":
        return "That file is over the 20 MB limit";
      default:
        return "Couldn't upload that file. Try again.";
    }
  }
  return "Couldn't upload that file. Try again.";
}

export function Composer({
  disabled = false,
  onSend,
  onStop,
  onUploadFile,
  streaming = false,
  className,
}: ComposerProps) {
  const [text, setText] = useState("");
  // The stored filename of the attached document, or null when none.
  const [pending, setPending] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const attachDisabled = disabled || uploading || !onUploadFile;

  function submit() {
    // A turn is already streaming: the send is a no-op (the stream hook's busy
    // guard drops it), so submitting here must not clear the draft or the
    // pending file — doing so would silently lose the user's attachment.
    if (streaming) return;
    const trimmed = text.trim();
    if (pending !== null) {
      // A pending document is sent even with empty text — the server
      // substitutes the standard instruction (§6 "Caption semantics").
      onSend(trimmed, pending);
      setText("");
      setPending(null);
      return;
    }
    // Blank input with no file is never sent (§4 `empty_text` is a server
    // error; the client must not provoke it).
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

  async function handlePick(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    // Reset immediately so re-picking the same file fires `change` again.
    event.target.value = "";
    if (!file || !onUploadFile) return;

    setUploading(true);
    try {
      const { filename } = await onUploadFile(file);
      setPending(filename);
    } catch (error) {
      // An unsupported/large file clears the selection: never retry it.
      setPending(null);
      toast.error(uploadErrorMessage(error));
    } finally {
      setUploading(false);
    }
  }

  const hasText = text.trim().length > 0;
  const canSend = !disabled && (hasText || pending !== null);

  return (
    <form
      data-testid="composer"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      className={cn(
        "flex flex-col gap-2 border-t border-border bg-background p-2",
        className,
      )}
    >
      {pending !== null ? (
        <div
          data-testid="pending-upload"
          className="flex items-center gap-2 self-start rounded-full border border-border bg-muted px-2.5 py-1 text-xs text-foreground"
        >
          <Paperclip className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="max-w-48 truncate">{pending}</span>
          <button
            type="button"
            aria-label="Remove file"
            onClick={() => setPending(null)}
            className="rounded-full p-0.5 text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      <div className="flex items-end gap-2">
        <input
          ref={inputRef}
          data-testid="file-input"
          type="file"
          accept={DOCUMENT_ACCEPT}
          className="hidden"
          onChange={handlePick}
        />
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="Attach a file"
          disabled={attachDisabled}
          onClick={() => inputRef.current?.click()}
        >
          {uploading ? (
            <Loader2 className="animate-spin" aria-hidden="true" />
          ) : (
            <Paperclip aria-hidden="true" />
          )}
        </Button>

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
      </div>
    </form>
  );
}
