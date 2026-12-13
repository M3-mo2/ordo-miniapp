"use client";

// components/skins/beui/thread.tsx — the beUI skin.
//
// A parallel presentational implementation of the chat thread, built on the
// vendored beUI registry components (MIT, see `vendor/LICENSE`). It accepts
// exactly the same `SkinThreadProps` as `ChatThread`, renders the same
// `data-testid` hooks, and never touches the network: the shell owns sending,
// stopping, history, and auth.
//
// The data stays in the app's own shapes (`ChatMessage`, `LiveTool`,
// `ToolDisplay`) and is mapped onto beUI's presentation:
//   - a beUI `message-scroller` is the `role="log"` transcript;
//   - user turns are beUI `message-bubble`s, assistant turns are unbubbled and
//     keep the full-width `message-prose` block;
//   - file tools are beUI `file-diff` (edits) and `tool-result` (create/read),
//     wrapped to preserve the file-card testids and the queued marker;
//   - settled tool runs become beUI `agent-activity` rows;
//   - the assistant reply uses beUI `streaming-response` while it arrives.

import { Check, FileCode2, FilePen, FilePlus2, Sparkles } from "lucide-react";
import { useReducedMotion } from "motion/react";
import { memo, useEffect, useMemo } from "react";
import type { ReactNode } from "react";
import { MessageResponse, preloadMarkdownRenderer } from "@/components/ai-elements/message";
import { AttachmentList } from "@/components/attachment-list";
import { MessageActions } from "@/components/message-actions";
import { MessageAttachments } from "@/components/message-attachments";
import { ThinkingPanel } from "@/components/thinking-panel";
import { TypingIndicator } from "@/components/typing-indicator";
import { AgentActivity } from "@/components/skins/beui/vendor/components/agents/agent-activity";
import type { AgentActivityItem } from "@/components/skins/beui/vendor/components/agents/agent-activity";
import {
  FileDiff,
  type FileDiffLine,
} from "@/components/skins/beui/vendor/components/agents/file-diff";
import {
  MessageBubble,
  MessageBubbleContent,
} from "@/components/skins/beui/vendor/components/agents/message-bubble";
import { MessageScroller } from "@/components/skins/beui/vendor/components/agents/message-scroller";
import { StreamingResponse } from "@/components/skins/beui/vendor/components/agents/streaming-response";
import {
  ToolResult as BeuiToolResult,
  ToolResultOutput,
} from "@/components/skins/beui/vendor/components/agents/tool-result";
import { producedFilesFromTools } from "@/lib/attachments";
import {
  fileToolAction,
  isFileToolCall,
  liveToolAction,
  liveVerb,
  type LiveTool,
} from "@/lib/live-tools";
import {
  countLines,
  fileErrorSentence,
  languageFromFilename,
} from "@/lib/tool-display";
import { toTimelineBlocks } from "@/lib/tool-timeline";
import type {
  ChatMessage,
  ToolDisplay,
  ToolResult as ToolResultData,
} from "@/lib/types";
import { cn, detectTextDirection } from "@/lib/utils";

type BeuiAgentCodeLanguage = "bash" | "diff" | "json" | "text" | "tsx" | "typescript";

/** Maps the app's syntax-language id onto beUI's (smaller) highlighter set. */
function agentCodeLanguage(language: string | null | undefined): BeuiAgentCodeLanguage {
  switch (language) {
    case "bash":
    case "diff":
    case "json":
    case "tsx":
    case "typescript":
      return language;
    default:
      return "text";
  }
}

const FILE_ACTION_ICON = {
  create: FilePlus2,
  edit: FilePen,
  read: FileCode2,
} as const;

/** One side of an edit as beUI diff lines, in the same order the default card uses. */
function editLines(
  oldString: string,
  newString: string,
): FileDiffLine[] {
  const lines: FileDiffLine[] = [];
  const split = (text: string) => {
    if (text === "") return [] as string[];
    const body = text.endsWith("\n") ? text.slice(0, -1) : text;
    return body.split("\n");
  };
  split(oldString).forEach((content, index) => {
    lines.push({
      id: `old-${index}`,
      type: "removed",
      oldLine: index + 1,
      content,
    });
  });
  split(newString).forEach((content, index) => {
    lines.push({
      id: `new-${index}`,
      type: "added",
      newLine: index + 1,
      content,
    });
  });
  return lines;
}

