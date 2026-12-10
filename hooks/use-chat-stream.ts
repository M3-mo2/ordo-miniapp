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
//   reasoning → append `t` to the live "thinking" text (shown in a separate
//               panel; NEVER part of the answer or the final `done.reply`)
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
//
// Fix round 1 (review I1) — stale turn writes across select / new-chat / stop:
//   A turn can outlive the conversation it belongs to (the user switches chats
//   or starts a new one mid-stream). Every turn now carries a **generation id**
//   (`generationRef`, incremented at the start of each `send`) plus its own
//   **`AbortController`**. Every state commit and terminal transition is guarded
//   by `myGen === generationRef.current`, and `cancel()` / `stop()` abort the
//   in-flight reader and bump the generation — so a late frame from an abandoned
//   turn is inert and cannot overwrite the new thread or end the next turn.

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { applyToolCall, toLiveTools, type LiveTool, type LiveToolCall } from "@/lib/live-tools";
import { parseToolCalls } from "@/lib/tool-calls";
import { parseSseChunks } from "@/lib/sse";
import type { ChatMessage } from "@/lib/types";

/** Fallback code for a call that never produced a `{ code }` envelope. */
const GENERIC_ERROR = "error";

export type UseChatStreamResult = {
  /** The thread for the current conversation. */
  messages: ChatMessage[];
  /**
   * The in-flight turn's hidden reasoning ("thinking") text accumulated from
   * `reasoning` frames, or `""` when there is none. Transient UI only: never
   * part of `messages` and cleared when the turn ends (docs §5 "Reasoning").
   */
  thinking: string;
  /**
   * The in-flight turn's live tool calls accumulated from `tool_call` frames
   * (docs §5 "Live tool calls"), so the thread can show a "creating <file>…"
   * card while a tool's arguments still stream. Transient UI only: never part
   * of `messages`, and cleared when the turn ends.
   */
  liveTools: LiveTool[];
  /** True while a turn's stream is open (drives the typing indicator/stop). */
  streaming: boolean;
  /** The §5/§3 error code for the last failed turn, if any. */
  error?: string;
  /** Sends one turn: `POST /api/conversations/{cid}/messages`. */
  send: (text: string, upload?: string, cidOverride?: string) => Promise<void>;
  /** Interrupts the in-flight turn: `POST /api/conversations/{cid}/stop`. */
  stop: () => Promise<void>;
  /**
   * Abandons the in-flight turn without a user-visible error (used when the
   * conversation changes): aborts the reader, clears `streaming`, and makes any
   * late frame inert. The page calls this before clearing the thread.
   */
  cancel: () => void;
  /**
   * Ends the in-flight turn with a terminal code that came from outside the
   * stream — an upload's 403 `banned`, say — so the shell renders the matching
   * screen instead of leaving a live composer over a decision a retry cannot
   * change.
   */
  fail: (code: string) => void;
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
  const [thinking, setThinkingState] = useState("");
  const [liveTools, setLiveToolsState] = useState<LiveTool[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  // Synchronous mirrors so async stream callbacks read the true current value,
  // not a stale render snapshot (React state updates are asynchronous).
  const messagesRef = useRef<ChatMessage[]>([]);
  const thinkingRef = useRef("");
  const liveToolsRef = useRef<LiveTool[]>([]);
  // The raw `tool_call` accumulator for the current round (keyed by wire index).
  const liveCallsRef = useRef<LiveToolCall[]>([]);
  const streamingRef = useRef(false);
  // Set once the current turn has applied its single terminal frame; every
  // later event (and a later terminal frame) is then ignored.
  const terminalRef = useRef(false);
  // Per-turn identity (review I1): incremented at the start of every `send` and
  // bumped on `cancel`/`stop`, so an abandoned turn's frame is inert.
  const generationRef = useRef(0);
  // The in-flight turn's abort handle, so `cancel`/`stop` can cancel the reader.
  const abortRef = useRef<AbortController | null>(null);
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

  /** Writes the live "thinking" text (empty string clears it). */
  const commitThinking = useCallback((next: string) => {
    thinkingRef.current = next;
    if (mountedRef.current) setThinkingState(next);
  }, []);

  /** Writes the live tool cards (empty array clears them). */
  const commitLiveTools = useCallback((next: LiveTool[]) => {
    liveToolsRef.current = next;
    if (mountedRef.current) setLiveToolsState(next);
  }, []);

  /** Replaces the thread (page loads history on conversation switch). */
  const setMessages = useCallback(
    (next: ChatMessage[]) => {
      commit(next);
      commitThinking("");
      commitLiveTools([]);
    },
    [commit, commitThinking, commitLiveTools],
  );

  /** Aborts the in-flight reader and makes its frames inert. */
  const abandonTurn = useCallback(() => {
    generationRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    terminalRef.current = true;
    streamingRef.current = false;
    liveCallsRef.current = [];
    commitThinking("");
    commitLiveTools([]);
    if (mountedRef.current) setStreaming(false);
  }, [commitThinking, commitLiveTools]);

  const cancel = useCallback(() => {
    abandonTurn();
    // Cancelling is not a user-visible failure.
    if (mountedRef.current) setError(undefined);
  }, [abandonTurn]);

  const fail = useCallback(
    (code: string) => {
      abandonTurn();
      if (mountedRef.current) setError(code);
    },
    [abandonTurn],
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

      // Claim this turn's identity. Every later commit/transition checks that
      // no newer turn (or a cancel/stop) has superseded it.
      const myGen = ++generationRef.current;
      const stale = () => myGen !== generationRef.current;

      streamingRef.current = true;
      terminalRef.current = false;
      setStreaming(true);
      setError(undefined);

      const controller = new AbortController();
      abortRef.current = controller;

      // Snapshot the thread, append the user turn and an empty assistant turn
      // (the typing indicator shows while `streaming`).
      const base = messagesRef.current;
      const withUser: ChatMessage[] = [...base, { role: "user", content: text }];
      let assistant = "";
      commit([...withUser, { role: "assistant", content: "" }]);
      // Each turn starts with no thinking text and no live tool cards (a fresh
      // turn replaces the previous turn's, even for the same conversation).
      commitThinking("");
      liveCallsRef.current = [];
      commitLiveTools([]);

      /**
       * Drops any live tool card whose completed `## Tool: <name>` section has
       * now appeared in the accumulated reply, so the settled timeline owns it
       * and the same tool never renders twice at the handover.
       */
      const dropCompletedLiveTools = (content: string) => {
        const done = new Set(
          parseToolCalls(content)
            .filter((segment) => segment.type === "tool")
            .map((segment) => segment.name),
        );
        if (done.size === 0) return;
        const remaining = liveCallsRef.current.filter((call) => !done.has(call.name));
        if (remaining.length === liveCallsRef.current.length) return;
        liveCallsRef.current = remaining;
        commitLiveTools(toLiveTools(remaining));
      };

      /** Applies the single terminal state of the turn (stale-guarded). */
      const endTurn = (code: string | undefined, next: ChatMessage[]) => {
        if (stale()) return;
        terminalRef.current = true;
        streamingRef.current = false;
        abortRef.current = null;
        commit(next);
        // Thinking and live tool cards are transient: once the turn ends the
        // answer (with its settled tool sections) stands alone.
        commitThinking("");
        liveCallsRef.current = [];
        commitLiveTools([]);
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
          signal: controller.signal,
          credentials: "include",
        });
      } catch {
        // A fetch abort (cancel/stop) rejects too; the stale guard drops it so
        // no error is surfaced.
        endTurn(GENERIC_ERROR, withUser);
        return;
      }

      if (stale()) return;

      // Non-2xx before the stream starts (§4 pre-chat errors): surface the code
      // and drop the empty assistant reply, keeping the user message.
      if (!res.ok) {
        const code = await readErrorCode(res);
        if (stale()) return;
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
          if (stale()) return;
          if (done) {
            // A clean EOF is not a successful turn unless a terminal frame
            // arrived first (docs §5 promises exactly one `done`/`error`).
            // Without this, a proxy trim or a crash after headers would leave
            // the partial answer looking complete. Keep the partial text, but
            // surface the same generic failure the reader-error path uses.
            if (!terminalRef.current) {
              const kept: ChatMessage[] =
                assistant.length > 0
                  ? [...withUser, { role: "assistant", content: assistant }]
                  : withUser;
              endTurn(GENERIC_ERROR, kept);
            }
            break;
          }

          const parsed = parseSseChunks(
            decoder.decode(value, { stream: true }),
            buffer,
          );
          buffer = parsed.buffer;

          for (const event of parsed.events) {
            // Exactly one terminal frame per turn (Review Focus 2) and never a
            // stale one (review I1): ignore everything once this turn has ended
            // or been superseded.
            if (stale() || terminalRef.current) break;

            switch (event.type) {
              case "reasoning":
                // Hidden chain-of-thought: accumulate for the "thinking" panel.
                // It is NOT appended to `assistant`, so it can never reach the
                // rendered answer or `done.reply`.
                commitThinking(thinkingRef.current + event.t);
                break;
              case "tool_call":
                // A live fragment of a tool call's arguments (§5 "Live tool
                // calls"). Accumulate it so a "creating <file>…" card can appear
                // while the arguments still stream. It is NOT appended to
                // `assistant`, so it can never reach the answer or `done.reply`.
                liveCallsRef.current = applyToolCall(
                  liveCallsRef.current,
                  event.i,
                  event.name,
                  event.a,
                );
                commitLiveTools(toLiveTools(liveCallsRef.current));
                break;
              case "delta":
                assistant += event.t;
                commit([...withUser, { role: "assistant", content: assistant }]);
                // A tool's result section may have just completed: drop the
                // matching live card so the settled timeline owns it and the
                // tool never shows twice.
                dropCompletedLiveTools(assistant);
                break;
              case "status":
                // A tool round started; `streaming` already shows the indicator.
                // Any tool card from the previous round is now settled in prose.
                liveCallsRef.current = [];
                commitLiveTools([]);
                break;
              case "notice":
                toast("You've run out of balance. Top up to keep chatting.");
                break;
              case "error":
                if (event.code === "busy") {
                  // In-stream busy (§5): same affordance as the HTTP 409.
                  toast.error("A response is already in progress. Try again shortly.");
                }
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
        // A stream that dropped (or was aborted) mid-read: end the turn as a
        // generic failure — unless this turn is stale (cancel/stop) or already
        // ended.
        if (!stale() && !terminalRef.current) {
          const kept: ChatMessage[] =
            assistant.length > 0
              ? [...withUser, { role: "assistant", content: assistant }]
              : withUser;
          endTurn(GENERIC_ERROR, kept);
        }
      } finally {
        // Only this turn (still current and not already ended) may release the
        // streaming flag; a stale turn must not clear a newer turn's state.
        if (!stale() && !terminalRef.current) {
          streamingRef.current = false;
          if (mountedRef.current) setStreaming(false);
        }
        if (!stale()) abortRef.current = null;
      }
    },
    [cid, commit, commitThinking, commitLiveTools],
  );

  const stop = useCallback(async (): Promise<void> => {
    if (!cid) return;
    const myGen = generationRef.current;

    // The stop answer is normally best-effort: a failed stop still ends the
    // turn locally, because the user asked to stop. A refusal the client can
    // understand is not a transport error, and 4 lists these among the route's
    // errors:
    //   - `403 banned` is a decision (3 `banned`: "No path may answer it with
    //     a retry or with silence"), so it escalates even when the turn has
    //     already ended: the shell must go.
    //   - `401 bad_session` and `404 not_found` are a stale session and a stale
    //     conversation id. A send routes both to recovery (3 `bad_session`:
    //     one re-exchange; 8(b): drop the id); stop answering "Stopped." left
    //     a dead shell until the next interaction. The shell already owns those
    //     effects, so the error only has to carry the code.
    // The route forwards Ordo's envelope verbatim, so the code is readable here.
    let code: string | undefined;
    try {
      const res = await fetch(`/api/conversations/${cid}/stop`, {
        method: "POST",
        credentials: "include",
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          code?: string;
        } | null;
        code = body?.code;
      }
    } catch {
      // A failed stop request still ends the turn locally; the user asked to
      // stop and the server stop signal is best-effort.
    }

    // A ban terminates the session, not just this turn, so it escalates even
    // if the turn has already ended: the shell must go. `fail` aborts the
    // reader and clears the streaming flag before setting the code, so nothing
    // keeps running behind the blocked screen. No refresh(): /api/me does not
    // know about the ban, answers 200, and would put the composer back.
    if (code === "banned") {
      fail("banned");
      return;
    }

    // A newer turn superseded this one while the stop was in flight: its state
    // is not ours to touch.
    if (myGen !== generationRef.current) return;

    // This turn ended on its own before the stop answer arrived (a final `done`
    // frame, or the user's stop landing second). `banned` already escalated
    // above because it ends the session, not the turn; a stale session or a
    // stale conversation id is still stale after the turn ends, so carry the
    // code to the shell's recovery instead of swallowing it (N9). Anything
    // else is the ended turn's own state and stays untouched.
    if (terminalRef.current) {
      if (
        mountedRef.current &&
        (code === "bad_session" || code === "not_found")
      ) {
        setError(code);
      }
      return;
    }

    // End the turn locally, keeping the partial text visible (docs §5(c)), and
    // abort the reader so its remaining frames are inert. The error carries the
    // recovery for a stale session or conversation; anything else — including
    // `401 bad_api_key`, a server misconfiguration the user cannot act on — is
    // an ordinary best-effort stop.
    abortRef.current?.abort();
    abortRef.current = null;
    generationRef.current += 1;
    terminalRef.current = true;
    streamingRef.current = false;
    liveCallsRef.current = [];
    commitThinking("");
    commitLiveTools([]);
    if (mountedRef.current) {
      setStreaming(false);
      setError(
        code === "bad_session" || code === "not_found" ? code : "stopped",
      );
    }
  }, [cid, commitThinking, commitLiveTools, fail]);

  return {
    messages,
    thinking,
    liveTools,
    streaming,
    error,
    send,
    stop,
    cancel,
    fail,
    setMessages,
  };
}
