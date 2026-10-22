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
// results inside the assistant Markdown as `## Tool: <name>` sections; those
// are folded into one collapsed `SessionTimeline` above the answer instead of
// raw headings. User turns stay plain text so their input is never
// reinterpreted as Markdown.

import { Sparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import { MessageActions } from "@/components/message-actions";
import { SessionTimeline } from "@/components/session-timeline";
import { TypingIndicator } from "@/components/typing-indicator";
import { proseFromContent } from "@/lib/tool-timeline";
import type { ChatMessage } from "@/lib/types";
import { detectTextDirection } from "@/lib/utils";

const LONG_PRESS_MS = 450;

type ChatThreadProps = {
  messages: ChatMessage[];
  /** True while a stream is open (shows the typing indicator). */
  streaming: boolean;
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
 * Renders one assistant turn. The tool sections are folded into a single
 * collapsed `SessionTimeline` (pinned LTR so its technical content never
 * mirrors) and the remaining prose goes through `MessageResponse` with
 * `dir="auto"` so the mixed Arabic/English bidi fix applies. The wrapper stacks
 * the two with a small gap.
 */
function AssistantReply({
  content,
  streaming,
}: {
  content: string;
  streaming: boolean;
}) {
  const prose = proseFromContent(content);
  return (
    <div className="flex flex-col gap-3">
      <SessionTimeline content={content} streaming={streaming} />
      {prose !== "" ? (
        <MessageResponse dir="auto">{prose}</MessageResponse>
      ) : null}
    </div>
  );
}

/**
 * The scrollable message list. The Conversation container keeps the view pinned
 * to the newest message while a turn streams.
 */
export function ChatThread({
  messages,
  streaming,
  className,
}: ChatThreadProps) {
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

        {messages.map((message, index) => {
          const isUser = message.role === "user";
          const isLiveEmpty =
            streaming &&
            !isUser &&
            message.content === "" &&
            index === messages.length - 1;
          // Only the last assistant message can be live: earlier ones are
          // settled, so their timeline must not keep shimmering.
          const isLast = index === messages.length - 1;
          const isMessageStreaming = streaming && !isUser && isLast;

          // Anchor an assistant turn to the start of its own written direction
          // (English → left, Arabic → right). Without this an RTL reply is
          // pinned to the left while its text right-aligns inside, stranding a
          // long answer at the right with an empty band on the left.
          const dir = isUser
            ? undefined
            : detectTextDirection(message.content);

          return (
            <Message
              key={index}
              from={isUser ? "user" : "assistant"}
              dir={dir}
              data-testid={isUser ? "message-user" : "message-assistant"}
            >
              {isUser ? (
                <UserMessage content={message.content} />
              ) : (
                <MessageContent>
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
            </Message>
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
