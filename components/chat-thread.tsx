"use client";

// components/chat-thread.tsx — the message list, built on the vendored AI
// Elements presentational components.
//
// Presentational (Ruling F2): it renders the `messages` it is handed and shows
// the typing indicator while `streaming`. It never fetches and owns no state
// beyond what the Conversation scroll container needs.
//
// Assistant replies are rendered through `MessageResponse` (Streamdown), so
// Markdown — headings, lists, fenced code, tables — streams in cleanly and
// incomplete fenced code stays readable mid-stream. Ordo also echoes tool
// results inside the assistant Markdown as `## Tool: <name>` sections; the
// reply is walked in order and each run of consecutive tool sections becomes
// one collapsed `SessionTimeline` in place, so the model's narration stays next
// to the step it introduced (rather than every step hoisting to the top)
// instead of leaking raw headings. User turns stay plain text so their input is
// never reinterpreted as Markdown.

import { Sparkles } from "lucide-react";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import {
  Message,
  MessageContent,
  MessageResponse,
  preloadMarkdownRenderer,
} from "@/components/ai-elements/message";
import { createLazyWidget } from "@/components/lazy-widget";
import { MessageActions } from "@/components/message-actions";
import { MessageAttachments } from "@/components/message-attachments";
import { TypingIndicator } from "@/components/typing-indicator";
import { producedFilesFromTools } from "@/lib/attachments";
import {
  activeFileTool,
  fileToolAction,
  isFileToolCall,
  liveToolAction,
  type LiveTool,
} from "@/lib/live-tools";
import { languageFromFilename } from "@/lib/tool-display";
import { toTimelineBlocks } from "@/lib/tool-timeline";
import { STILL_WORKING_COPY } from "@/lib/turn-errors";
import type { ChatMessage, ToolResult } from "@/lib/types";
import { detectTextDirection } from "@/lib/utils";

// A replied turn is not on the first paint (the thread starts empty), so the
// cards that only make sense once there is content are split into their own
// chunks: the file/live tool cards, the collapsed step timeline, the reasoning
// panel, and the attachment rows. The thread shell itself (scroll container,
// message layout, typing indicator) stays synchronous.
const attachmentList = createLazyWidget(
  () => import("@/components/attachment-list"),
  (mod) => mod.AttachmentList,
);
const liveToolCard = createLazyWidget(
  () => import("@/components/live-tool-card"),
  (mod) => mod.LiveToolCard,
);
const sessionTimeline = createLazyWidget(
  () => import("@/components/session-timeline"),
  (mod) => mod.SessionTimeline,
);
const thinkingPanel = createLazyWidget(
  () => import("@/components/thinking-panel"),
  (mod) => mod.ThinkingPanel,
);
const toolFileCard = createLazyWidget(
  () => import("@/components/tool-file-card"),
  (mod) => mod.ToolFileCard,
);

const AttachmentList = attachmentList.Component;
const LiveToolCard = liveToolCard.Component;
const SessionTimeline = sessionTimeline.Component;
const ThinkingPanel = thinkingPanel.Component;
const ToolFileCard = toolFileCard.Component;

/** Warm the message-only chunks (tests use this to avoid racing the first load). */
export function preloadThreadChunks(): Promise<unknown> {
  return Promise.all([
    attachmentList.preload(),
    liveToolCard.preload(),
    sessionTimeline.preload(),
    thinkingPanel.preload(),
    toolFileCard.preload(),
  ]);
}

const LONG_PRESS_MS = 450;

type ChatThreadProps = {
  messages: ChatMessage[];
  /**
   * The live turn's hidden reasoning text (docs §5 "Reasoning / thinking"), or
   * "" when there is none. Rendered in a separate `ThinkingPanel` — never in the
   * answer. Optional so existing callers keep working.
   */
  thinking?: string;
  /**
   * The live turn's in-flight tool calls (docs §5 "Live tool calls"), so a
   * "creating <file>…" card shows while the arguments still stream. Transient
   * UI only — never part of the settled message. Optional so existing callers
   * keep working.
   */
  liveTools?: readonly LiveTool[];
  /** The conversation these messages belong to, used to link file attachments. */
  conversationId?: string | null;
  /** True while a stream is open (shows the typing indicator). */
  streaming: boolean;
  /**
   * True while a dropped stream is being re-attached. Renders one quiet line
   * above the thread; the partial answer and live cards stay untouched.
   */
  reconnecting?: boolean;
  /**
   * True once re-attaching has failed twice: the quiet line becomes the honest
   * "Still working on the server" copy.
   */
  stillWorkingOnServer?: boolean;
  /**
   * True when the current thread was reopened because its old conversation id
   * no longer exists on the server. Rendered once, above the kept user turn.
   */
  reopened?: boolean;
  className?: string;
};

