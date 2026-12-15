"use client";

// app/page.tsx — the bootstrap shell and, in the `ready` state, the full chat
// UI (Task 6 shell; Task 11 composes the ready UI per Ruling F2).
//
// docs/miniapp-api.md §8(a) "First open": the app renders exactly one screen —
// open-in-Telegram, gate, balance wall, chat, or error. Task 11 owns the real
// `ready` UI: TopBar + Sidebar + ChatThread + Composer wired to
// `useConversations` and `useChatStream`.
//
// Ruling F3: selecting a conversation loads its history
// (`GET /api/conversations/{cid}`); "+ new" creates one
// (`POST /api/conversations`) and switches to the empty thread.
// Ruling F8: the gate/balance screens are the real Task 8/9 components, backed
// by `refresh()` (which re-evaluates gate → balance → ready) — and the money is
// formatted with the shared `formatCents`, not a reinlined expression.
//
// Ruling F5: this is a client file — it must never import `lib/ordo.ts` or
// `lib/session.ts`, and must never read a server-only env var.

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { AlertCircle } from "lucide-react";
import type { SendOutcome } from "@/components/composer";
import { ChatThread } from "@/components/chat-thread";
import { Composer } from "@/components/composer";
import { createLazyWidget } from "@/components/lazy-widget";
import { TopBar } from "@/components/top-bar";
import { Skeleton } from "@/components/ui/skeleton";
import { useChatStream } from "@/hooks/use-chat-stream";
import { useConversations } from "@/hooks/use-conversations";
import { useBootstrap, type BootstrapState } from "@/hooks/use-session";
import { useTelegramViewport } from "@/hooks/use-telegram-viewport";
import {
  BLOCKED_COPY,
  bootstrapErrorCopy,
  isBlockedCode,
  refusalMessage,
} from "@/lib/refusal";
import { STILL_WORKING_COPY, turnErrorCopy } from "@/lib/turn-errors";
import { UploadError, uploadDocument } from "@/lib/upload";
import type { ConversationDetail } from "@/lib/types";

/** `loading` — the session exchange + `/api/me` + `/api/gate` are in flight. */
function BootstrapLoading() {
  return (
    <main
      data-testid="bootstrap-loading"
      aria-busy="true"
      aria-label="Loading"
      className="flex flex-1 flex-col gap-4 p-6"
    >
      <Skeleton className="h-6 w-40" />
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-24 w-3/4" />
    </main>
  );
}

// These screens are mutually exclusive with `ready`: a boot that reaches the
// chat never renders (or downloads) the gate, balance wall, account switch or
// "open in Telegram" fallback. Loading them on demand keeps their copy and
// icons out of the first-load chunk while keeping the branch itself unchanged.
const BalanceWall = dynamic(
  () =>
    import("@/components/balance-wall").then((mod) => ({
      default: mod.BalanceWall,
    })),
  { loading: () => <BootstrapLoading /> },
);
const GateScreen = dynamic(
  () =>
    import("@/components/gate-screen").then((mod) => ({
      default: mod.GateScreen,
    })),
  { loading: () => <BootstrapLoading /> },
);
const OpenInTelegram = dynamic(
  () =>
    import("@/components/open-in-telegram").then((mod) => ({
      default: mod.OpenInTelegram,
    })),
  { loading: () => <BootstrapLoading /> },
);
const SwitchAccountDialog = dynamic(
  () =>
    import("@/components/switch-account-dialog").then((mod) => ({
      default: mod.SwitchAccountDialog,
    })),
  { loading: () => <BootstrapLoading /> },
);

// The sidebar is closed on first paint; its list and icons are only needed
// once the user opens it (or the native back button reveals the list).
const sidebar = createLazyWidget(
  () => import("@/components/sidebar"),
  (mod) => mod.Sidebar,
);
const Sidebar = sidebar.Component;

/**
 * `error` — the copy comes from `bootstrapErrorCopy`, never from a local
 * sentence, because two failures look identical in the code alone: `400` is a
 * malformed body and `413` is an oversize sign-in, and only the status tells
 * them apart (`state.errorStatus`). A refusal (`forbidden` from a wrong
 * `APP_ORIGIN`) gets its own line instead of "try again". The machine-readable
 * code stays visible underneath for support.
 */
