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
//   tool_call → accumulate a tool call's streamed arguments into a live
//               "creating <file>…" card (shown while they arrive and kept
//               through execution; NEVER part of the answer)
//   tool_delta → append the already-decoded code of a file tool (create/edit)
//               onto its live card, so the code streams in highlighted. NEVER
//               part of the answer.
//   tool_result → the settled structured `display` for a tool; kept and aligned
//               to the reply's `## Tool:` sections at turn end so the finalized
//               message carries a `tools[]` array (docs §4/§5). NEVER part of
//               the answer.
//   delta  → append `t` to the live assistant message
//   status → the tool round is now executing; the live cards from `tool_call`
//            MUST persist through it (not be cleared), each dropping only as
//            its own `## Tool:` result section streams in
//   attachment → collect a produced file for download (never part of the reply)
//   notice → an app toast (e.g. the balance ran out during the turn)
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
//   by `myGen === generationRef.current`, so a late frame from an abandoned
//   turn is inert and cannot overwrite the new thread or end the next turn.
//   `cancel()` (conversation switch / new chat) aborts the reader and bumps the
//   generation. `stop()` deliberately does NOT: the server answers a stop with
//   trailing `attachment` frames and a terminal `error {"code":"stopped"}`
//   (docs §5), so the reader stays open until that terminal (or a bounded
//   fallback timer) ends the turn.

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "@/lib/toast";
import {
  applyToolCall,
  applyToolDelta,
  liveToolIdentity,
  settledToolIdentity,
  toLiveTools,
  type LiveTool,
  type LiveToolCall,
} from "@/lib/live-tools";
import {
  alignToolResults,
  parseToolCalls,
  TOOL_SECTION_END,
  type SettledToolResult,
} from "@/lib/tool-calls";
import { parseSseChunks } from "@/lib/sse";
import type { Attachment, ChatMessage, StreamEvent } from "@/lib/types";

/** Fallback code for a call that never produced a `{ code }` envelope. */
const GENERIC_ERROR = "error";

const TEST_ENV = process.env.NODE_ENV === "test";

/**
 * Every timer this hook owns, in milliseconds, in one injectable object.
 *
 * The defaults fork on `NODE_ENV` exactly once (tests get short timings so the
 * suite is fast), but the hook takes a partial config so a test can construct
 * the real ladder and observe each boundary instead of mutating a module
 * global. Production uses `DEFAULT_CHAT_STREAM_CONFIG` unchanged.
 */
export type ChatStreamConfig = {
  /**
   * Re-attach backoff after a dropped stream. The first retry is quick (the
   * transport often recovers immediately); later ones back off so a genuinely
   * long turn does not hammer the attach endpoint. The turn stays streaming
   * throughout, and after two failures the UI says so honestly
   * ("Still working on the server. The answer will appear here.").
   */
  reconnectBaseMs: number;
  reconnectMaxMs: number;
  /**
   * How long a dropped turn keeps trying to re-attach before the UI gives up.
   *
   * The server does not cancel a turn when its reader disappears (#234): it
   * keeps producing and persists the result, which for a many-round turn can
   * take minutes. Giving up after two quick attempts turned a turn that was
   * still being written into "Something went wrong" — the exact complaint this
   * window exists to stop. Three minutes covers a long tool-heavy turn; after
   * that the honest "still working on the server" line stays and the poll loop
   * keeps looking for the finished row.
   */
  reconnectWindowMs: number;
  /**
   * How often the live reply may be re-committed while deltas stream. A
   * per-token commit re-parses and re-renders the whole reply, which is O(n²)
   * over a turn; 50 ms caps the work at ~20 renders a second without visible
   * lag. Tests set this to 0 to commit synchronously.
   */
  liveRenderMs: number;
  /**
   * The silence watchdog's thresholds. It measures the *stream*, not the
   * answer: every frame resets it — a `delta`, a `reasoning` delta, a
   * `tool_*` event, or a bare `: keep-alive` comment.
   *
   * Ordo sends a `: keep-alive` comment every 15 s (`SSE_KEEPALIVE_SECONDS =
   * 15`) precisely so a long silent phase cannot look like a dead connection.
   * The thresholds are derived from that cadence, tolerating missed
   * keep-alives:
   *   20 s = 15 s + 5 s   (one missed keep-alive is normal jitter)
   *   60 s = 4 × 15 s     (four missed keep-alives means the stream is dead)
   * So the old 90 s threshold was wrong: a healthy two-minute thinking turn
   * with keep-alives every 15 s must never be ended by the client. A turn that
   * keeps receiving keep-alives may run indefinitely.
   */
  stillWorkingMs: number;
  watchdogTimeoutMs: number;
  /**
   * How long `stop()` waits for the server's terminal frame before ending the
   * turn locally. The server answers a stop with trailing `attachment` frames
   * and a terminal `error {"code":"stopped"}` (docs §5); this bounds the wait
   * so a dropped stream can never leave the UI hanging on the typing indicator.
   */
  stopFallbackMs: number;
};

export const DEFAULT_CHAT_STREAM_CONFIG: ChatStreamConfig = {
  reconnectBaseMs: TEST_ENV ? 20 : 250,
  reconnectMaxMs: 4000,
  reconnectWindowMs: TEST_ENV ? 250 : 180_000,
  liveRenderMs: TEST_ENV ? 0 : 50,
  stillWorkingMs: 20_000,
  watchdogTimeoutMs: 60_000,
  stopFallbackMs: 5000,
};