function editCounter(
  display: ToolDisplay | undefined,
  oldString: string,
  newString: string,
): ReactNode {
  const removedText =
    display?.action === "edit" ? display.old_string : oldString;
  const addedText = display?.action === "edit" ? display.new_string : newString;
  const removed = countLines(removedText);
  const added = countLines(addedText);
  const showRemoved = display !== undefined || removed > 0;
  if (!showRemoved && added === 0) return null;
  return (
    <>
      {showRemoved ? <span className="text-rose-400">−{removed}</span> : null}
      {showRemoved && added > 0 ? " " : null}
      {added > 0 ? <span className="text-emerald-400">+{added}</span> : null}
    </>
  );
}

/** The shared testid wrapper every beUI file presentation sits inside. */
function FileCardShell({
  action,
  state,
  errorCode,
  children,
  className,
}: {
  action: string;
  state: "running" | "done" | "error";
  errorCode?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-testid="tool-file-card"
      data-action={action}
      data-state={state}
      data-error-code={errorCode}
      className={cn("w-full min-w-0", className)}
    >
      {children}
    </div>
  );
}

function EditFileCard({
  display,
  live,
  filename,
  active,
  conversationId,
}: {
  display?: ToolDisplay;
  live?: LiveTool;
  filename: string | null;
  active: boolean;
  conversationId?: string | null;
}) {
  const oldString =
    display?.action === "edit" ? display.old_string : (live?.oldString ?? "");
  const newString =
    display?.action === "edit" ? display.new_string : (live?.newString ?? "");
  const lines = editLines(oldString, newString);
  const counter = editCounter(display, live?.oldString ?? "", live?.newString ?? "");
  const language = agentCodeLanguage(
    display?.language ?? languageFromFilename(filename),
  );
  const name = filename ?? "Editing…";

  return (
    <FileCardShell
      action="edit"
      state={active ? "running" : "done"}
      className="overflow-hidden rounded-2xl border border-border/70 bg-card"
    >
      <FileDiff
        file={
          <span className="flex min-w-0 items-center gap-2">
            <span
              data-testid="tool-file-name"
              dir="ltr"
              className="truncate font-mono text-xs"
            >
              {name}
            </span>
            {counter ? (
              <span
                data-testid="tool-file-lines"
                className="shrink-0 font-mono text-[11px] font-medium tabular-nums"
              >
                {counter}
              </span>
            ) : null}
          </span>
        }
        lines={lines}
        status={active ? "streaming" : "complete"}
        language={language}
        defaultOpen={active}
        collapseOnComplete={!active}
        copyText={newString}
        className="w-full px-1.5"
      />
      {!active ? (
        <Check
          data-testid="tool-file-check"
          className="sr-only"
          aria-hidden="true"
        />
      ) : null}
      {!active && conversationId && filename ? (
        <a
          href={`/api/conversations/${encodeURIComponent(conversationId)}/files/${encodeURIComponent(filename)}`}
          className="sr-only"
        >
          Open {filename}
        </a>
      ) : null}
    </FileCardShell>
  );
}

function ContentFileCard({
  name,
  display,
  code,
  filename,
  action,
  active,
  conversationId,
}: {
  name: string;
  display?: ToolDisplay;
  code: string;
  filename: string | null;
  action: "create" | "edit" | "read";
  active: boolean;
  conversationId?: string | null;
}) {
  const content =
    display?.action === "create" || display?.action === "read"
      ? display.content
      : code;
  const language = agentCodeLanguage(
    display?.language ?? languageFromFilename(filename),
  );
  const createLines =
    display?.action === "create" ? display.lines : countLines(content);
  const Icon = FILE_ACTION_ICON[action];
  const label = filename ?? (action === "read" ? "Reading…" : "Writing…");

  return (
    <FileCardShell
      action={action}
      state={active ? "running" : "done"}
      className="overflow-hidden rounded-2xl border border-border/70 bg-card"
    >
      <BeuiToolResult
        tool={name}
        title={
          <span dir="ltr" className="truncate font-mono text-xs">
            {label}
          </span>
        }
        meta={
          action !== "read" && createLines > 0 ? (
            <span className="shrink-0 font-mono text-[11px] font-medium tabular-nums text-emerald-400">
              +{createLines}
            </span>
          ) : undefined
        }
        status={active ? "running" : "success"}
        kind="custom"
        icon={<Icon className="size-4" aria-hidden="true" />}
        defaultOpen={active}
        collapseOnComplete={!active}
        copyText={content}
        className="w-full px-1.5"
      >
        <ToolResultOutput language={language}>{content}</ToolResultOutput>
      </BeuiToolResult>
      {/*
        The beUI header rolls its title in two stacked copies (an invisible
        measurement copy and the visible one), so a data-testid placed inside
        it would appear twice. These hidden hooks keep the app's contract
        single-instance while the beUI header renders the visible text.
      */}
      <span data-testid="tool-file-name" dir="ltr" className="sr-only">
        {label}
      </span>
      {action !== "read" && createLines > 0 ? (
        <span
          data-testid="tool-file-lines"
          className="sr-only"
        >
          +{createLines}
        </span>
      ) : null}
      {!active ? (
        <Check
          data-testid="tool-file-check"
          className="sr-only"
          aria-hidden="true"
        />
      ) : null}
      {!active && conversationId && filename ? (
        <a
          href={`/api/conversations/${encodeURIComponent(conversationId)}/files/${encodeURIComponent(filename)}`}
          className="sr-only"
        >
          Open {filename}
        </a>
      ) : null}
    </FileCardShell>
  );
}