function BootstrapError({ state }: { state: BootstrapState }) {
  const { title, body } = bootstrapErrorCopy(
    state.error,
    state.errorStatus,
    state.retryAfterSeconds,
  );
  return (
    <main
      data-testid="bootstrap-error"
      className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
    >
      <h1 className="text-xl font-semibold text-foreground">{title}</h1>
      <p className="max-w-xs text-sm text-muted-foreground">{body}</p>
      <p
        data-testid="bootstrap-error-code"
        className="font-mono text-xs text-muted-foreground"
      >
        {state.error ?? "error"}
      </p>
    </main>
  );
}

type ChatShellProps = {
  state: BootstrapState;
  /** Re-runs the gate → balance → ready evaluation; never rejects. */
  refresh: () => Promise<BootstrapState>;
};

/**
 * The last open conversation, kept across a reload. Telegram-safe because it is
 * per-origin storage, not a URL fragment another bot can rewrite. Reads are
 * best-effort: a webview with storage disabled simply starts on the empty state.
 */
const SELECTED_CONVERSATION_KEY = "ordo:selected-conversation";

function readStoredConversationId(): string | null {
  try {
    return window.localStorage.getItem(SELECTED_CONVERSATION_KEY);
  } catch {
    return null;
  }
}

function storeConversationId(id: string | null): void {
  try {
    if (id === null) window.localStorage.removeItem(SELECTED_CONVERSATION_KEY);
    else window.localStorage.setItem(SELECTED_CONVERSATION_KEY, id);
  } catch {
    // Storage is unavailable (private mode / disabled webview): no persistence.
  }
}

/**
 * docs/miniapp-api.md §3 `banned`: "Show a 'you are blocked' screen. Do not retry."
 *
 * A terminal screen, not an alert over a live composer: the shell returns this
 * instead of its thread, so there is no control left that could re-send the
 * refused request. Copy comes from `lib/refusal.ts` (`BLOCKED_COPY`), the same
 * object the bootstrap screen gets for `banned`.
 */
function BlockedScreen() {
  return (
    <main
      data-testid="blocked-screen"
      className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
    >
      <h1 className="text-xl font-semibold text-foreground">
        {BLOCKED_COPY.title}
      </h1>
      <p className="max-w-xs text-sm text-muted-foreground">
        {BLOCKED_COPY.body}
      </p>
    </main>
  );
}

/**
 * The `ready` chat shell (Ruling F2/F3): top bar, conversation sidebar, the
 * message thread, and the composer, all driven by `useConversations` +
 * `useChatStream`.
 */