/**
 * A user bubble wrapped so it can reveal its action toolbar: on desktop the
 * hover/focus reveal is pure CSS in `MessageActions`, while touch uses a
 * long-press. The toolbar is absolutely positioned and never shifts layout.
 */
function UserMessage({ content }: { content: string }) {
  const [revealed, setRevealed] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimer, [clearTimer]);

  return (
    <div
      className="group relative ml-auto w-fit max-w-full"
      onPointerDown={(event) => {
        if (event.pointerType !== "touch") return;
        clearTimer();
        timerRef.current = setTimeout(() => setRevealed(true), LONG_PRESS_MS);
      }}
      onPointerUp={clearTimer}
      onPointerLeave={() => {
        clearTimer();
        setRevealed(false);
      }}
      onPointerCancel={clearTimer}
    >
      {content.length > 0 ? (
        <MessageContent className="w-fit">
          <span
            dir="auto"
            className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] [word-break:break-word] [unicode-bidi:plaintext]"
          >
            {content}
          </span>
        </MessageContent>
      ) : null}
      <MessageActions text={content} revealed={revealed} className="right-0" />
    </div>
  );
}

/**
 * Renders one assistant turn in the order the model wrote it. `toTimelineBlocks`
 * splits the reply into prose, standalone file cards, and runs of generic tool
 * sections; each prose block goes through `MessageResponse` with `dir="auto"`
 * (the mixed Arabic/English bidi fix), each file card renders its own
 * `ToolFileCard`, and each generic tool run becomes a collapsed
 * `SessionTimeline` pinned LTR so its technical content never mirrors. Only the
 * turn's final block is marked streaming, so a settled reply never keeps
 * shimmering.
 *
 * The turn's in-flight tool cards (`liveTools`, docs §5 "Live tool calls") are
 * keyed into the SAME flat child list as the settled blocks. File cards use the
 * key `file:{ordinal}`; the single active live card takes its own file-card
 * ordinal (settled file blocks so far + its position among the live file tools)
 * and its settled successor reuses that same key, so React reconciles one DOM
 * node across the handover (no remount, no entrance re-fire, no position hop) —
 * and the key does not depend on which concurrent file lands first, so an
 * earlier file settling first cannot bump the live card. Every other live tool
 * (generic tools, and the earlier concurrent file tools) folds into one
 * `LiveToolCard` tail keyed `live:rest`.
 */
/**
 * The most of one reply that is laid out as Markdown at once. Past this the
 * whole-reply parse/render is the thing that freezes the tab (a 4 MB answer
 * OOMs the renderer), so the tail is held back behind an explicit control and
 * the user can still ask for it.
 */
const REPLY_RENDER_LIMIT = 256_000;