/** Read-only view of the watchdog thresholds for callers/tests that only read. */
export const TURN_WATCHDOG = {
  stillWorkingMs: DEFAULT_CHAT_STREAM_CONFIG.stillWorkingMs,
  timeoutMs: DEFAULT_CHAT_STREAM_CONFIG.watchdogTimeoutMs,
} as const;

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
  /**
   * True while a dropped stream is being re-attached
   * (`GET .../turns/{turn_id}/stream`). The turn is still the same one: the
   * partial answer, thinking panel and live tool cards stay in place.
   */
  reconnecting: boolean;
  /**
   * True once re-attaching has failed at least twice. The UI then replaces the
   * quiet "Reconnecting…" line with the honest "Still working on the server"
   * copy, while continuing to retry in the background.
   */
  stillWorkingOnServer: boolean;
  /**
   * True when a streaming turn has gone silent for `stillWorkingMs`.
   * The shell shows "Still working…" so a slow provider is distinguishable from
   * a frozen app. Cleared as soon as a frame arrives or the turn ends.
   */
  stillWorking: boolean;
  /** The §5/§3 error code for the last failed turn, if any. */
  error?: string;
  /**
   * The 429 `Retry-After` (in seconds) when the failed turn carried one, so the
   * UI can disable its retry until the cooldown ends. `undefined` otherwise.
   */
  retryAfter?: number;
  /**
   * Sends one turn: `POST /api/conversations/{cid}/messages`.
   *
   * `appendUser: false` re-sends the text without adding a second user bubble —
   * the retry path, where the message is already in the thread and on Ordo.
   */
  send: (
    text: string,
    upload?: string,
    cidOverride?: string,
    options?: { appendUser?: boolean; replaceFailed?: boolean },
  ) => Promise<void>;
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
function readRetryAfter(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  if (raw === null) return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined;
}

async function readErrorInfo(
  res: Response,
): Promise<{ code: string; retryAfter?: number }> {
  try {
    const body = (await res.json()) as { code?: unknown };
    if (typeof body?.code === "string") {
      return { code: body.code, retryAfter: readRetryAfter(res) };
    }
  } catch {
    // No JSON envelope — keep the generic code (the header may still exist).
  }
  return { code: GENERIC_ERROR, retryAfter: readRetryAfter(res) };
}

