"use client";

// components/chat-thread.tsx — the message list (Task 11).
//
// Presentational (Ruling F2): it renders the `messages` it is handed — user
// bubbles right/blue, assistant bubbles left/dark — and shows the typing
// indicator while `streaming`. It never fetches and owns no state beyond the
// auto-scroll effect.
//
// Code blocks (triple-backtick fenced) are preserved as monospace `<pre>`
// elements rather than being flattened into the bubble text, so a streamed
// answer that includes code stays readable.

import { useEffect, useRef } from "react";
import { cn } from "cn";
import { TypingIndicator } from "@/components/typing-indicator";
import type { ChatMessage } from "@/lib/types";

/** A run of assistant text, or a fenced code block. */
type Segment = { kind: "text"; value: string } | { kind: "code"; value: string };

/**
 * Splits message content into text and fenced-code segments. A fence is a line
 * that starts with three backticks (an optional language tag after it is
 * dropped). Pure and exported so the rendering rule can be unit-tested.
 */
export function splitCodeBlocks(content: string): Segment[] {
  const segments: Segment[] = [];
  const lines = content.split("\n");
  let text: string[] = [];
  let code: string[] | null = null;

  const flushText = () => {
    if (text.length > 0) {
      segments.push({ kind: "text", value: text.join("\n") });
      text = [];
    }
  };

  for (const line of lines) {
    if (line.trimStart().startsWith("```")) {
      if (code === null) {
        flushText();
        code = [];
      } else {
        segments.push({ kind: "code", value: code.join("\n") });
        code = null;
      }
      continue;
    }
    (code ?? text).push(line);
  }

  // An unterminated fence is treated as code (streaming mid-block).
  if (code !== null) segments.push({ kind: "code", value: code.join("\n") });
  else flushText();

  return segments;
}

/** Renders one message bubble's content, preserving code blocks. */
function MessageContent({ content }: { content: string }) {
  const segments = splitCodeBlocks(content);
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === "code" ? (
          <pre
            key={index}
            className="mt-2 overflow-x-auto rounded-md bg-black/40 p-2 font-mono text-xs"
          >
            <code>{segment.value}</code>
          </pre>
        ) : (
          <span key={index} className="whitespace-pre-wrap break-words">
            {segment.value}
          </span>
        ),
      )}
    </>
  );
}

type ChatThreadProps = {
  messages: ChatMessage[];
  /** True while a stream is open (shows the typing indicator). */
  streaming: boolean;
  className?: string;
};

/**
 * The scrollable message list. Auto-scrolls to the newest message whenever the
 * thread grows or streaming starts/ends.
 */
export function ChatThread({ messages, streaming, className }: ChatThreadProps) {
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // jsdom does not implement `scrollIntoView`; guard so tests never throw.
    bottomRef.current?.scrollIntoView?.({ block: "end" });
  }, [messages, streaming]);

  return (
    <div
      data-testid="chat-thread"
      className={cn("flex flex-1 flex-col gap-3 overflow-y-auto p-3", className)}
    >
      {messages.map((message, index) => {
        const isUser = message.role === "user";
        const isLiveEmpty =
          streaming && !isUser && message.content === "" && index === messages.length - 1;

        return (
          <div
            key={index}
            data-testid={isUser ? "message-user" : "message-assistant"}
            className={cn(
              "flex",
              isUser ? "justify-end" : "justify-start",
            )}
          >
            <div
              className={cn(
                "max-w-[85%] rounded-2xl px-3 py-2 text-sm",
                isUser
                  ? "bg-primary text-primary-foreground"
                  : "bg-card text-card-foreground",
              )}
            >
              {isLiveEmpty ? <TypingIndicator /> : <MessageContent content={message.content} />}
            </div>
          </div>
        );
      })}

      {/* Typing indicator when the last assistant bubble is absent entirely. */}
      {streaming && messages.at(-1)?.role !== "assistant" ? (
        <div className="flex justify-start">
          <div className="rounded-2xl bg-card px-3 py-2 text-card-foreground">
            <TypingIndicator />
          </div>
        </div>
      ) : null}

      <div ref={bottomRef} />
    </div>
  );
}