function AssistantReply({
  content,
  tools,
  liveTools,
  streaming,
  conversationId,
}: {
  content: string;
  tools?: ToolResult[];
  liveTools?: readonly LiveTool[];
  streaming: boolean;
  conversationId?: string | null;
}) {
  const [showFull, setShowFull] = useState(false);
  const overLimit = content.length > REPLY_RENDER_LIMIT && !showFull;
  const visibleContent = overLimit
    ? content.slice(0, REPLY_RENDER_LIMIT)
    : content;
  const blocks = useMemo(
    () => toTimelineBlocks(visibleContent, tools, { streaming }),
    [visibleContent, tools, streaming],
  );

  // A live file tool whose settled section already rendered must never appear
  // again: match it by the same identity the settled card carries (name +
  // filename), consuming one settled occurrence per live card. This drops a
  // stale card left behind if the stream failed to redeem it (so one file can
  // never show as both done and running) while still allowing the same tool to
  // run the same file again later in the turn.
  const settledFileCounts = new Map<string, number>();
  blocks.forEach((block) => {
    if (block.type === "toolFileCard") {
      const identity = `${block.name}\u0000${block.display.filename}`;
      settledFileCounts.set(identity, (settledFileCounts.get(identity) ?? 0) + 1);
    }
  });
  const unredeemedSettled = new Map(settledFileCounts);
  const visibleLiveTools = (liveTools ?? []).filter((tool) => {
    if (!isFileToolCall(tool)) return true;
    const identity = `${tool.name}\u0000${tool.filename ?? ""}`;
    const remaining = unredeemedSettled.get(identity) ?? 0;
    if (remaining > 0) {
      unredeemedSettled.set(identity, remaining - 1);
      return false;
    }
    return true;
  });

  // The one file tool still being written (at most one rendered active, see
  // `LiveToolCard`).
  const active = activeFileTool(visibleLiveTools);

  let lastToolsIndex = -1;
  blocks.forEach((block, index) => {
    if (block.type === "tools") lastToolsIndex = index;
  });

  // Stable content-derived keys: a held-back tool section is released when its
  // terminator lands, which shifts every later block index. Keying by index
  // remounted (and re-highlighted) the neighbours; keying by the block's own
  // identity does not.
  const firstLineKey = (text: string, index: number) => {
    const line = text.trimStart().split("\n", 1)[0] ?? "";
    let hash = 5381;
    for (let i = 0; i < line.length; i += 1) {
      hash = ((hash * 33) ^ line.charCodeAt(i)) >>> 0;
    }
    // The index is the tiebreaker: two blocks that begin with the same line
    // ("Sure,", an empty line) must not collide on one key and remount.
    return `p:${hash.toString(36)}:${index}`;
  };
  let toolRun = 0;

  // A flat, stably-keyed child list instead of nested wrappers. File cards are
  // keyed by their **ordinal among file cards** (`file:0`, `file:1`, …), not by
  // block index. The live card's key is its own file-card ordinal (settled file
  // blocks so far + its position — it is the LAST file tool — among the live
  // file tools): this does not depend on WHICH file is active, so when an
  // earlier concurrent file's section lands first, its settled card takes the
  // next ordinal and the still-active card keeps its own key, with no remount.
  // When the active card's own section lands it collides on its ordinal and
  // React reconciles the SAME DOM node (no remount, no entrance re-fire, no
  // position hop). Every other live tool folds into one tail `LiveToolCard`
  // (`live:rest`).
  // Each item carries whether it is the one in-progress file card, so the
  // final order is decided by state (a stable partition) rather than by push
  // order. A future block insertion can therefore never put a running card
  // above a finished one again.
  type Item = { key: string; node: ReactNode; running: boolean };
  const items: Item[] = [];
  let fileOrdinal = 0;

  blocks.forEach((block, index) => {
    if (block.type === "prose") {
      items.push({
        key: firstLineKey(block.text, index),
        node: (
          <div
            data-testid="message-prose"
            className="w-full min-w-0 break-words [overflow-wrap:anywhere] [word-break:break-word]"
          >
            <MessageResponse dir="auto">{block.text}</MessageResponse>
          </div>
        ),
        running: false,
      });
      return;
    }
    if (block.type === "toolFileCard") {
      const { display } = block;
      const key = `file:${fileOrdinal++}`;
      // The settled card is never "writing": its file is done, so the name is a
      // clear white (no shimmer) and the body folds shut — `ToolFileCard` closes
      // on settle by default (even a single file), so the thread stays compact.
      // The header remains a toggle to reopen the code.
      items.push({
        key,
        node: (
          <ToolFileCard
            display={display}
            code={display.action === "edit" ? "" : display.content}
            language={display.language}
            conversationId={conversationId}
          />
        ),
        running: false,
      });
      return;
    }
    if (block.type === "toolFileError") {
      const key = `file:${fileOrdinal++}`;
      items.push({
        key,
        node: (
          <ToolFileCard
            filename={block.filename}
            code=""
            language="text"
            action={fileToolAction(block.name)}
            conversationId={conversationId}
            error={{ code: block.code, details: block.details }}
          />
        ),
        running: false,
      });
      return;
    }
    const key = `tools:${toolRun++}`;
    items.push({
      key,
      node: (
        <SessionTimeline
          steps={block.steps}
          stats={block.stats}
          streaming={streaming && index === lastToolsIndex}
        />
      ),
      running: false,
    });
  });

  // The active live file card's ordinal among **file cards** (settled blocks so
  // far + the live file tools that precede it). Because the active card is the
  // LAST file tool, it settles last, so this ordinal is stable while earlier
  // concurrent file tools settle beneath it — and equals its final settled
  // ordinal, so its key collides with its settled successor and React keeps the
  // DOM node (no remount, no entrance re-fire, no position hop).
  const liveFileCount = visibleLiveTools.filter(isFileToolCall).length;
  const activeFileOrdinal = active ? fileOrdinal + liveFileCount - 1 : -1;

  // The active live file card, keyed by its own file-card ordinal. It is
  // rendered at the END of the flat list: while streaming, the trailing
  // `## Tool:` section is held back by `toTimelineBlocks` (so nothing is
  // duplicated), and this is exactly the slot the settled card will take. Using
  // the count above (rather than the last tool block's position) means the card
  // never lands above trailing narration and then hops.
  if (active) {
    items.push({
      key: `file:${activeFileOrdinal}`,
      node: (
        <ToolFileCard
          filename={active.filename}
          code={active.code}
          oldString={active.oldString}
          newString={active.newString}
          language={languageFromFilename(active.filename)}
          action={liveToolAction(active)}
          conversationId={conversationId}
          active
          entered={false}
        />
      ),
      running: true,
    });
  }

  // The remaining live activity: every generic tool, plus any file tool that is
  // not the active one. `LiveToolCard` renders earlier file tools as resting
  // (done-looking) cards above the active one. The stable partition below keeps
  // them there even if a settled block is later pushed in between.
  if (visibleLiveTools.length > 0) {
    items.push({
      key: "live:rest",
      node: <LiveToolCard tools={visibleLiveTools} activeTool={active ?? null} />,
      running: false,
    });
  }

  // State, not arrival, decides the order: every non-running child keeps its
  // chronological position, and the one running card is appended last. The
  // stable sort (with the original index as the tie-break) makes this
  // independent of how the items were pushed.
  const orderedItems = items
    .map((item, index) => ({ item, index }))
    .sort(
      (a, b) =>
        Number(a.item.running) - Number(b.item.running) || a.index - b.index,
    )
    .map(({ item }) => item);

  return (
    <div className="flex w-full min-w-0 flex-col gap-3">
      {orderedItems.map((item) => (
        <Fragment key={item.key}>{item.node}</Fragment>
      ))}
      {overLimit ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>
            This answer is long, so only the first{" "}
            {Math.round(REPLY_RENDER_LIMIT / 1000)}k characters are shown.
          </span>
          <button
            type="button"
            data-testid="show-full-answer"
            onClick={() => setShowFull(true)}
            className="rounded-md border border-border px-2 py-0.5 font-medium text-foreground underline-offset-2 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Show full answer
          </button>
        </div>
      ) : null}
    </div>
  );
}