function ChatShell({ state, refresh }: ChatShellProps) {
  const {
    conversations,
    create,
    createDetailed,
    loading: conversationsLoading,
    error: conversationsError,
    refresh: refreshConversations,
  } = useConversations();
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // The boot restore runs once per mount; `didRestoreRef` also gates writing a
  // selection back, so the initial `null` cannot erase the stored id.
  const didRestoreRef = useRef(false);
  const [restoreNotice, setRestoreNotice] = useState<string | null>(null);
  // True while a stale-session turn is being re-exchanged and re-sent once.
  const [sessionRetrying, setSessionRetrying] = useState(false);
  const sessionRetryRef = useRef(false);
  // `rate_limited` disables its retry until the server's Retry-After elapses.
  const [retryDisabledUntil, setRetryDisabledUntil] = useState(0);
  const [clock, setClock] = useState(() => Date.now());
  // True while the thread was reopened because its old id vanished from the
  // server. Shown once, above the kept user message, and cleared on any real
  // conversation change (never by the automatic reopen itself).
  const [chatReopened, setChatReopened] = useState(false);
  // The conversation whose history failed to load. Rendering an empty thread
  // as if the chat were empty reads as lost history; this keeps a retry on
  // screen until the load succeeds or another chat is selected.
  const [historyError, setHistoryError] = useState<string | null>(null);
  // Telegram's stable viewport height (null outside Telegram / before the SDK
  // attaches). Sizing the shell from it keeps a desktop resize in sync.
  const viewportStableHeight = useTelegramViewport();

  // Fix round 1 (Task 12 review I1): a conversation-scoped reset token for the
  // composer. The composer holds the pending-upload *filename*, which exists
  // only in the selected conversation's workspace (docs/miniapp-api.md §6); it
  // must not survive a switch, or the next send references a name absent from
  // the new workspace (→ §3 `bad_upload`). `key`ing the composer on `currentId`
  // alone would be wrong: the upload/send lazy-create also changes `currentId`
  // while the just-uploaded file must stay attached. So this token is bumped
  // only on a genuine user switch (select / new chat / stale-id drop).
  const [uploadResetKey, setUploadResetKey] = useState(0);
  const resetPendingUpload = useCallback(
    () => setUploadResetKey((n) => n + 1),
    [],
  );

  const chat = useChatStream(currentId);
  const { cancel, fail, send, setMessages, retryAfter } = chat;

  // Fix round 2: identity for the *selection* (the same-family race as I1).
  // Incremented whenever the current conversation changes; an async history
  // load captures it and drops its response if a newer selection has happened.
  const selectionGenRef = useRef(0);
  // The stale id currently being recovered. A re-render before the recovery
  // finishes must not start a second recovery (and a second warning) for the
  // same id. A successful reopen that produced a fresh id clears this memory;
  // a different stale id is recoverable on its own.
  const recoveringStaleIdRef = useRef<string | null>(null);
  // The bootstrap error already routed to `refresh()`. A render passes this
  // effect again while the same error is still set (the callback identities and
  // message array change), so without this guard a `bad_session` would keep
  // re-exchanging forever. Cleared whenever the error changes or clears.
  const refreshedErrorRef = useRef<string | null>(null);

  const balanceCents = state.balance?.balance_cents ?? 0;
  const currentConversation = conversations.find((c) => c.id === currentId);
  const title = currentConversation?.title ?? "New chat";

  /**
   * Select a conversation and load its stored history (Ruling F3).
   *
   * Fix round 1 (review I1): cancel the in-flight turn **before** clearing the
   * thread, so a late frame from the conversation we are leaving can never
   * commit into the one we are loading.
   *
   * Fix round 2: claim a selection generation and drop this response if another
   * selection (or a new chat) has happened while the history was in flight.
   */
  const selectConversation = useCallback(
    async (id: string) => {
      const myGen = ++selectionGenRef.current;
      cancel();
      // A genuine switch: the reopened/restore notices belong to the old view.
      setChatReopened(false);
      setHistoryError(null);
      setRestoreNotice(null);
      // Fix round 1 (I1): the pending upload belongs to the conversation we are
      // leaving — drop it so it can never be sent against the new one.
      resetPendingUpload();
      setCurrentId(id);
      setMessages([]);
      try {
        const res = await fetch(`/api/conversations/${id}`, {
          credentials: "include",
        });
        // A newer selection superseded this one: its response must not land.
        if (myGen !== selectionGenRef.current) return;
        if (!res.ok) {
          // docs/miniapp-api.md §3: a refusal is checked on *every* user-scoped
          // request, history included. Reading the code here is what keeps a
          // refusal out of the "empty thread, try again" path — the shell takes
          // over instead of leaving a live composer over an empty thread:
          //   - `banned`       -> the blocked screen. No refresh(): /api/me
          //                       would answer 200 and put the composer back.
          //   - `bad_session`  -> one re-exchange (§3). `invalid_session` is
          //                       the same recovery: the cookie is not even a
          //                       token's shape, so it must be replaced.
          //   - `not_found`    -> the id is stale; drop it, refresh the list
          //                       (§8(b)).
          // Before N10 the last two left a silent empty thread behind a live
          // composer, reachable from session expiry alone.
          // `401 bad_api_key` is a server misconfiguration: nothing to escalate.
          try {
            const body = (await res.json()) as { code?: unknown };
            const refusal = typeof body?.code === "string" ? body.code : null;
            if (isBlockedCode(refusal)) fail("banned");
            else if (
              refusal === "bad_session" ||
              refusal === "invalid_session" ||
              refusal === "not_found"
            )
              fail(refusal);
          } catch {
            // No envelope: nothing terminal to escalate.
          }
          // A refusal is handled above; anything else is a load we can retry,
          // not an empty conversation.
          if (myGen === selectionGenRef.current) setHistoryError(id);
          return;
        }
        const detail = (await res.json()) as ConversationDetail;
        if (myGen !== selectionGenRef.current) return;
        setMessages(detail.messages ?? []);
        setHistoryError(null);
      } catch {
        // Network failure, aborted request or unparsable JSON: say so and let
        // the user retry instead of showing a blank thread as the truth.
        if (myGen === selectionGenRef.current) setHistoryError(id);
      }
    },
    [cancel, fail, resetPendingUpload, setMessages],
  );

  /**
   * Upload a picked document and resolve its stored filename (Task 12).
   *
   * docs/miniapp-api.md §6: the file is stored in the conversation's workspace
   * before the `messages` call that references it. With no conversation selected
   * one is created first, mirroring `handleSend`, so the upload always has a
   * `{cid}` target. The composer owns the picker/chip; this glue owns the cid.
   *
   * Fix round 1 (I1): the lazy-create here deliberately does **not** reset the
   * pending upload — the file was just uploaded into this conversation, so it
   * must remain attached. Only a user-driven switch resets it.
   */
  const handleUploadFile = useCallback(
    async (file: File): Promise<{ filename: string }> => {
      let cid = currentId;
      if (!cid) {
        const created = await createDetailed();
        if (!created.ok) throw new UploadError(created.code, 0);
        ++selectionGenRef.current;
        cid = created.conversation.id;
        setChatReopened(false);
        setCurrentId(cid);
        setMessages([]);
      }
      try {
        return await uploadDocument(cid, file);
      } catch (err) {
        // docs/miniapp-api.md §3 `banned`: the upload route passes Ordo's 403
        // body through verbatim, so a ban can surface here — before any send.
        // Escalate it to the shell's blocked screen: a toast over a live
        // composer still offers a control that re-sends, and the next send
        // would only discover the same ban again.
        if (err instanceof UploadError) {
          if (isBlockedCode(err.code)) {
            fail("banned");
          } else if (
            err.code === "bad_session" ||
            err.code === "invalid_session" ||
            err.code === "not_found"
          ) {
            // N10: §6 lists both among the upload route's errors. Route them to
            // the shell's recovery instead of leaving only a "try again" toast
            // that cannot succeed against a dead cookie or a dropped id.
            fail(err.code);
          }
        }
        throw err;
      }
    },
    [createDetailed, currentId, fail, setMessages],
  );

  /** Start a fresh conversation and switch to its empty thread (Ruling F3). */
  const handleNewChat = useCallback(async () => {
    // The user chose a new chat: do not restore the previous one on reload
    // unless this create succeeds and becomes the new selection.
    storeConversationId(null);
    // Invalidate any in-flight history load from the conversation we leave.
    ++selectionGenRef.current;
    // A new chat is a genuine switch — drop the pending upload and any reopened
    // notice so it is not sent against the new conversation.
    resetPendingUpload();
    setChatReopened(false);
    setHistoryError(null);
    // Cancel before awaiting the create: a turn finishing during that request
    // would otherwise commit into the old thread a moment before it is wiped.
    cancel();
    const created = await create();
    if (!created) return;
    setCurrentId(created.id);
    setMessages([]);
  }, [cancel, create, resetPendingUpload, setMessages]);

  /**
   * Send a turn. With no conversation selected (e.g. a zero-conversation
   * account) one is created first, then the turn targets its id — so no empty
   * row is left behind if the account already has conversations.
   */
  const handleSend = useCallback(
    async (
      text: string,
      upload?: string,
      options?: {
        appendUser?: boolean;
        replaceFailed?: boolean;
        /** Set only by the one automatic retry after a session re-exchange. */
        autoSessionRetry?: boolean;
      },
    ): Promise<SendOutcome> => {
      // A user-initiated send starts a fresh one-shot session recovery budget.
      // The automatic retry keeps the current budget so it cannot loop.
      if (!options?.autoSessionRetry) sessionRetryRef.current = false;

      if (currentId) {
        void chat.send(text, upload, undefined, options);
        return true;
      }
      // D1: the composer keeps the draft (and attachment) until this create is
      // accepted. A rejected create returns the reason so it can show it with a
      // retry instead of silently dropping the message.
      const created = await createDetailed();
      if (!created.ok) {
        if (created.code === "bad_session" || created.code === "invalid_session") {
          // Renew the cookie in the background; the retained draft can then be
          // retried. This is not the turn's one automatic retry.
          void refresh();
        }
        if (isBlockedCode(created.code)) fail("banned");
        return { ok: false, code: created.code };
      }
      // Switching to a freshly created conversation invalidates any pending
      // history load for the previously selected one (Fix round 2).
      ++selectionGenRef.current;
      setChatReopened(false);
      setCurrentId(created.conversation.id);
      setMessages([]);
      void chat.send(text, upload, created.conversation.id, options);
      return true;
    },
    [chat, createDetailed, currentId, fail, refresh, setMessages],
  );

  /**
   * Retry a failed turn through the composer's own send path. The user message
   * is already in the thread and on Ordo, so it is re-sent without appending a
   * second bubble; the partial answer stays where it was (a failed turn never
   * deletes real output). A turn already streaming makes `send` a no-op.
   */
  const handleRetryTurn = useCallback(() => {
    const lastUser = [...chat.messages]
      .reverse()
      .find((message) => message.role === "user");
    if (!lastUser) return;
    // Re-send the same turn: same text, same attachment filename, and replace
    // the failed partial instead of appending a second copy of it.
    const upload = lastUser.attachments?.[0]?.filename;
    void handleSend(lastUser.content, upload, {
      appendUser: false,
      replaceFailed: true,
    });
  }, [chat.messages, handleSend]);

  /**
   * Recover from a stale conversation id (M2 + stale-chat-notice). The old id
   * is gone (`not_found`), so the thread cannot survive on it. When the failed
   * request was a *send*, its user turn is still at the tail of `messages`; it
   * is kept, a notice is shown above it, and it is re-sent into a brand-new
   * conversation through the same send path. A history/stop `not_found` has no
   * such turn, so it only drops the id and refreshes the list.
   *
   * It always refreshes the sidebar: the conversation that died must disappear
   * from it (§8(b)). The caller logs the stale id once.
   */
  const reopenStaleConversation = useCallback(
    async (keptText: string | null) => {
      ++selectionGenRef.current;
      // Fix round 1 (I1): the id is gone, so its pending upload is too.
      resetPendingUpload();
      cancel();
      setCurrentId(null);
      setMessages([]);

      if (keptText === null) {
        // A stale id with no kept user turn (history load or stop): just drop
        // it, as before. There is nothing to reopen or re-send.
        await refreshConversations();
        return;
      }

      const created = await create();
      if (!created) {
        await refreshConversations();
        return;
      }

      // The notice is separate from the message array so it stays above the
      // kept user turn (the new conversation has nothing before it).
      setCurrentId(created.id);
      setMessages([]);
      setChatReopened(true);
      // A fresh id means the old stale id is no longer being recovered. A later
      // `not_found` on this new id is a new occurrence (while the notice row
      // stays single).
      recoveringStaleIdRef.current = null;
      // Re-send the kept text through the existing send path, targeting the new
      // id — never the dead one, and without a second user bubble.
      void send(keptText, undefined, created.id);
      await refreshConversations();
    },
    [
      cancel,
      create,
      refreshConversations,
      resetPendingUpload,
      send,
      setMessages,
    ],
  );

  /**
   * Telegram's native back button: close the open conversation and reveal the
   * conversation list (the sidebar). Clearing `currentId` also hides the
   * button again, so the list is not a "back" destination.
   */
  const returnToList = useCallback(() => {
    // Leaving the thread is an explicit "show me the list", not a crash: do not
    // reopen it on the next reload.
    storeConversationId(null);
    ++selectionGenRef.current;
    resetPendingUpload();
    setChatReopened(false);
    setHistoryError(null);
    cancel();
    setCurrentId(null);
    setMessages([]);
    setSidebarOpen(true);
  }, [cancel, resetPendingUpload, setMessages]);

  // Show the native back button only while a conversation is open. Every method
  // is optional: a plain browser tab has no `BackButton`, and older clients may
  // expose only `show`/`hide`.
  useEffect(() => {
    const backButton = window.Telegram?.WebApp?.BackButton;
    if (!backButton) return;
    if (currentId) backButton.show?.();
    else backButton.hide?.();
  }, [currentId]);

  // Wire the tap to `returnToList` once, unsubscribing on unmount. Registered
  // separately from visibility so show/hide churn never re-registers it.
  useEffect(() => {
    const backButton = window.Telegram?.WebApp?.BackButton;
    if (!backButton?.onClick) return;
    backButton.onClick(returnToList);
    return () => backButton.offClick?.(returnToList);
  }, [returnToList]);

  // A live pre-chat failure from a send routes to the matching screen. The
  // bootstrap re-evaluation resolves the exact next state (`no_balance` ->
  // balance wall, `not_subscribed` -> gate). `banned` is not here on purpose:
  // refresh() starts at /api/me, so it would answer `ready` again for a banned
  // user and put the composer back. The shell renders the blocked screen
  // instead (below).
  //
  // `bad_session`/`invalid_session` get one *silent* recovery per user send:
  // re-exchange, then re-send that same turn. If the retried turn is refused
  // again, `sessionRetryRef` is already set, so the error stays on screen with a
  // retry instead of looping or disappearing.
  // `refresh` only writes state after its awaits, so this effect is not a
  // synchronous-setState effect.
  useEffect(() => {
    const error = chat.error;
    if (error === "not_found") {
      // docs/miniapp-api.md §8(b): a `not_found` on a send means the id is
      // stale. Keep the user's turn, show the reopened notice, and re-send it
      // into a fresh conversation — never silently and never against the dead
      // id. Deferred a microtask so no state is written synchronously here.
      const staleId = currentId ?? "(none)";
      if (recoveringStaleIdRef.current === staleId) return;
      recoveringStaleIdRef.current = staleId;
      const last = chat.messages.at(-1);
      const keptText = last?.role === "user" ? last.content : null;
      // Never hide the real reason from the log; warn once per stale id.
      console.warn(
        `Conversation ${staleId} is no longer on the server; reopening as a new chat.`,
      );
      void Promise.resolve().then(() =>
        reopenStaleConversation(keptText),
      );
      return;
    }
    if (error === "bad_session" || error === "invalid_session") {
      const last = chat.messages.at(-1);
      if (last?.role !== "user") {
        // A history or stop refusal: there is no unanswered turn to re-send.
        // Run the same one re-exchange the shell always did (the render below
        // keeps these codes hidden when no user turn is waiting).
        if (refreshedErrorRef.current === error) return;
        refreshedErrorRef.current = error;
        void refresh();
        return;
      }
      // Already retried silently for this send: leave the error visible.
      if (sessionRetryRef.current) return;
      sessionRetryRef.current = true;
      setSessionRetrying(true);
      void (async () => {
        const next = await refresh();
        if (next.status === "ready") {
          const lastUser = [...chat.messages]
            .reverse()
            .find((message) => message.role === "user");
          if (lastUser) {
            await handleSend(lastUser.content, lastUser.attachments?.[0]?.filename, {
              appendUser: false,
              replaceFailed: true,
              autoSessionRetry: true,
            });
          }
        }
        setSessionRetrying(false);
      })();
      return;
    }
    if (error === "no_balance" || error === "not_subscribed") {
      if (refreshedErrorRef.current === error) return;
      refreshedErrorRef.current = error;
      void refresh();
      return;
    }
    refreshedErrorRef.current = null;
  }, [
    chat.error,
    chat.messages,
    currentId,
    handleSend,
    reopenStaleConversation,
    refresh,
  ]);

  // D8: a `rate_limited` retry is unavailable until the server's Retry-After
  // elapses. The clock only ticks while a cooldown is armed.
  useEffect(() => {
    // Deferred a microtask: the React compiler lint forbids a synchronous
    // setState in an effect body (policy for the rest of this file too).
    void Promise.resolve().then(() => {
      if (chat.error !== "rate_limited" || !retryAfter) {
        setRetryDisabledUntil(0);
        return;
      }
      const now = Date.now();
      setClock(now);
      setRetryDisabledUntil(now + retryAfter * 1000);
    });
  }, [chat.error, retryAfter]);

  useEffect(() => {
    if (retryDisabledUntil === 0) return;
    const timer = setInterval(() => setClock(Date.now()), 250);
    return () => clearInterval(timer);
  }, [retryDisabledUntil]);

  // D11: restore the last open conversation once the list has loaded. The id
  // lives in localStorage (per origin), not the URL, so a crafted Telegram
  // fragment cannot pick it. A missing row is reported once and forgotten.
  useEffect(() => {
    if (didRestoreRef.current || conversationsLoading) return;
    didRestoreRef.current = true;
    const stored = readStoredConversationId();
    if (stored === null) return;
    if (!conversations.some((conversation) => conversation.id === stored)) {
      storeConversationId(null);
      void Promise.resolve().then(() =>
        setRestoreNotice(
          "Couldn't restore your last chat. It may have been deleted.",
        ),
      );
      return;
    }
    // Deferred so the restore does not write state synchronously in the effect.
    void Promise.resolve().then(() => selectConversation(stored));
  }, [conversations, conversationsLoading, selectConversation]);

  // Persist only after boot has decided; `null` at mount must not erase the
  // stored id before the restore effect has read it.
  useEffect(() => {
    if (!didRestoreRef.current) return;
    if (currentId !== null) storeConversationId(currentId);
  }, [currentId]);

  // The same rule, for the list and the create: `useConversations` leaves the
  // §3 code on `error` for both, and a ban is terminal there too. Without this
  // the sidebar simply sits empty with no toast and no screen — a decision the
  // user was never told about. No `refresh()`: /api/me does not know about the
  // ban and answers 200, which would put the composer back.
  useEffect(() => {
    if (isBlockedCode(conversationsError)) fail("banned");
  }, [conversationsError, fail]);

  if (chat.error === "banned") return <BlockedScreen />;

  // `content_blocked`, `stopped` and the Mini-App refusals keep their one-line
  // copy; every other turn failure is explained by the shared table.
  const simpleErrorCopy =
    chat.error === "content_blocked"
      ? "That reply was blocked."
      : chat.error === "stopped"
        ? "Stopped."
        : chat.error
          ? refusalMessage(chat.error)
          : null;
  const turnCopy = turnErrorCopy(chat.error, retryAfter);
  const retryWait =
    retryDisabledUntil > 0
      ? Math.max(0, Math.ceil((retryDisabledUntil - clock) / 1000))
      : 0;
  const isSessionError =
    chat.error === "bad_session" || chat.error === "invalid_session";
  // D3: a session refusal is shown only when it left an unanswered user turn.
  // The same code from a history load or a stop is repaired by `refresh()` and
  // stays hidden, exactly as before.
  const showSessionError =
    isSessionError && chat.messages.at(-1)?.role === "user";

  return (
    <main
      data-testid="chat-shell"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      style={
        viewportStableHeight !== null && viewportStableHeight > 0
          ? // `flex-none` (not just `height`) because `flex-1` sets a 0% basis
            // that would otherwise ignore the explicit height inside the body's
            // flex column.
            { height: viewportStableHeight, flex: "0 0 auto" }
          : undefined
      }
    >
      <TopBar
        title={title}
        balanceCents={balanceCents}
        onOpenSidebar={() => setSidebarOpen(true)}
        onNewChat={() => void handleNewChat()}
      />

      <div className="flex min-h-0 flex-1 flex-col">
        <ChatThread
          messages={chat.messages}
          conversationId={currentId}
          thinking={chat.thinking}
          liveTools={chat.liveTools}
          streaming={chat.streaming}
          reconnecting={chat.reconnecting}
          stillWorkingOnServer={chat.stillWorkingOnServer}
          reopened={chatReopened}
        />
      </div>

      {chat.streaming && chat.stillWorking && !chat.reconnecting ? (
        <p
          role="status"
          data-testid="still-working"
          className="mx-3 mb-2 flex items-center gap-2 rounded-lg border border-border bg-muted/60 px-3 py-2 text-xs text-muted-foreground"
        >
          {STILL_WORKING_COPY}
        </p>
      ) : null}

      {restoreNotice ? (
        <p
          role="status"
          data-testid="restore-notice"
          className="mx-3 mb-2 text-xs text-muted-foreground"
        >
          {restoreNotice}
        </p>
      ) : null}

      {historyError ? (
        <div
          role="alert"
          data-testid="history-error"
          className="mx-3 mb-2 flex items-center gap-2 rounded-lg border border-border bg-muted/60 px-3 py-2 text-xs text-foreground"
        >
          <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
          <p className="min-w-0 flex-1">
            Couldn&apos;t load this chat. Your messages are still on the server.
          </p>
          <button
            type="button"
            data-testid="history-retry"
            onClick={() => void selectConversation(historyError)}
            className="shrink-0 rounded-md border border-border bg-background/60 px-2.5 py-1 font-medium transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Retry
          </button>
        </div>
      ) : null}

      {chat.error &&
      chat.error !== "no_balance" &&
      chat.error !== "not_subscribed" &&
      chat.error !== "not_found" &&
      // A session code is only a turn error when a user turn is unanswered.
      (!isSessionError || showSessionError) &&
      // While the one silent session retry is in flight report nothing; after
      // it, the unanswered turn stays visible with this retry.
      !(sessionRetrying && isSessionError) ? (
        <div
          // Stopping is a user action, not a failure: `alert` interrupts
          // whatever the reader is on, so only unexpected failures are alerts.
          role={
            chat.error === "stopped" || chat.error === "content_blocked"
              ? "status"
              : "alert"
          }
          data-testid="turn-error"
          className="mx-3 mb-2 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
          {simpleErrorCopy ? (
            <p className="min-w-0 flex-1">{simpleErrorCopy}</p>
          ) : (
            <>
              <div className="min-w-0 flex-1">
                <p className="font-medium">{turnCopy.title}</p>
                <p>{turnCopy.body}</p>
              </div>
              {turnCopy.retryable ? (
                <button
                  type="button"
                  data-testid="turn-retry"
                  onClick={handleRetryTurn}
                  disabled={retryWait > 0}
                  className="shrink-0 rounded-md border border-destructive/40 bg-background/60 px-2.5 py-1 font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/40"
                >
                  {retryWait > 0 ? `Try again (${retryWait}s)` : "Try again"}
                </button>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      <Composer
        key={uploadResetKey}
        onSend={handleSend}
        onStop={() => void chat.stop()}
        onUploadFile={handleUploadFile}
        streaming={chat.streaming}
        // Enter is swallowed while a dropped stream re-attaches; disabling the
        // field says so instead of silently dropping the draft.
        disabled={chat.reconnecting}
      />

      {sidebarOpen ? (
        <Sidebar
          conversations={conversations}
          currentId={currentId}
          onSelect={(id) => void selectConversation(id)}
          onNew={() => void handleNewChat()}
          open
          onClose={() => setSidebarOpen(false)}
        />
      ) : null}
    </main>
  );
}

export default function Home() {
  const { refresh, confirmSwitch, cancelSwitch, ...state } = useBootstrap();

  /**
   * Gate screen `onRecheck`: re-check membership and resolve whether the server
   * flipped to subscribed. **Never rejects** (Task 8 Review Minor 1: a rejected
   * promise would leave the screen's button disabled forever).
   */
  const handleRecheck = useCallback(async (): Promise<boolean> => {
    try {
      const next = await refresh();
      return next.gate?.subscribed ?? false;
    } catch {
      return false;
    }
  }, [refresh]);

  /**
   * Balance wall `onRetry`: re-check the balance; a recovered balance lets the
   * bootstrap transition back to the chat shell. Never rejects.
   */
  const handleRetry = useCallback(async (): Promise<void> => {
    try {
      await refresh();
    } catch {
      // The wall's own finally-guard keeps the button usable.
    }
  }, [refresh]);

  switch (state.status) {
    case "loading":
      return <BootstrapLoading />;
    case "no-telegram":
      return <OpenInTelegram />;
    case "switch-required":
      return (
        <SwitchAccountDialog
          onConfirm={confirmSwitch}
          onCancel={cancelSwitch}
        />
      );
    case "gate":
      return state.gate ? (
        <GateScreen gate={state.gate} onRecheck={handleRecheck} />
      ) : (
        <BootstrapLoading />
      );
    case "no-balance":
      return (
        <BalanceWall
          balanceCents={state.balance?.balance_cents ?? 0}
          onRetry={handleRetry}
        />
      );
    case "ready":
      return <ChatShell state={state} refresh={refresh} />;
    case "error":
      return <BootstrapError state={state} />;
  }
}
