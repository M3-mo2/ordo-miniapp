"use client";

// hooks/use-chat-stream.ts — the client SSE turn state (Task 11).
//
// docs/miniapp-api.md §5: sending a message is a `POST` to
// `/api/conversations/{cid}/messages`, answered with a `text/event-stream` body
// that the Mini App's own proxy route pipes through unchanged (Ruling F6). This
// hook is a **client** hook: it calls only the Mini App routes, never Ordo
// directly, and never imports `lib/ordo.ts`/`lib/session.ts` (Ruling F5).
//
// It reads the response body with a reader + `TextDecoder({ stream: true })`
// (so a multi-byte character split across two network chunks decodes correctly),
// feeds `parseSseChunks`, and applies each event:
//
//   delta  → append `t` to the live assistant message
//   status → a tool round started (the typing indicator stays up)
//   notice → a `sonner` toast (e.g. the balance ran out during the turn)
//   error  → terminal failure; discard the partial when `content_blocked`
//   done   → terminal success; finalize with `reply`
//
// Review Focus 1/2/4 (pinned here):
//   1. cross-chunk frames/multi-byte characters are buffered, not corrupted,
//   2. a turn ends in **exactly one** terminal state (`done` xor `error`) — a
//      terminal event after a terminal event is ignored, and an `error` after
//      rendered deltas never also renders `done`,
//   4. a second `send` while streaming is a no-op (no concurrent stream).

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { parseSseChunks } from "@/lib/sse";
import type { ChatMessage } from "@/lib/types";

/** Fallback code for a call that never produced a `{ code }` envelope. */
const GENERIC_ERROR = "error";

export type UseChatStreamResult = {
  /** The thread for the current conversation. */
  messages: ChatMessage[];
  /** True while a turn's stream is open (drives the typing indicator/stop). */
  streaming: boolean;
  /** The §5/§3 error code for the last failed turn, if any. */
  error?: string;
  /** Sends one turn: `POST /api/conversations/{cid}/messages`. */
  send: (text: string, upload?: string, cidOverride?: string) => Promise<void>;
  /** Interrupts the in-flight turn: `POST /api/conversations/{cid}/stop`. */
  stop: () => Promise<void>;
  /** Replaces the thread (the page loads history on conversation switch). */
  setMessages: (messages: ChatMessage[]) => void;
};

/**
 * Reads the `{ code }` envelope from a non-2xx response (docs/miniapp-api.md
 * §3), falling back to the generic `error` code when the body is unparsable.
 */
async function readErrorCode(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { code?: unknown };
    if (typeof body?.code === "string") return body.code;
  } catch {
    // No JSON envelope — keep the generic code.
  }
  return GENERIC_ERROR;
}