const EMPTY_LIVE_TOOLS: readonly LiveTool[] = [];

type MessageRowProps = {
  message: ChatMessage;
  conversationId?: string | null;
  /** True for the newest message: the only row that can be live. */
  isLast: boolean;
  streaming: boolean;
  thinking: string;
  liveTools: readonly LiveTool[];
};

/**
 * One message row. Memoised because the streaming hook replaces the thread
 * array on every token: only the last row's `message` object changes, so every
 * settled row's props stay shallow-equal and its Markdown is never re-parsed.
 * The transient props (`thinking`, `liveTools`) are only handed to the last row;
 * the others get module-level constants so their props stay stable too.
 */
const MessageRow = memo(function MessageRow({
  message,
  conversationId,
  isLast,
  streaming,
  thinking,
  liveTools,
}: MessageRowProps) {
  const isUser = message.role === "user";
  // A live tool card is itself the activity signal, so it replaces the typing
  // indicator on an otherwise-empty live bubble.
  const isLiveEmpty =
    streaming &&
    !isUser &&
    message.content === "" &&
    isLast &&
    liveTools.length === 0;
  // Only the last assistant message can be live: earlier ones are settled, so
  // their timeline must not keep shimmering.
  const isMessageStreaming = streaming && !isUser && isLast;

  // Anchor an assistant turn to the start of its own written direction
  // (English → left, Arabic → right). Without this an RTL reply is pinned to the
  // left while its text right-aligns inside, stranding a long answer at the
  // right with an empty band on the left.
  const dir = isUser ? undefined : detectTextDirection(message.content);

  // Produced files arrive from an `attachment` frame with `size`/`zipped`/`count`
  // metadata and render as the download list; older stored messages (and the
  // upload chips) only carry a filename, which stays as the inline chip row.
  const isProducedFile =
    message.attachments?.some(
      (attachment) =>
        typeof attachment.zipped === "boolean" ||
        typeof attachment.count === "number",
    ) ?? false;
  // Derived once per tool identity, not per token: the list re-encodes every
  // created file to get its size, and this row re-renders on every delta.
  const producedFiles = useMemo(
    () => (isProducedFile ? producedFilesFromTools(message.tools) : []),
    [isProducedFile, message.tools],
  );

  return (
    <Message
      from={isUser ? "user" : "assistant"}
      dir={dir}
      data-testid={isUser ? "message-user" : "message-assistant"}
    >
      {isUser ? (
        <UserMessage content={message.content} />
      ) : (
        <MessageContent className="w-full">
          {/* The live turn's reasoning, above the answer. Only the last
              assistant bubble can be live; the hook clears `thinking`
              when the turn ends, so this never persists into history. */}
          {isLast && thinking ? (
            <ThinkingPanel
              text={thinking}
              streaming={isMessageStreaming}
              className="mb-2"
            />
          ) : null}
          {/* Live tool cards are rendered at the tail of the reply by
              `AssistantReply` (in the slot their settled section will take). */}
          {isLiveEmpty ? (
            <TypingIndicator />
          ) : (
            <AssistantReply
              content={message.content}
              tools={message.tools}
              liveTools={isLast ? liveTools : undefined}
              streaming={isMessageStreaming}
              conversationId={conversationId}
            />
          )}
        </MessageContent>
      )}
      {isProducedFile && conversationId && message.attachments ? (
        <AttachmentList
          cid={conversationId}
          attachments={message.attachments}
          files={producedFiles}
          className={isUser ? "mt-1 ml-auto" : "mt-1"}
        />
      ) : (
        <MessageAttachments
          attachments={message.attachments}
          conversationId={conversationId}
          className={isUser ? "ml-auto justify-end" : undefined}
        />
      )}
    </Message>
  );
});