export function useChatStream(
  cid: string | null,
  timing: Partial<ChatStreamConfig> = {},
): UseChatStreamResult {
  const {
    reconnectBaseMs = DEFAULT_CHAT_STREAM_CONFIG.reconnectBaseMs,
    reconnectMaxMs = DEFAULT_CHAT_STREAM_CONFIG.reconnectMaxMs,
    reconnectWindowMs = DEFAULT_CHAT_STREAM_CONFIG.reconnectWindowMs,
    liveRenderMs = DEFAULT_CHAT_STREAM_CONFIG.liveRenderMs,
    stillWorkingMs = DEFAULT_CHAT_STREAM_CONFIG.stillWorkingMs,
    watchdogTimeoutMs = DEFAULT_CHAT_STREAM_CONFIG.watchdogTimeoutMs,
    stopFallbackMs = DEFAULT_CHAT_STREAM_CONFIG.stopFallbackMs,
  } = timing;
  const [messages, setMessagesState] = useState<ChatMessage[]>([]);
  const [thinking, setThinkingState] = useState("");
  const [liveTools, setLiveToolsState] = useState<LiveTool[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [stillWorking, setStillWorking] = useState(false);
  const [reconnecting, setReconnectingState] = useState(false);
  const [stillWorkingOnServer, setStillWorkingOnServerState] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [retryAfter, setRetryAfter] = useState<number | undefined>(undefined);

  // Synchronous mirrors so async stream callbacks read the true current value,
  // not a stale render snapshot (React state updates are asynchronous).
  const messagesRef = useRef<ChatMessage[]>([]);
  const thinkingRef = useRef("");
  const liveToolsRef = useRef<LiveTool[]>([]);
  // The raw `tool_call` accumulator (keyed by a round-scoped index; see below).
  const liveCallsRef = useRef<LiveToolCall[]>([]);
  // The tool round counter for this turn. The wire `i` restarts at 0 each round
  // (docs §5), and live cards now survive `status` (execution), so two rounds
  // could otherwise both own index 0 and a new round's fragments would
  // concatenate onto a lingering card. Scoping the key by round keeps every
  // call distinct across the whole turn.
  const liveRoundRef = useRef(0);
  // The round whose cards were seeded from `status` alone (no `tool_call`
  // fragments), or -1. If `tool_call` fragments later arrive for that same
  // round, the seeds are discarded and the real fragments take over, so a name
  // is never doubled.
  const seededRoundRef = useRef(-1);
  const streamingRef = useRef(false);
  const stillWorkingRef = useRef(false);
  const reconnectingRef = useRef(false);
  const slowReconnectRef = useRef(false);
  // The current turn's silence watchdog timers (see `TURN_WATCHDOG`).
  const watchdogRef = useRef<{
    stillWorking?: ReturnType<typeof setTimeout>;
    timeout?: ReturnType<typeof setTimeout>;
  }>({});
  // Set once the current turn has applied its single terminal frame; every
  // later event (and a later terminal frame) is then ignored.
  const terminalRef = useRef(false);
  // Per-turn identity (review I1): incremented at the start of every `send` and
  // bumped on `cancel`/`stop`, so an abandoned turn's frame is inert.
  const generationRef = useRef(0);
  // The in-flight turn's abort handle, so `cancel`/`stop` can cancel the reader.
  const abortRef = useRef<AbortController | null>(null);
  // The pending `stop()` safety-fallback timer (< 0 while none). Cleared as soon
  // as the turn's terminal frame (or a cancel/unmount) lands.
  const stopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The current turn's local "stop landed without a terminal frame" finalizer,
  // so `stop()` can persist the partial answer and finished tool cards without
  // reaching into the send closure.
  const finishStoppedRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  // The pending reconnect `delay()` timer, so unmount can cancel the loop
  // instead of leaving a 180 s chain of timers running on a dead component.
  const delayTimerRef = useRef<{
    timer: ReturnType<typeof setTimeout>;
    resolve: () => void;
  } | null>(null);
  // The coalesced live-reply commit timer (see `scheduleLiveCommit`).
  const liveCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Unmount is the same transition as `abandonTurn`: abort the reader so a
      // tool-heavy turn cannot keep draining (and holding the socket and the
      // whole reply) behind a shell that no longer exists, and clear every
      // timer this hook owns.
      generationRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      finishStoppedRef.current = null;
      terminalRef.current = true;
      streamingRef.current = false;
      if (stopTimerRef.current) {
        clearTimeout(stopTimerRef.current);
        stopTimerRef.current = null;
      }
      if (delayTimerRef.current) {
        clearTimeout(delayTimerRef.current.timer);
        // Resolve the pending reconnect wait so the `send` promise settles
        // instead of being parked on a timer that will never fire.
        delayTimerRef.current.resolve();
        delayTimerRef.current = null;
      }
      if (liveCommitTimerRef.current) {
        clearTimeout(liveCommitTimerRef.current);
        liveCommitTimerRef.current = null;
      }
      const timers = watchdogRef.current;
      if (timers.stillWorking) clearTimeout(timers.stillWorking);
      if (timers.timeout) clearTimeout(timers.timeout);
      watchdogRef.current = {};
      reconnectingRef.current = false;
      slowReconnectRef.current = false;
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

  /** Stops the current turn's watchdog timers and clears "Still working…". */
  const clearWatchdog = useCallback(() => {
    const timers = watchdogRef.current;
    if (timers.stillWorking) clearTimeout(timers.stillWorking);
    if (timers.timeout) clearTimeout(timers.timeout);
    watchdogRef.current = {};
    stillWorkingRef.current = false;
    if (mountedRef.current) setStillWorking(false);
  }, []);

  /** Clears the reconnect UI state (a terminal/abandoned/new turn). */
  const clearReconnect = useCallback(() => {
    reconnectingRef.current = false;
    slowReconnectRef.current = false;
    if (mountedRef.current) {
      setReconnectingState(false);
      setStillWorkingOnServerState(false);
    }
  }, []);

  /** Aborts the in-flight reader and makes its frames inert. */
  const abandonTurn = useCallback(() => {
    generationRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    terminalRef.current = true;
    streamingRef.current = false;
    // A pending stop fallback is moot once the turn is abandoned.
    if (stopTimerRef.current) {
      clearTimeout(stopTimerRef.current);
      stopTimerRef.current = null;
    }
    liveCallsRef.current = [];
    clearWatchdog();
    clearReconnect();
    seededRoundRef.current = -1;
    commitThinking("");
    commitLiveTools([]);
    if (mountedRef.current) setStreaming(false);
  }, [clearWatchdog, clearReconnect, commitThinking, commitLiveTools]);

  const cancel = useCallback(() => {
    abandonTurn();
    // Cancelling is not a user-visible failure.
    if (mountedRef.current) {
      setError(undefined);
      setRetryAfter(undefined);
    }
  }, [abandonTurn]);

  const fail = useCallback(
    (code: string) => {
      abandonTurn();
      if (mountedRef.current) {
        setError(code);
        setRetryAfter(undefined);
      }
    },
    [abandonTurn],
  );

  const send = useCallback(
    async (
      text: string,
      upload?: string,
      cidOverride?: string,
      options?: { appendUser?: boolean; replaceFailed?: boolean },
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
      clearWatchdog();
      clearReconnect();
      setStreaming(true);
      setError(undefined);
      setRetryAfter(undefined);

      const controller = new AbortController();
      abortRef.current = controller;

      // Snapshot the thread, append the user turn and an empty assistant turn
      // (the typing indicator shows while `streaming`). A retry re-sends text
      // that is already in the thread and on Ordo, so it skips the user bubble.
      // A retry replaces the failed partial rather than stacking a second,
      // identical assistant bubble beside it (the thread must match the row a
      // reload will show). `appendUser: false` means the user turn is already
      // in the thread and on Ordo.
      let base = messagesRef.current;
      if (
        options?.replaceFailed &&
        base.at(-1)?.role === "assistant"
      ) {
        base = base.slice(0, -1);
      }
      // The optimistic user turn carries the attachment, so the thread can show
      // which file was sent even after the composer's chip is cleared. A
      // file-only send has empty text but must never render an empty bubble.
      const userTurn: ChatMessage = { role: "user", content: text };
      if (upload) userTurn.attachments = [{ filename: upload }];
      const withUser: ChatMessage[] =
        options?.appendUser === false ? base : [...base, userTurn];
      let assistant = "";
      // The turn's produced files from `attachment` frames (§5 "Attachments").
      // Metadata only; they ride on the finalized assistant message. The server
      // persists the same payloads, so a reloaded thread renders the same list.
      let attachments: Attachment[] = [];
      // This turn's `tool_result` frames, in arrival order. Kept locally so the
      // finalized message carries the aligned `tools[]` (docs §4/§5).
      let toolResults: SettledToolResult[] = [];
      commit([...withUser, { role: "assistant", content: "" }]);

      // The number of `<!-- /tool -->` terminators already seen in the reply. A
      // section is settled by its terminator, not by its heading, so this is
      // both the redemption gate (below) and the alignment cache key.
      let lastSectionEndCount = 0;

      // --- Live delta coalescing -------------------------------------------
      // A `delta` can arrive per token. Committing on each one re-parses and
      // re-renders the whole reply (O(n²) over a turn) and spams the live
      // region. Accumulate the text and commit at most every DELTA_COMMIT_MS;
      // the terminal always flushes immediately.
      const clearCommitTimer = () => {
        if (liveCommitTimerRef.current) {
          clearTimeout(liveCommitTimerRef.current);
          liveCommitTimerRef.current = null;
        }
      };
      const flushLive = () => {
        clearCommitTimer();
        if (stale() || terminalRef.current) return;
        commit([...withUser, assistantTurn(assistant)]);
      };
      const scheduleLiveCommit = () => {
        // A test (or a caller that opts out) renders every delta.
        if (liveRenderMs <= 0) {
          flushLive();
          return;
        }
        if (liveCommitTimerRef.current) return;
        liveCommitTimerRef.current = setTimeout(() => {
          liveCommitTimerRef.current = null;
          flushLive();
        }, liveRenderMs);
      };

      // --- Frame cursor ----------------------------------------------------
      // The last delta payload applied, for a server that repeats a frame (a
      // byte-identical duplicate append is never intended). And, while an
      // attach stream is open, the text it has replayed so far: an attach that
      // replays from frame 0 must not append its prefix a second time.
      let lastDeltaText: string | null = null;
      let attachReplay: string | null = null;
      // The last few characters of applied reply text, so a `<!-- /tool -->`
      // terminator split across two deltas is still noticed without scanning
      // the whole reply on every token.
      let sectionCarry = "";
      const sectionEnded = (chunk: string): boolean => {
        const hay = sectionCarry + chunk;
        const found = hay.indexOf(TOOL_SECTION_END) !== -1;
        sectionCarry = hay.slice(-(Math.max(1, TOOL_SECTION_END.length - 1)));
        return found;
      };

      /**
       * Applies one `delta` payload. Returns true when the accumulated reply
       * grew. `replay` is true while consuming an attach stream.
       */
      const applyDelta = (t: string, replay: boolean): boolean => {
        if (t === "") return false;
        if (replay) {
          attachReplay = (attachReplay ?? "") + t;
          if (assistant.startsWith(attachReplay)) {
            // Still inside the already-applied prefix.
            return false;
          }
          if (
            attachReplay.length > assistant.length &&
            assistant === attachReplay.slice(0, assistant.length)
          ) {
            // The replay ended and this frame carried new text: append only
            // the part past what we already had.
            const fresh = attachReplay.slice(assistant.length);
            attachReplay = null;
            lastDeltaText = t;
            assistant += fresh;
            return true;
          }
          // Not a replay of what we have: fall through and append normally.
          attachReplay = null;
        }
        if (t === lastDeltaText) return false;
        lastDeltaText = t;
        assistant += t;
        return true;
      };

      // The `tools[]` aligned to the reply's `## Tool:` sections, recomputed only
      // when the inputs that can change the mapping do: a `tool_result` landed
      // (`toolResults` identity) or a section boundary was crossed
      // (`lastSectionEndCount`). `assistantTurn` runs on EVERY `delta`, so
      // re-running `alignToolResults` — a full `parseToolCalls` over the whole
      // cumulative reply — on each of them made the turn O(n²). Keyed here (not
      // module-wide) so it resets per turn.
      let aligned: {
        results: readonly SettledToolResult[];
        ends: number;
        value: SettledToolResult[];
      } | null = null;
      const alignedTools = (content: string): SettledToolResult[] => {
        if (
          !aligned ||
          aligned.results !== toolResults ||
          aligned.ends !== lastSectionEndCount
        ) {
          aligned = {
            results: toolResults,
            ends: lastSectionEndCount,
            value: alignToolResults(content, toolResults),
          };
        }
        return aligned.value;
      };

      /**
       * The finalized assistant message. `attachments` (files produced) and
       * `tools` (structured tool displays) are attached only when the turn
       * produced them, so a plain turn's message stays `{role, content}` (keeps
       * stored-history shapes and existing assertions equal). `tools` is aligned
       * to the reply's `## Tool:` sections positionally, so the renderer can map
       * `tools[k]` to the k-th section (docs §4).
       */
      const assistantTurn = (content: string): ChatMessage => {
        const tools = alignedTools(content);
        const message: ChatMessage = { role: "assistant", content };
        if (attachments.length > 0) message.attachments = attachments;
        if (tools.length > 0) message.tools = tools;
        return message;
      };
      /**
       * The finalized message for a turn that ends before every settled
       * `tool_result` got its `## Tool:` section (the user stopped during the
       * tool phase). The finished cards must stay in the thread, so append a
       * heading for each unmatched result; `assistantTurn` then aligns its
       * display as usual. Only used at a terminal, never while streaming.
       */
      const assistantTurnKeepingTools = (content: string): ChatMessage => {
        const sections = parseToolCalls(content).filter(
          (segment) => segment.type === "tool",
        );
        const totals = new Map<string, number>();
        for (const section of sections) {
          totals.set(section.name, (totals.get(section.name) ?? 0) + 1);
        }
        let extended = content;
        for (const result of toolResults) {
          const seen = totals.get(result.name) ?? 0;
          if (seen > 0) {
            totals.set(result.name, seen - 1);
            continue;
          }
          extended += `\n\n## Tool: ${result.name}\n\n<!-- /tool -->\n\n`;
        }
        return assistantTurn(extended);
      };

      /** Ends this turn locally as `stopped`, keeping all work already shown. */
      const finishStoppedLocally = () => {
        if (stale() || terminalRef.current) return;
        clearCommitTimer();
        abortRef.current?.abort();
        abortRef.current = null;
        terminalRef.current = true;
        streamingRef.current = false;
        commit([...withUser, assistantTurnKeepingTools(assistant)]);
        liveCallsRef.current = [];
        seededRoundRef.current = -1;
        clearWatchdog();
        clearReconnect();
        commitThinking("");
        commitLiveTools([]);
        if (mountedRef.current) {
          setStreaming(false);
          setError("stopped");
        }
      };
      finishStoppedRef.current = finishStoppedLocally;

      // Each turn starts with no thinking text and no live tool cards (a fresh
      // turn replaces the previous turn's, even for the same conversation).
      commitThinking("");
      liveCallsRef.current = [];
      liveRoundRef.current = 0;
      seededRoundRef.current = -1;
      commitLiveTools([]);

      // Keys a wire `i` (which restarts at 0 each round) as a turn-scoped index,
      // so live cards from different rounds can never collide or merge.
      const scopedIndex = (wireIndex: number) => liveRoundRef.current * 1000 + wireIndex;

      // How many settled `## Tool:` sections of each identity (name + filename
      // for file tools) have already been redeemed against a live card this
      // turn. Compared against the running total in `assistant`, so replaying
      // the whole (cumulative) reply on every delta never re-debits an earlier
      // round's sections against a later round's still-live cards.
      const redeemed = new Map<string, number>();

      /**
       * Drops the live tool cards whose completed `## Tool: <name>` sections have
       * now appeared in the accumulated reply, so the settled timeline owns them
       * and a tool never renders twice at the handover.
       *
       * Matched by **occurrence**, not by name alone: a round may call the same
       * tool several times (`read_file` on several files, several `create_file`s),
       * and each call needs its own card until its own section lands. A
       * name-only set suppressed every repeat the instant the first section
       * appeared — so the later live cards never showed and the whole round
       * looked silent until it finished. Occurrence matching is also cumulative-
       * safe: only the sections not yet redeemed are counted.
       *
       * A section counts as settled only once its `<!-- /tool -->` terminator has
       * arrived, so the live card is not dropped a few frames early (at the
       * heading) and the handover lands exactly when the section is complete.
       */
      const dropCompletedLiveTools = (content: string) => {
        const endCount = content.split(TOOL_SECTION_END).length - 1;
        if (endCount === lastSectionEndCount) return;
        const newlySettled = endCount - lastSectionEndCount;
        lastSectionEndCount = endCount;
        const totals = new Map<string, number>();
        for (const segment of parseToolCalls(content)) {
          if (segment.type === "tool") {
            const identity = settledToolIdentity(segment.name, segment.body);
            totals.set(identity, (totals.get(identity) ?? 0) + 1);
          }
        }
        let changed = false;
        let matchedNamed = 0;
        const remaining = liveCallsRef.current.filter((call) => {
          // An unnamed call can never match a section by name (a `## Tool:`
          // section always carries a name); it is redeemed positionally below.
          if (call.name === "") return true;
          // Match by the same identity the settled renderer derives — name plus
          // filename for file tools — so reversed results drop the file whose
          // section actually landed, not whichever call happened to be first.
          const identity = liveToolIdentity(call.name, call.args);
          const seen = redeemed.get(identity) ?? 0;
          if (seen < (totals.get(identity) ?? 0)) {
            // This call's section has settled: consume one occurrence.
            redeemed.set(identity, seen + 1);
            matchedNamed += 1;
            changed = true;
            return false;
          }
          return true;
        });
        // Unnamed cards (a provider that streams `name: ""` on every fragment and
        // emits no `tool_delta`/seed) are redeemed positionally: each newly
        // settled section that no named card absorbed consumes the oldest
        // remaining unnamed card, so it does not linger as a ghost "Working" row
        // until the turn ends (docs tool-component-conflict.md Conflict 8).
        let unnamedBudget = newlySettled - matchedNamed;
        const pruned = remaining.filter((call) => {
          if (call.name === "" && unnamedBudget > 0) {
            unnamedBudget -= 1;
            changed = true;
            return false;
          }
          return true;
        });
        if (!changed) return;
        liveCallsRef.current = pruned;
        commitLiveTools(toLiveTools(pruned));
      };

      /** Applies the single terminal state of the turn (stale-guarded). */
      const endTurn = (
        code: string | undefined,
        next: ChatMessage[],
        retryAfterSeconds?: number,
      ) => {
        if (stale()) return;
        clearCommitTimer();
        terminalRef.current = true;
        streamingRef.current = false;
        abortRef.current = null;
        // The terminal frame landed: a pending stop safety fallback is moot.
        if (stopTimerRef.current) {
          clearTimeout(stopTimerRef.current);
          stopTimerRef.current = null;
        }
        clearWatchdog();
        clearReconnect();
        commit(next);
        // Thinking and live tool cards are transient: once the turn ends the
        // answer (with its settled tool sections) stands alone.
        commitThinking("");
        liveCallsRef.current = [];
        seededRoundRef.current = -1;
        commitLiveTools([]);
        if (mountedRef.current) {
          setStreaming(false);
          setError(code);
          setRetryAfter(retryAfterSeconds);
        }
      };

      /**
       * Restarts the silence watchdog. Every frame — including a `: keep-alive`
       * comment, which `parseSseChunks` ignores — arrives as a read, so the
       * clock resets on activity and only a truly silent turn trips it.
       */
      const armWatchdog = () => {
        const timers = watchdogRef.current;
        if (timers.stillWorking) clearTimeout(timers.stillWorking);
        if (timers.timeout) clearTimeout(timers.timeout);
        stillWorkingRef.current = false;
        if (mountedRef.current) setStillWorking(false);
        timers.stillWorking = setTimeout(() => {
          if (stale() || terminalRef.current) return;
          stillWorkingRef.current = true;
          if (mountedRef.current) setStillWorking(true);
        }, stillWorkingMs);
        timers.timeout = setTimeout(() => {
          if (stale() || terminalRef.current) return;
          // Keep whatever the model already wrote, as with any failed turn.
          const kept: ChatMessage[] =
            assistant.length > 0 || attachments.length > 0
              ? [...withUser, assistantTurn(assistant)]
              : withUser;
          // Unblock the reader before ending: the next read would otherwise
          // hang forever behind a turn the user already saw fail.
          controller.abort();
          endTurn("llm_timeout", kept);
        }, watchdogTimeoutMs);
      };

      // The watchdog covers the wait for headers as well as the stream body.
      armWatchdog();

      let res: Response;
      try {
        const body: Record<string, string | boolean> = { text };
        if (upload) body.upload = upload;
        // A retry re-sends text Ordo already stored: tell the server so it reuses
        // the last user row instead of appending a duplicate (ordo #231).
        if (options?.appendUser === false) body.retry = true;
        res = await fetch(`/api/conversations/${targetCid}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
          credentials: "include",
        });
      } catch {
        // A fetch abort (cancel/stop) rejects too; the stale guard drops it so
        // no error is surfaced. The watchdog's own abort already ended the turn.
        if (!terminalRef.current) endTurn(GENERIC_ERROR, withUser);
        return;
      }

      if (stale()) return;

      // Headers are activity too: restart the clock before waiting on the body.
      armWatchdog();

      // Non-2xx before the stream starts (§4 pre-chat errors): surface the code
      // and drop the empty assistant reply, keeping the user message.
      if (!res.ok) {
        const info = await readErrorInfo(res);
        if (stale()) return;
        // D10: `busy` has one surface — the inline card. A toast repeating it in
        // different words was the second announcement the audit found.
        endTurn(info.code, withUser, info.retryAfter);
        return;
      }

      if (!res.body) {
        endTurn(GENERIC_ERROR, withUser);
        return;
      }

      let turnId: string | null = null;

      // The metadata of the last body that ended without a terminal frame, so
      // the stream_lost warning can still name exactly what was seen.
      let lastLost: { framesSeen: number; lastFrameAt: number } | null = null;

      /**
       * Applies one parsed frame to the turn (shared by send and re-attach).
       * `replay` is true only for an attach stream, which may begin with frames
       * this turn already applied.
       */
      const applyEvent = (event: StreamEvent, replay: boolean): void => {
        switch (event.type) {
          case "turn":
            // The first frame carrying the server-assigned turn id. Keep it for
            // the life of the turn so a dropped stream can re-attach rather than
            // throw the user's work away.
            turnId = event.turnId;
            return;
          case "reasoning":
            // Hidden chain-of-thought: accumulate for the "thinking" panel.
            // It is NOT appended to `assistant`, so it can never reach the
            // rendered answer or `done.reply`.
            commitThinking(thinkingRef.current + event.t);
            return;
          case "tool_call":
            // A live fragment of a tool call's arguments (§5 "Live tool
            // calls"). Accumulate it so a "creating <file>…" card can appear
            // while the arguments still stream — and keep showing it through
            // the round's execution. It is NOT appended to `assistant`, so it
            // can never reach the answer or `done.reply`.
            //
            // If this round was seeded from `status` alone (no arguments, no
            // code), real fragments supersede the guess: drop those placeholder
            // cards. A card seeded from a `tool_delta` keeps its streamed code
            // (only its `seeded` flag clears, so the first fragment adopts the
            // name instead of doubling it).
            if (seededRoundRef.current === liveRoundRef.current) {
              liveCallsRef.current = liveCallsRef.current.filter(
                (call) => !(call.seeded && call.code === ""),
              );
              seededRoundRef.current = -1;
            }
            liveCallsRef.current = applyToolCall(
              liveCallsRef.current,
              scopedIndex(event.i),
              event.name,
              event.a,
            );
            commitLiveTools(toLiveTools(liveCallsRef.current));
            return;
          case "tool_delta":
            // docs §5 "Live tool calls": the already-decoded code of a file
            // tool (create/edit) as it is written. Concatenate `t` per index
            // (no JSON parsing) so the live card can stream highlighted code.
            // It is NOT appended to `assistant` (never in the reply).
            liveCallsRef.current = applyToolDelta(
              liveCallsRef.current,
              scopedIndex(event.i),
              event.name,
              event.f,
              event.t,
            );
            commitLiveTools(toLiveTools(liveCallsRef.current));
            return;
          case "tool_result":
            // docs §5 "Structured tool results": the settled rich card for
            // one tool, emitted just before its `## Tool:` section. Keep its
            // `display` (in arrival order) so the finalized reply can carry
            // the aligned `tools[]` (docs §4). A failed file tool's machine
            // code rides along for the human sentence; neither ever enters
            // the answer.
            toolResults = [
              ...toolResults,
              {
                name: event.name,
                display: event.display,
                ...(event.error ? { error: event.error } : {}),
              },
            ];
            return;
          case "delta":
            if (!applyDelta(event.t, replay)) return;
            // A tool's result section may have just completed: drop the
            // matching live card so the settled timeline owns it and the
            // tool never shows twice. This must run BEFORE the commit so
            // the same render can attach the settled `tools[]` (below): the
            // live card must hand its DOM node straight to the settled card,
            // never disappear for a frame and remount at `done`.
            // Only a delta that completed a section terminator needs the
            // full-reply scan. The gate inside is the exact terminator count,
            // so the common token never re-parses the reply.
            if (sectionEnded(event.t)) dropCompletedLiveTools(assistant);
            // Carry the aligned `tools[]` while the turn is still streaming
            // (not only on the finalized message), coalesced so N tokens do not
            // mean N full-Markdown renders.
            scheduleLiveCommit();
            return;
          case "attachment":
            // A produced file, offered for download (§5 "Attachments").
            // Metadata only; it rides on the finalized assistant message.
            attachments = [
              ...attachments,
              {
                filename: event.filename,
                size: event.size,
                zipped: event.zipped,
                count: event.count,
              },
            ];
            return;
          case "status":
            // The tool round is executing (`status` arrives "when the tool
            // actually runs", docs §5). The cards built from the `tool_call`
            // fragments MUST keep showing through execution — clearing here
            // blanked them for the whole (long) run and the row only
            // reappeared once the result `delta` landed, which is exactly
            // the "silent, then everything at once" bug. Each card is
            // removed individually by `dropCompletedLiveTools` as its own
            // result section streams in.
            //
            // Advance the round first so this round's `tool_call` indices
            // (which restart at 0) never collide with a still-visible card
            // from the previous round.
            liveRoundRef.current += 1;
            // If no `tool_call` fragments preceded this round (a provider
            // that streams no arguments), seed a plain "working" card from
            // the round's tool names so activity is never silent.
            if (liveCallsRef.current.length === 0 && event.tools.length > 0) {
              liveCallsRef.current = event.tools.map((name, index) => ({
                index: scopedIndex(index),
                name,
                args: "",
                code: "",
                content: "",
                oldString: "",
                newString: "",
                seeded: true,
              }));
              seededRoundRef.current = liveRoundRef.current;
              commitLiveTools(toLiveTools(liveCallsRef.current));
            }
            return;
          case "notice":
            toast("You've run out of balance. Top up to keep chatting.");
            return;
          case "error":
            // D10: an in-stream `busy` is shown once, by the inline card the
            // shell renders from `error`; no second toast.
            if (event.code === "content_blocked") {
              // The offending text must never be rendered: drop the partial.
              endTurn(event.code, withUser);
            } else if (event.code === "stopped") {
              // A stop keeps every finished tool card, including one whose
              // `## Tool:` section had not streamed yet.
              endTurn(event.code, [
                ...withUser,
                assistantTurnKeepingTools(assistant),
              ]);
            } else if (assistant.length > 0 || attachments.length > 0) {
              // Keep the partial as the stopped/failed answer. Files
              // produced before a user stop (attachment frames precede the
              // terminal `error {"code":"stopped"}`, docs §5) ride on the
              // finalized message even when no prose was emitted yet (the
              // stop landed during the silent tool phase).
              endTurn(event.code, [...withUser, assistantTurn(assistant)]);
            } else {
              endTurn(event.code, withUser);
            }
            return;
          case "done":
            endTurn(undefined, [...withUser, assistantTurn(event.reply)]);
            return;
        }
      };

      /**
       * Consumes one SSE body into the current turn. Returns true when the turn
       * ended (terminal frame, cancel, or stale), false when the body ended
       * without a terminal frame (the caller may re-attach).
       */
      const consumeStream = async (
        body: ReadableStream<Uint8Array>,
        replay = false,
      ): Promise<boolean> => {
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        // Evidence for a body that ends without a terminal frame. Both counters
        // are stream metadata only: never the reply, reasoning, or tool arguments.
        let framesSeen = 0;
        let lastFrameAt = Date.now();

        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (stale()) {
              await reader.cancel().catch(() => undefined);
              return true;
            }
            if (done) {
              // A clean EOF is not a successful turn unless a terminal frame
              // arrived first (docs §5 promises exactly one `done`/`error`).
              if (!terminalRef.current) {
                lastLost = { framesSeen, lastFrameAt };
                return false;
              }
              return true;
            }

            // Any chunk is activity — a data frame or a bare `: keep-alive`.
            armWatchdog();

            const text = decoder.decode(value, { stream: true });
            // Count every complete frame, including keep-alive comments the
            // parser drops, and reset the clock on any frame of any kind.
            lastFrameAt = Date.now();
            const combined = (buffer + text).replace(/\r\n/g, "\n");
            framesSeen += combined.split("\n\n").length - 1;
            const parsed = parseSseChunks(text, buffer);
            buffer = parsed.buffer;

            for (const event of parsed.events) {
              // Exactly one terminal frame per turn (Review Focus 2) and never a
              // stale one (review I1): ignore everything once this turn has ended
              // or been superseded.
              if (stale() || terminalRef.current) break;
              applyEvent(event, replay);
            }

            if (terminalRef.current) {
              await reader.cancel().catch(() => undefined);
              return true;
            }
          }
        } catch {
          // A stream that dropped (or was aborted) mid-read. Unless this turn is
          // stale (cancel/stop) or already ended, the caller decides whether it
          // can re-attach; report it as a lost body, not a success.
          if (!stale() && !terminalRef.current) {
            lastLost = { framesSeen, lastFrameAt };
            return false;
          }
          return true;
        }
      };

      const delay = (ms: number) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (delayTimerRef.current?.timer === timer) {
              delayTimerRef.current = null;
            }
            resolve();
          }, ms);
          delayTimerRef.current = { timer, resolve };
        });

      const setReconnecting = (on: boolean) => {
        reconnectingRef.current = on;
        if (mountedRef.current) setReconnectingState(on);
      };

      const markSlowReconnect = () => {
        slowReconnectRef.current = true;
        if (mountedRef.current) setStillWorkingOnServerState(true);
      };

      /**
       * Polls the conversation history for the completed reply. Used only when
       * the original stream never carried a turn id (so there is nothing to
       * attach to) and on an attach 404 — the persisted row is then the truth.
       * Never posts the user's message again.
       */
      const pollCompletedReply = async (): Promise<ChatMessage | null> => {
        try {
          const res = await fetch(`/api/conversations/${targetCid}`, {
            method: "GET",
            credentials: "include",
            signal: controller.signal,
          });
          if (stale()) return null;
          if (!res.ok) return null;
          const data = (await res.json()) as { messages?: unknown };
          if (stale() || !Array.isArray(data.messages)) return null;
          const history = data.messages as ChatMessage[];
          let lastUser = -1;
          let lastAssistant = -1;
          history.forEach((message, index) => {
            if (message?.role === "user") lastUser = index;
            if (message?.role === "assistant") lastAssistant = index;
          });
          // The newest row must be the assistant reply that follows the user's
          // turn; an older assistant row (or a turn still running) is not an
          // answer to adopt.
          if (lastAssistant <= lastUser || lastAssistant !== history.length - 1) {
            return null;
          }
          const adopted = history[lastAssistant];
          if (!adopted || typeof adopted.content !== "string") return null;
          // Never replace a longer partial with a shorter, older one.
          if (
            assistant.length > 0 &&
            adopted.content.length < assistant.length &&
            !adopted.content.includes(assistant)
          ) {
            return null;
          }
          return adopted;
        } catch {
          return null;
        }
      };

      /**
       * Re-attaches after the body ended without a terminal frame (or the fetch
       * threw mid-turn). This is a read-only recovery: it NEVER posts the user's
       * message again. The partial text, thinking and live tool cards stay in
       * place across the reconnect, so the turn keeps its identity.
       */
      const reconnect = async (): Promise<void> => {
        if (stale() || terminalRef.current) return;

        // Make sure what already arrived is in the thread before the quiet
        // "Reconnecting…" line appears. The user's work is never cleared.
        commit([...withUser, assistantTurn(assistant)]);
        setReconnecting(true);

        let attempts = 0;
        const deadline = Date.now() + reconnectWindowMs;
        while (!stale() && !terminalRef.current && Date.now() < deadline) {
          attempts += 1;

          if (turnId !== null) {
            // The attach stream is a GET and carries no body: reconnecting can
            // never duplicate the user's message or open a second turn.
            let attached: Response | null = null;
            try {
              attached = await fetch(
                `/api/conversations/${targetCid}/turns/${encodeURIComponent(turnId)}/stream`,
                {
                  method: "GET",
                  credentials: "include",
                  signal: controller.signal,
                },
              );
            } catch {
              attached = null;
            }
            if (stale() || terminalRef.current) return;

            if (attached?.ok && attached.body) {
              // Attached: the quiet reconnect line goes away; the original
              // spinner, thinking panel and live cards all remain untouched.
              setReconnecting(false);
              // A fresh attach starts its own replay cursor.
              attachReplay = null;
              lastDeltaText = null;
              const ended = await consumeStream(attached.body, true);
              if (ended) return;
              // The attach ended without a terminal frame: the turn may have
              // finished between the drop and the attach, in which case the
              // persisted row IS the answer — adopt it before trying again.
              const finished = await pollCompletedReply();
              if (terminalRef.current) return;
              if (finished) {
                endTurn(undefined, [...withUser, finished]);
                return;
              }
              // Otherwise the attach dropped too: keep trying the same turn id.
              setReconnecting(true);
            } else if (
              attached &&
              (attached.status === 404 || attached.status === 410)
            ) {
              // The turn may have finished (or vanished) between the drop and
              // the attach; the persisted row is then the answer.
              const adopted = await pollCompletedReply();
              if (terminalRef.current) return;
              if (adopted) {
                endTurn(undefined, [...withUser, adopted]);
                return;
              }
            }

            if (attempts >= 2) markSlowReconnect();
            await delay(
              Math.min(reconnectBaseMs * 2 ** (attempts - 1), reconnectMaxMs),
            );
            continue;
          }

          // No turn id ever arrived. After the reconnect window, adopt the
          // newest persisted message if the turn completed meanwhile.
          const adopted = await pollCompletedReply();
          if (terminalRef.current) return;
          if (adopted) {
            endTurn(undefined, [...withUser, adopted]);
            return;
          }
          if (attempts >= 2) markSlowReconnect();
          await delay(
            Math.min(reconnectBaseMs * 2 ** (attempts - 1), reconnectMaxMs),
          );
        }

        if (stale() || terminalRef.current) return;

        // A lost stream that cannot reconnect still ends with the stream_lost
        // copy: keep whatever partial the user already has.
        const kept: ChatMessage[] =
          assistant.length > 0 || attachments.length > 0
            ? [...withUser, assistantTurn(assistant)]
            : withUser;
        if (lastLost) {
          console.warn(
            `stream_lost: conversation ${targetCid}, ${Date.now() - lastLost.lastFrameAt}ms since last frame, ${lastLost.framesSeen} frames seen`,
          );
        }
        endTurn("stream_lost", kept);
      };

      const ended = await consumeStream(res.body);
      if (!ended) await reconnect();
    },
    [
      cid,
      clearReconnect,
      clearWatchdog,
      commit,
      commitThinking,
      commitLiveTools,
      reconnectBaseMs,
      reconnectMaxMs,
      reconnectWindowMs,
      liveRenderMs,
      stillWorkingMs,
      watchdogTimeoutMs,
    ],
  );

  const stop = useCallback(async (): Promise<void> => {
    // No conversation, or no turn has ever been started: nothing to stop.
    // (A stop may still arrive after a turn ended on its own — N9 — so the
    // terminal/streaming flags are deliberately not part of this guard.)
    if (!cid || generationRef.current === 0) return;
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
    let stopAccepted = false;
    try {
      const res = await fetch(`/api/conversations/${cid}/stop`, {
        method: "POST",
        credentials: "include",
      });
      stopAccepted = res.ok;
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
        (code === "bad_session" ||
          code === "invalid_session" ||
          code === "not_found")
      ) {
        setError(code);
      }
      return;
    }

    // A stop the server accepted leaves the reader open: the server answers it
    // with trailing `attachment` frames and a terminal `error {"code":"stopped"}`
    // (docs §5), so we stay `streaming` until that terminal lands. This keeps
    // the partial text and surfaces any files produced before the stop.
    //
    // Safety fallback: if the terminal never arrives (a dropped stream), end the
    // turn locally as `stopped` after a short grace period so the UI can never
    // hang on the typing indicator.
    if (stopAccepted) {
      if (stopTimerRef.current) clearTimeout(stopTimerRef.current);
      stopTimerRef.current = setTimeout(() => {
        stopTimerRef.current = null;
        if (myGen !== generationRef.current || terminalRef.current) return;
        finishStoppedRef.current?.();
      }, stopFallbackMs);
      return;
    }

    // The stop request itself failed (or was refused): end the turn locally,
    // keeping the partial text visible (docs §5(c)), and abort the reader so its
    // remaining frames are inert. A stale session or conversation keeps its
    // recovery code; anything else — including `401 bad_api_key`, a server
    // misconfiguration the user cannot act on — is an ordinary best-effort stop.
    // Keep the partial answer and every finished tool card in the thread; the
    // finalizer uses this turn's own accumulators and then marks it terminal.
    finishStoppedRef.current?.();
    abortRef.current?.abort();
    abortRef.current = null;
    generationRef.current += 1;
    if (stopTimerRef.current) {
      clearTimeout(stopTimerRef.current);
      stopTimerRef.current = null;
    }
    clearWatchdog();
    clearReconnect();
    if (mountedRef.current) {
      setStreaming(false);
      setError(
        code === "bad_session" || code === "invalid_session" || code === "not_found"
          ? code
          : "stopped",
      );
    }
  }, [cid, clearWatchdog, clearReconnect, fail, stopFallbackMs]);

  return {
    messages,
    thinking,
    liveTools,
    streaming,
    reconnecting,
    stillWorkingOnServer,
    stillWorking,
    error,
    retryAfter,
    send,
    stop,
    cancel,
    fail,
    setMessages,
  };
}
