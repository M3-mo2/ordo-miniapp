"use client";

// components/composer.tsx — the message composer, built on the vendored AI
// Elements Prompt Input shell (uploads Task 12).
//
// A rounded input group with a paperclip (attach a document), a send button,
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

import { useRef, useState, type ChangeEvent } from "react";
import { AlertCircle, Loader2, Paperclip, X } from "lucide-react";
import { sanitizeFileName } from "@/lib/safe-filename";
import { toast } from "@/lib/toast";
import { turnErrorCopy } from "@/lib/turn-errors";
import {
  PromptInput,
  PromptInputButton,
  PromptInputFooter,
  PromptInputHeader,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
} from "@/components/ai-elements/prompt-input";
import { cn } from "cn";
import { BLOCKED_COPY, isBlockedCode, refusalMessage } from "@/lib/refusal";
import {
  MAX_UPLOAD_BYTES,
  UploadError,
  uploadSizeMessage,
} from "@/lib/upload";

/**
 * The picker's `accept`. Documents only — every common text/office/archive
 * type, and deliberately **no `image/*`** (mirrors the server rule, §6).
 */
export const DOCUMENT_ACCEPT =
  ".pdf,.txt,.md,.markdown,.csv,.tsv,.log,.json,.xml,.yaml,.yml," +
  ".html,.css,.js,.jsx,.ts,.tsx,.py,.sql,.sh,.ini,.toml,.rtf," +
  ".doc,.docx,.odt,.xls,.xlsx,.ods,.ppt,.pptx,.odp,.epub,.zip";

/**
 * A send the parent refused before it reached Ordo (e.g. the conversation could
 * not be created because the session was stale). The composer keeps the draft
 * and the pending attachment, shows this reason, and offers a retry.
 */
export type SendRejected = {
  ok: false;
  code?: string;
  retryAfterSeconds?: number;
};

export type SendOutcome = void | boolean | SendRejected;