/**
 * The scrollable message list. The Conversation container keeps the view pinned
 * to the newest message while a turn streams.
 */
export function ChatThread({
  messages,
  thinking = "",
  liveTools = EMPTY_LIVE_TOOLS,
  conversationId = null,
  streaming,
  reconnecting = false,
  stillWorkingOnServer = false,
  reopened = false,
  className,
}: ChatThreadProps) {
  // Warm the Markdown chunk as soon as the chat shell is on screen, so the
  // first reply does not trade its plain-text fallback for formatted Markdown
  // mid-answer. This is still below the first-load boundary: the chunk is not
  // requested until the shell has hydrated, and an idle empty chat never needs
  // it to be interactive.
  useEffect(() => {
    void preloadMarkdownRenderer().catch(() => {
      // The fallback still renders the reply as plain text.
    });
  }, []);

  return (
    <Conversation
      data-testid="chat-thread"
      className={className}
      // `role="log"` is an implicit polite live region; left alone, every delta
      // rewrites the live bubble and re-announces the answer from the top. Turn
      // announcements off while a turn is in flight and let the one dedicated
      // status node below announce the finished reply once.
      aria-live={streaming || reconnecting ? "off" : "polite"}
      aria-busy={streaming}
      aria-relevant="additions"
    >
      <ConversationContent className="gap-5 py-6">
        {messages.length === 0 && !streaming ? (
          <ConversationEmptyState
            className="min-h-full items-center justify-center"
            icon={
              <div className="flex size-14 items-center justify-center rounded-2xl bg-amber-500/10 text-amber-500 ring-1 ring-amber-500/25">
                <Sparkles className="size-6" aria-hidden="true" />
              </div>
            }
            title="How can I help?"
            description="Ask Ordo anything — writing, code, research, or a quick question."
          />
        ) : null}

        {reopened ? (
          <p
            role="status"
            data-testid="chat-reopened"
            className="text-xs text-muted-foreground"
          >
            This chat no longer exists on the server, so it was reopened as a
            new one. Your message below was kept.
          </p>
        ) : null}

        {/* One announcement for the settled reply, outside the busy thread. */}
        {!streaming && !reconnecting ? (
          <p className="sr-only" role="status" data-testid="reply-announcement">
            {(() => {
              const last = messages.at(-1);
              if (!last || last.role !== "assistant") return "";
              const text = last.content.trim();
              return text.length > 600 ? `${text.slice(0, 600)}…` : text;
            })()}
          </p>
        ) : null}

        {reconnecting ? (
          <div
            role="status"
            data-testid="chat-reconnecting"
            className="flex items-center gap-2 text-xs text-muted-foreground"
          >
            <TypingIndicator className="py-0" />
            <span>
              {stillWorkingOnServer ? STILL_WORKING_COPY : "Reconnecting\u2026"}
            </span>
          </div>
        ) : null}

        {messages.map((message, index) => {
          const isLast = index === messages.length - 1;
          return (
            <MessageRow
              key={`${conversationId ?? "none"}:${index}`}
              message={message}
              conversationId={conversationId}
              isLast={isLast}
              streaming={streaming}
              thinking={isLast ? thinking : ""}
              liveTools={isLast ? liveTools : EMPTY_LIVE_TOOLS}
            />
          );
        })}

        {/* Typing indicator when the last assistant bubble is absent entirely. */}
        {streaming && messages.at(-1)?.role !== "assistant" ? (
          <Message from="assistant">
            <MessageContent className="w-full">
              <TypingIndicator />
            </MessageContent>
          </Message>
        ) : null}
      </ConversationContent>
      <ConversationScrollButton />
    </Conversation>
  );
}
