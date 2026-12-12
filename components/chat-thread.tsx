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
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { LiveToolCard } from "@/components/live-tool-card";
import { MessageActions } from "@/components/message-actions";
import { MessageAttachments } from "@/components/message-attachments";
import { SessionTimeline } from "@/components/session-timeline";
import { ThinkingPanel } from "@/components/thinking-panel";
import { TypingIndicator } from "@/components/typing-indicator";
import type { LiveTool } from "@/lib/live-tools";
import { toTimelineBlocks } from "@/lib/tool-timeline";
import type { ChatMessage } from "@/lib/types";
import { detectTextDirection } from "@/lib/utils";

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
      <MessageContent>
        <span
          dir="auto"
          className="whitespace-pre-wrap break-words [unicode-bidi:plaintext]"
        >
          {content}
        </span>
      </MessageContent>
      <MessageActions text={content} revealed={revealed} className="right-0" />
    </div>
  );
}

/**
 * Renders one assistant turn in the order the model wrote it. `toTimelineBlocks`
 * splits the reply into prose and runs of tool sections; each prose block goes
 * through `MessageResponse` with `dir="auto"` (the mixed Arabic/English bidi
 * fix) and each tool run becomes a collapsed `SessionTimeline` pinned LTR so
 * its technical content never mirrors. Only the turn's final tool run is marked
 * streaming, so a settled run never keeps shimmering.
 */
function AssistantReply({
  content,
  streaming,
}: {
  content: string;
  streaming: boolean;
}) {
  const blocks = useMemo(() => toTimelineBlocks(content), [content]);
  let lastToolsIndex = -1;
  blocks.forEach((block, index) => {
    if (block.type === "tools") lastToolsIndex = index;
  });

  return (
    <div className="flex flex-col gap-3">
      {blocks.map((block, index) =>
        block.type === "prose" ? (
          <MessageResponse key={index} dir="auto">
            {block.text}
          </MessageResponse>
        ) : (
          <SessionTimeline
            key={index}
            steps={block.steps}
            stats={block.stats}
            streaming={streaming && index === lastToolsIndex}
          />
        ),
      )}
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

  return (
    <Message
      from={isUser ? "user" : "assistant"}
      dir={dir}
      data-testid={isUser ? "message-user" : "message-assistant"}
    >
      {isUser ? (
        <UserMessage content={message.content} />
      ) : (
        <MessageContent>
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
          {/* Live tool cards: show the "creating <file>…" placeholder
              while a tool's arguments still stream, before its settled
              section lands in the reply. Only the live (last) bubble. */}
          {isLast && liveTools.length > 0 ? (
            <LiveToolCard tools={liveTools} className="mb-2" />
          ) : null}
          {isLiveEmpty ? (
            <TypingIndicator />
          ) : (
            <AssistantReply
              content={message.content}
              streaming={isMessageStreaming}
            />
          )}
        </MessageContent>
      )}
      <MessageAttachments
        attachments={message.attachments}
        conversationId={conversationId}
        className={isUser ? "ml-auto justify-end" : undefined}
      />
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
    <Conversation data-testid="chat-thread" className={className}>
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

        {messages.map((message, index) => {
          const isLast = index === messages.length - 1;
          return (
            <MessageRow
              key={index}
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
            <MessageContent>
              <TypingIndicator />
            </MessageContent>
          </Message>
        ) : null}
      </ConversationContent>
      <ConversationScrollButton />
    </Conversation>
  );
}