type ComposerProps = {
  /** Disable input + send (e.g. no conversation is selected yet). */
  disabled?: boolean;
  /**
   * Send the typed text, optionally referencing a stored upload filename.
   *
   * A boolean `false` (or a resolved `{ ok: false }`) means the parent rejected
   * the send before it was accepted; the draft and attachment stay in place so
   * nothing the user typed is lost. Any other result means accepted and the
   * composer clears itself.
   */
  onSend: (
    text: string,
    upload?: string,
  ) => SendOutcome | Promise<SendOutcome>;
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
export function uploadErrorMessage(error: unknown): string {
  if (error instanceof UploadError) {
    // A Mini App refusal (`forbidden` from a wrong APP_ORIGIN,
    // `unsupported_media_type` from a bad request body) is not retryable: the
    // route answered before it looked at the file, so the same pick is refused
    // again. Say what is actually wrong instead of "try again".
    // A ban is Ordo's decision about the account, not a bad file: no retry line
    // for it either (docs §3 asks for the blocked screen; the shell renders it
    // from `chat.error`, and this copy is what a toast can say meanwhile).
    if (isBlockedCode(error.code)) return BLOCKED_COPY.body;
    const refusal = refusalMessage(error.code);
    if (refusal !== null) return refusal;
    switch (error.code) {
      case "unsupported_file_type":
        return "Images aren't supported";
      case "file_too_large":
        return "That file is over the 20 MB limit";
      // D7: the upload cap is per identity (2 at once) and the route now names
      // the wait in `Retry-After`. Saying so beats "couldn't upload".
      case "too_many_uploads": {
        const wait = error.retryAfterSeconds ?? 1;
        return `Too many uploads at once — only 2 can run. Wait ${wait} second${wait === 1 ? "" : "s"} and try again.`;
      }
      case "rate_limited": {
        const wait = error.retryAfterSeconds ?? 1;
        return `Too many uploads — wait ${wait} second${wait === 1 ? "" : "s"} and try again.`;
      }
      // N10: the session is being re-exchanged, or the conversation was
      // dropped, in the background. That is not a bad file, and the generic
      // line blames the upload for something the upload did nothing wrong.
      case "bad_session":
        return "Your session expired. The file wasn't uploaded.";
      case "not_found":
        return "That conversation is gone. The file wasn't uploaded.";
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
  // A send the parent refused before Ordo accepted it. The draft and pending
  // file are still here; this is the reason plus the retry affordance.
  const [sendError, setSendError] = useState<SendRejected | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // When the current send was dispatched. A double-tap is fast: the second tap
  // lands on the Stop that replaced Send, and a stop 150 ms into the turn
  // cancels the answer the user just asked for. The Stop target ignores taps
  // inside this window; a deliberate stop after it still works.
  const sendAtRef = useRef<number>(0);
  const STOP_ARM_DELAY_MS = 400;

  const attachDisabled = disabled || uploading || !onUploadFile;

  function submit() {
    // A turn is already streaming: the send is a no-op (the stream hook's busy
    // guard drops it), so submitting here must not clear the draft or the
    // pending file — doing so would silently lose the user's attachment.
    if (streaming) return;
    const trimmed = text.trim();
    // Blank input with no file is never sent (§4 `empty_text` is a server
    // error; the client must not provoke it).
    if (pending === null && trimmed.length === 0) return;

    // Capture exactly what was submitted. If the parent's create call takes a
    // moment, the user may type again; the success path must not clear text it
    // never sent.
    const sentUpload = pending;
    const accept = () => {
      setSendError(null);
      setText((current) => (current === trimmed ? "" : current));
      setPending((current) => (current === sentUpload ? null : current));
    };
    const reject = (outcome: SendRejected) => setSendError(outcome);

    sendAtRef.current = Date.now();
    let outcome: SendOutcome | Promise<SendOutcome>;
    try {
      outcome =
        sentUpload === null
          ? onSend(trimmed)
          : onSend(trimmed, sentUpload);
    } catch {
      reject({ ok: false });
      return;
    }

    if (outcome instanceof Promise) {
      void outcome.then(
        (resolved) => {
          if (resolved === false) {
            reject({ ok: false });
          } else if (typeof resolved === "object" && resolved.ok === false) {
            reject(resolved);
          } else {
            accept();
          }
        },
        () => reject({ ok: false }),
      );
      return;
    }

    if (outcome === false) {
      reject({ ok: false });
      return;
    }
    if (typeof outcome === "object" && outcome.ok === false) {
      reject(outcome);
      return;
    }
    accept();
  }

  async function handlePick(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    // Reset immediately so re-picking the same file fires `change` again.
    event.target.value = "";
    if (!file || !onUploadFile) return;

    // Refuse an oversize pick before calling the uploader: the server's 413 is
    // only a fallback, and on a slow link sending 20 MB to earn it wastes
    // minutes. Name the exact size and the limit.
    if (file.size > MAX_UPLOAD_BYTES) {
      setPending(null);
      toast.error(uploadSizeMessage(file.size));
      return;
    }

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
    <PromptInput
      data-testid="composer"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      // Clicking anywhere in the frame (the empty space around the textarea
      // included) focuses the textarea, so the user doesn't have to aim at the
      // placeholder text. Buttons keep their own click behavior.
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("button")) return;
        textareaRef.current?.focus();
      }}
      className={cn(
        // Padding lives here as layered utilities (not the unlayered
        // `.safe-inline` class): an unlayered rule beats Tailwind utilities, so
        // `.safe-inline` was resetting the horizontal padding to
        // `env(safe-area-inset-*)` = 0px on a phone — the input sat flush
        // against both screen edges. 12px (16px from `sm`) plus the inset.
        "shrink-0 border-t border-border bg-background",
        "pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom,0px))]",
        "pl-[calc(0.75rem+env(safe-area-inset-left,0px))] pr-[calc(0.75rem+env(safe-area-inset-right,0px))]",
        "sm:pt-3 sm:pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))]",
        "sm:pl-[calc(1rem+env(safe-area-inset-left,0px))] sm:pr-[calc(1rem+env(safe-area-inset-right,0px))]",
        className,
      )}
      // The visible box. `InputGroup` ships flat defaults (`border-input` on a
      // near-black fill), which reads as an empty grey rectangle until the caret
      // appears; these are the same tokens lifted a step so the field looks
      // finished at rest. The `!` suffix is deliberate: the base classes are
      // `rounded-lg` / `border-input` / `dark:bg-input/30` on the same element.
      //
      // Focus is reset on purpose: the base is `ring-3 ring-ring/50`, a 3px
      // half-transparent halo that reads as a wide, washed-out smear on a
      // phone. One crisp 1px ring in the full accent colour plus a brighter
      // border is the whole focus affordance.
      controlClassName={cn(
        "rounded-2xl! border-white/14! dark:bg-white/[0.06]!",
        "shadow-[inset_0_1px_0_0_rgba(255,255,255,0.07),0_14px_36px_-24px_rgba(0,0,0,0.95)]",
        "transition-[background-color,border-color,box-shadow] duration-150",
        "hover:border-white/24! hover:dark:bg-white/[0.075]!",
        "has-[[data-slot=input-group-control]:focus-visible]:border-primary!",
        "has-[[data-slot=input-group-control]:focus-visible]:ring-1!",
        "has-[[data-slot=input-group-control]:focus-visible]:ring-primary/60!",
        "has-[[data-slot=input-group-control]:focus-visible]:dark:bg-white/[0.085]!",
      )}
    >
      <input
        ref={inputRef}
        data-testid="file-input"
        type="file"
        accept={DOCUMENT_ACCEPT}
        className="hidden"
        onChange={handlePick}
      />

      {sendError !== null ? (
        <div
          role="alert"
          data-testid="send-error"
          className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
          <p className="min-w-0 flex-1">
            {(() => {
              const copy = turnErrorCopy(
                sendError.code,
                sendError.retryAfterSeconds,
              );
              return `${copy.title} — ${copy.body}`;
            })()}
          </p>
          <button
            type="button"
            data-testid="send-retry"
            onClick={submit}
            className="shrink-0 rounded-md border border-destructive/40 bg-background/60 px-2 py-0.5 font-medium text-destructive transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/40"
          >
            Try again
          </button>
        </div>
      ) : null}

      {pending !== null ? (
        <PromptInputHeader>
          <div
            data-testid="pending-upload"
            className="flex items-center gap-2 rounded-full border border-border bg-muted px-2.5 py-1 text-xs text-foreground"
          >
            <Paperclip className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="max-w-48 truncate">{sanitizeFileName(pending)}</span>
            <button
              type="button"
              aria-label="Remove file"
              onClick={() => setPending(null)}
              className="rounded-full p-0.5 text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        </PromptInputHeader>
      ) : null}

      <PromptInputTextarea
        ref={textareaRef}
        aria-label="Message"
        className="px-3.5 py-2.5 text-[15px] placeholder:text-white/35!"
        value={text}
        disabled={disabled}
        onChange={(event) => setText(event.target.value)}
        placeholder="Message Ordo…"
      />

      <PromptInputFooter>
        <PromptInputTools>
          <PromptInputButton
            aria-label="Attach a file"
            disabled={attachDisabled}
            onClick={() => inputRef.current?.click()}
            className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            {uploading ? (
              <Loader2 className="animate-spin" aria-hidden="true" />
            ) : (
              <Paperclip aria-hidden="true" />
            )}
          </PromptInputButton>
        </PromptInputTools>

        {streaming ? (
          <PromptInputButton
            aria-label="Stop"
            data-testid="composer-stop"
            className="size-9 rounded-full bg-amber-500 text-black hover:bg-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            onClick={() => {
              // A tap that arrives within the arming window is the tail of the
              // double-tap that sent the message, not a request to stop it.
              if (Date.now() - sendAtRef.current < STOP_ARM_DELAY_MS) return;
              onStop();
            }}
          >
            <span
              className="block size-3 rounded-[3px] bg-current"
              aria-hidden="true"
            />
          </PromptInputButton>
        ) : (
          <PromptInputSubmit
            aria-label="Send"
            className="rounded-full bg-amber-500 text-black hover:bg-amber-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            disabled={!canSend}
            status="ready"
          />
        )}
      </PromptInputFooter>
    </PromptInput>
  );
}