function FailedFileCard({
  name,
  filename,
  code,
  details,
}: {
  name: string;
  filename: string | null;
  code: string;
  details: string;
}) {
  const sentence = fileErrorSentence(code);
  return (
    <FileCardShell
      action={fileToolAction(name) ?? "write"}
      state="error"
      errorCode={code}
      className="overflow-hidden rounded-2xl border border-destructive/40 bg-destructive/5"
    >
      <BeuiToolResult
        tool={name}
        title={<span>{sentence}</span>}
        meta={
          <span dir="ltr" className="truncate font-mono text-xs">
            {filename ?? "File tool"}
          </span>
        }
        status="error"
        kind="custom"
        defaultOpen
        collapseOnComplete={false}
        className="w-full px-1.5"
      >
        <details data-testid="tool-file-error-details" className="min-w-0">
          <summary className="cursor-pointer text-xs text-muted-foreground/70">
            Details
          </summary>
          <pre
            dir="ltr"
            className="mt-1 max-w-full overflow-hidden whitespace-pre-wrap break-words font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]"
          >
            {details}
          </pre>
        </details>
      </BeuiToolResult>
      {/* Single-instance hooks; see the note in ContentFileCard. */}
      <span data-testid="tool-file-error" className="sr-only">
        {sentence}
      </span>
      <span data-testid="tool-file-name" dir="ltr" className="sr-only">
        {filename ?? "File tool"}
      </span>
    </FileCardShell>
  );
}

/** A non-active running file: visible, in call order, above the active card. */
function QueuedFileRow({
  tool,
  reduce,
}: {
  tool: LiveTool;
  reduce: boolean;
}) {
  const action = liveToolAction(tool);
  const Icon = action ? FILE_ACTION_ICON[action] : FilePlus2;
  return (
    <div
      data-testid="tool-file-queued"
      data-state="running"
      className="flex w-full min-w-0 items-center gap-2 rounded-xl border border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
    >
      <Icon
        className={cn("size-3.5 shrink-0 text-primary", !reduce && "animate-pulse")}
        aria-hidden="true"
      />
      <span
        data-testid="tool-file-queued-name"
        dir="ltr"
        className="min-w-0 truncate font-mono text-[12px]"
      >
        {tool.filename ?? liveVerb(tool.name)}
      </span>
      <span className="ml-auto shrink-0 rounded-md bg-foreground/[0.06] px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-foreground/60">
        queued
      </span>
    </div>
  );
}

function agentItemsFromSteps(
  steps: { id: string; verb: string; chip: string }[],
): AgentActivityItem[] {
  return steps.map((step) => ({
    id: step.id,
    type: "step",
    label: (
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-medium">{step.verb}</span>
        <span className="min-w-0 truncate rounded-full bg-muted/80 px-2 py-0.5 font-mono text-[11px] text-muted-foreground/70">
          {step.chip}
        </span>
      </span>
    ),
    // A settled run always settles to a check.
    status: "complete",
  }));
}

function SettledToolRun({
  steps,
}: {
  steps: { id: string; verb: string; chip: string }[];
}) {
  return (
    <div className="w-full min-w-0 rounded-2xl border border-border/60 bg-muted/25 px-2 py-1">
      <AgentActivity
        items={agentItemsFromSteps(steps)}
        status="complete"
        defaultOpen
        collapseOnComplete={false}
        activeLabel="Working"
        className="w-full"
        contentClassName="relative pl-3 before:absolute before:bottom-2 before:left-[7px] before:top-2 before:w-px before:bg-border"
      />
    </div>
  );
}