export function useChatStream(cid: string | null): UseChatStreamResult {
  const [messages, setMessagesState] = useState<ChatMessage[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  // Synchronous mirrors so async stream callbacks read the true current value,
  // not a stale render snapshot (React state updates are asynchronous).
  const messagesRef = useRef<ChatMessage[]>([]);
  const streamingRef = useRef(false);
  // Set once the current turn has applied its single terminal frame; every
  // later event (and a later terminal frame) is then ignored.
  const terminalRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** Writes the thread through both the state and its synchronous mirror. */
  const commit = useCallback((next: ChatMessage[]) => {
    messagesRef.current = next;
    if (mountedRef.current) setMessagesState(next);
  }, []);

  /** Replaces the thread (page loads history on conversation switch). */
  const setMessages = useCallback(
    (next: ChatMessage[]) => commit(next),
    [commit],
  );

  const send = useCallback(
    async (
      text: string,
      upload?: string,
      cidOverride?: string,
    ): Promise<void> => {
      const targetCid = cidOverride ?? cid;
      // No conversation yet, or a turn is already in flight: no-op (Review
      // Focus 4 — never open a second concurrent stream).
      if (!targetCid || streamingRef.current) return;

      streamingRef.current = true;
      terminalRef.current = false;
      setStreaming(true);
      setError(undefined);

      // Snapshot the thread, append the user turn and an empty assistant turn
      // (the typing indicator shows while `streaming`).
      const base = messagesRef.current;
      const withUser: ChatMessage[] = [...base, { role: "user", content: text }];
      let assistant = "";
      commit([...withUser, { role: "assistant", content: "" }]);

      /** Applies the single terminal state of the turn. */
      const endTurn = (code: string | undefined, next: ChatMessage[]) => {
        terminalRef.current = true;
        streamingRef.current = false;
        commit(next);
        if (mountedRef.current) {
          setStreaming(false);
          setError(code);
        }
      };

      let res: Response;
      try {
        const body: Record<string, string> = { text };
        if (upload) body.upload = upload;
        res = await fetch(`/api/conversations/${targetCid}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      } catch {
        endTurn(GENERIC_ERROR, withUser);
        return;
      }

      // Non-2xx before the stream starts (§4 pre-chat errors): surface the code
      // and drop the empty assistant reply, keeping the user message.
      if (!res.ok) {
        const code = await readErrorCode(res);
        if (code === "busy") {
          toast.error("A response is already in progress. Try again shortly.");
        }
        endTurn(code, withUser);
        return;
      }

      if (!res.body) {
        endTurn(GENERIC_ERROR, withUser);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;

          const parsed = parseSseChunks(
            decoder.decode(value, { stream: true }),
            buffer,
          );
          buffer = parsed.buffer;

          for (const event of parsed.events) {
            // Exactly one terminal frame per turn (Review Focus 2): ignore
            // everything once the turn has ended.
            if (terminalRef.current) break;

            switch (event.type) {
              case "delta":
                assistant += event.t;
                commit([...withUser, { role: "assistant", content: assistant }]);
                break;
              case "status":
                // A tool round started; `streaming` already shows the indicator.
                break;
              case "notice":
                toast("You've run out of balance. Top up to keep chatting.");
                break;
              case "error":
                if (event.code === "content_blocked") {
                  // The offending text must never be rendered: drop the partial.
                  endTurn(event.code, withUser);
                } else if (assistant.length > 0) {
                  // Keep the partial as the stopped/failed answer.
                  endTurn(event.code, [
                    ...withUser,
                    { role: "assistant", content: assistant },
                  ]);
                } else {
                  endTurn(event.code, withUser);
                }
                break;
              case "done":
                endTurn(undefined, [
                  ...withUser,
                  { role: "assistant", content: event.reply },
                ]);
                break;
            }
          }

          if (terminalRef.current) {
            await reader.cancel().catch(() => undefined);
            break;
          }
        }
      } catch {
        // A stream that dropped mid-read: end the turn as a generic failure,
        // unless `stop` (or a terminal frame) already ended it.
        if (!terminalRef.current) {
          const kept: ChatMessage[] =
            assistant.length > 0
              ? [...withUser, { role: "assistant", content: assistant }]
              : withUser;
          endTurn(GENERIC_ERROR, kept);
        }
      } finally {
        // A `stop` may have ended the turn while the reader was pending; only
        // clear the streaming flag if this turn owns it.
        if (!terminalRef.current) {
          streamingRef.current = false;
          if (mountedRef.current) setStreaming(false);
        }
      }
    },
    [cid, commit],
  );

  const stop = useCallback(async (): Promise<void> => {
    if (!cid) return;

    try {
      await fetch(`/api/conversations/${cid}/stop`, { method: "POST" });
    } catch {
      // A failed stop request still ends the turn locally; the user asked to
      // stop and the server stop signal is best-effort.
    }

    // End the turn as stopped, keeping the partial text visible (docs §5(c)).
    if (terminalRef.current) return;
    terminalRef.current = true;
    streamingRef.current = false;
    if (mountedRef.current) {
      setStreaming(false);
      setError("stopped");
    }
  }, [cid]);

  return { messages, streaming, error, send, stop, setMessages };
}
