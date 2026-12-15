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
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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
import { MessageActions } from "@/components/message-actions";
import { MessageAttachments } from "@/components/message-attachments";
import { createLazyWidget } from "@/components/lazy-widget";
import { producedFilesFromTools } from "@/lib/attachments";
import type { LiveTool } from "@/lib/live-tools";
import { STILL_WORKING_COPY } from "@/lib/turn-errors";
import { detectTextDirection } from "@/lib/utils";
import type { ChatMessage } from "@/lib/types";

// A replied turn is not on the first paint (the thread starts empty), so the
// cards that only make sense once there is content are split into their own
// chunks: the file/live tool cards, the collapsed step timeline, the reasoning
// panel, and the attachment rows. The thread shell itself (scroll container,
// message layout, typing indicator) stays synchronous.
const attachmentList = createLazyWidget(
  () => import("@/components/attachment-list"),
  (mod) => mod.AttachmentList,
);
const assistantReply = createLazyWidget(
  () =>
    import("@/components/assistant-reply").then(async (mod) => {
      await mod.preloadAssistantChunks();
      return mod;
    }),
  (mod) => mod.AssistantReply,
);
const thinkingPanel = createLazyWidget(
  () => import("@/components/thinking-panel"),
  (mod) => mod.ThinkingPanel,
);
const typingIndicator = createLazyWidget(
  () => import("@/components/typing-indicator"),
  (mod) => mod.TypingIndicator,
);

const AttachmentList = attachmentList.Component;
const AssistantReply = assistantReply.Component;
const ThinkingPanel = thinkingPanel.Component;
const TypingIndicator = typingIndicator.Component;

/** Warm the message-only chunks (tests use this to avoid racing the first load). */
export function preloadThreadChunks(): Promise<unknown> {
  return Promise.all([
    attachmentList.preload(),
    assistantReply.preload(),
    thinkingPanel.preload(),
    typingIndicator.preload(),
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