function LiveToolRun({
  tools,
  reduce,
}: {
  tools: readonly LiveTool[];
  reduce: boolean;
}) {
  // Generic (non-file) live tools become shimmering activity rows. File tools
  // are rendered as cards/queued rows, so they are excluded here.
  const generic = tools.filter((tool) => !isFileToolCall(tool));
  if (generic.length === 0) return null;
  const items: AgentActivityItem[] = generic.map((tool) => ({
    id: `live-${tool.index}`,
    type: "step",
    label: (
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-medium">{liveVerb(tool.name)}</span>
        {tool.filename ? (
          <span className="min-w-0 truncate rounded-full bg-muted/80 px-2 py-0.5 font-mono text-[11px] text-muted-foreground/70">
            {tool.filename}
          </span>
        ) : null}
      </span>
    ),
    status: reduce ? "pending" : "active",
  }));
  return (
    <AgentActivity
      items={items}
      status="working"
      activeLabel="Working"
      className="w-full"
      contentClassName="relative pl-3 before:absolute before:bottom-2 before:left-[7px] before:top-2 before:w-px before:bg-border"
    />
  );
}

function AssistantReply({
  content,
  tools,
  liveTools,
  streaming,
  conversationId,
}: {
  content: string;
  tools?: ToolResultData[];
  liveTools?: readonly LiveTool[];
  streaming: boolean;
  conversationId?: string | null;
}) {
  const reduce = useReducedMotion() ?? false;
  const blocks = useMemo(
    () => toTimelineBlocks(content, tools, { streaming }),
    [content, tools, streaming],
  );

  // Drop a live file tool whose settled card is already present (same identity
  // the settled card carries), so one file never shows both running and done.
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

  let active: LiveTool | null = null;
  for (const tool of visibleLiveTools) {
    if (isFileToolCall(tool)) active = tool;
  }
  const queued = visibleLiveTools.filter(
    (tool) => isFileToolCall(tool) && tool !== active,
  );

  return (
    <div className="flex w-full min-w-0 flex-col gap-3">
      {blocks.map((block, index) => {
        if (block.type === "prose") {
          return (
            <div
              key={`prose:${index}`}
              data-testid="message-prose"
              className="w-full min-w-0"
            >
              <StreamingResponse
                status={
                  streaming && index === blocks.length - 1
                    ? "streaming"
                    : "complete"
                }
                showActions={false}
                announce={false}
                className="w-full"
              >
                <MessageResponse dir="auto">{block.text}</MessageResponse>
              </StreamingResponse>
            </div>
          );
        }
        if (block.type === "toolFileCard") {
          const { display } = block;
          if (display.action === "edit") {
            return (
              <EditFileCard
                key={`file:${index}`}
                display={display}
                filename={display.filename}
                active={false}
                conversationId={conversationId}
              />
            );
          }
          return (
            <ContentFileCard
              key={`file:${index}`}
              name={block.name}
              display={display}
              code={display.content}
              filename={display.filename}
              action={display.action}
              active={false}
              conversationId={conversationId}
            />
          );
        }
        if (block.type === "toolFileError") {
          return (
            <FailedFileCard
              key={`file:${index}`}
              name={block.name}
              filename={block.filename}
              code={block.code}
              details={block.details}
            />
          );
        }
        return (
          <SettledToolRun
            key={`tools:${index}`}
            steps={block.steps.map((step, stepIndex) => ({
              id: step.id ?? `${index}:${stepIndex}`,
              verb: step.verb,
              chip: step.chip,
            }))}
          />
        );
      })}

      {queued.length > 0 ||
      visibleLiveTools.some((tool) => !isFileToolCall(tool)) ? (
        <div
          data-testid="live-tool-card"
          className="flex w-full min-w-0 flex-col gap-1.5"
        >
          {queued.map((tool) => (
            <QueuedFileRow
              key={`queued:${tool.index}`}
              tool={tool}
              reduce={reduce}
            />
          ))}
          <LiveToolRun tools={visibleLiveTools} reduce={reduce} />
        </div>
      ) : null}
      {active ? (
        liveToolAction(active) === "edit" ? (
          <EditFileCard
            key={`active:${active.index}`}
            live={active}
            filename={active.filename}
            active
            conversationId={conversationId}
          />
        ) : (
          <ContentFileCard
            key={`active:${active.index}`}
            name={active.name}
            code={active.code}
            filename={active.filename}
            action={liveToolAction(active) ?? "create"}
            active
            conversationId={conversationId}
          />
        )
      ) : null}
    </div>
  );
}

const EMPTY_LIVE_TOOLS: readonly LiveTool[] = [];

type MessageRowProps = {
  message: ChatMessage;
  conversationId?: string | null;
  isLast: boolean;
  streaming: boolean;
  thinking: string;
  liveTools: readonly LiveTool[];
};

const MessageRow = memo(function MessageRow({
  message,
  conversationId,
  isLast,
  streaming,
  thinking,
  liveTools,
}: MessageRowProps) {
  const isUser = message.role === "user";
  const isMessageStreaming = streaming && !isUser && isLast;
  const isLiveEmpty =
    streaming &&
    !isUser &&
    message.content === "" &&
    isLast &&
    liveTools.length === 0;
  const dir = isUser ? undefined : detectTextDirection(message.content);

  const isProducedFile =
    message.attachments?.some(
      (attachment) =>
        typeof attachment.zipped === "boolean" ||
        typeof attachment.count === "number",
    ) ?? false;

  return (
    <div
      data-testid={isUser ? "message-user" : "message-assistant"}
      dir={dir}
      className={cn(
        "flex w-full min-w-0",
        isUser ? "justify-end" : "flex-col gap-3",
      )}
    >
      {isUser ? (
        <div className="group relative max-w-[90%]">
          <MessageBubble align="end">
            <MessageBubbleContent
              dir="auto"
              className="whitespace-pre-wrap break-words [unicode-bidi:plaintext]"
            >
              {message.content}
            </MessageBubbleContent>
          </MessageBubble>
          <MessageActions text={message.content} className="right-0" />
        </div>
      ) : (
        <>
          {isLast && thinking ? (
            <ThinkingPanel
              text={thinking}
              streaming={isMessageStreaming}
              className="mb-2"
            />
          ) : null}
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
        </>
      )}
      {isProducedFile && conversationId && message.attachments ? (
        <AttachmentList
          cid={conversationId}
          attachments={message.attachments}
          files={producedFilesFromTools(message.tools)}
          className={isUser ? "mt-1 ml-auto" : "mt-1"}
        />
      ) : (
        <MessageAttachments
          attachments={message.attachments}
          conversationId={conversationId}
          className={isUser ? "ml-auto justify-end" : undefined}
        />
      )}
    </div>
  );
});

/** Three short, product-voiced prompts. No emoji; Arabic reads first. */
const SUGGESTIONS = [
  "اكتب لي خطة أسبوعية",
  "لخّص هذا النص",
  "أصلح خطأ في الكود",
];

function EmptyState() {
  return (
    <div className="flex min-h-full flex-col items-center justify-center gap-4 py-10 text-center">
      <div className="flex size-14 items-center justify-center rounded-3xl bg-primary/10 text-primary ring-1 ring-primary/25">
        <Sparkles className="size-6" aria-hidden="true" />
      </div>
      <div className="space-y-1">
        <h2 className="text-lg font-semibold text-foreground">How can I help?</h2>
        <p className="max-w-xs text-sm text-muted-foreground">
          Ask Ordo anything — writing, code, research, or a quick question.
        </p>
      </div>
      <div className="flex max-w-sm flex-wrap justify-center gap-2">
        {SUGGESTIONS.map((suggestion) => (
          <span
            key={suggestion}
            className="rounded-full border border-border/70 bg-muted/50 px-3 py-1.5 text-xs text-muted-foreground"
          >
            {suggestion}
          </span>
        ))}
      </div>
    </div>
  );
}

export default function BeuiThread({
  messages,
  thinking = "",
  liveTools = EMPTY_LIVE_TOOLS,
  conversationId = null,
  streaming,
  reconnecting = false,
  stillWorkingOnServer = false,
  reopened = false,
  className,
}: {
  messages: ChatMessage[];
  thinking?: string;
  liveTools?: readonly LiveTool[];
  conversationId?: string | null;
  streaming: boolean;
  reconnecting?: boolean;
  stillWorkingOnServer?: boolean;
  reopened?: boolean;
  className?: string;
}) {
  useEffect(() => {
    void preloadMarkdownRenderer().catch(() => {
      // The plain-text fallback still renders the reply.
    });
  }, []);

  return (
    <MessageScroller
      data-testid="chat-thread"
      className={cn("min-h-0 flex-1", className)}
      contentClassName="flex flex-col gap-5 py-6"
      followOutput={streaming}
      busy={streaming}
      label="Chat"
    >
      {messages.length === 0 && !streaming ? <EmptyState /> : null}

      {reopened ? (
        <p
          role="status"
          data-testid="chat-reopened"
          className="text-xs text-muted-foreground"
        >
          This chat no longer exists on the server, so it was reopened as a new
          one. Your message below was kept.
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
            {stillWorkingOnServer
              ? "Still working on the server. The answer will appear here."
              : "Reconnecting\u2026"}
          </span>
        </div>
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

      {streaming && messages.at(-1)?.role !== "assistant" ? (
        <TypingIndicator />
      ) : null}
    </MessageScroller>
  );
}
