"use client";

// components/ai-elements/message.tsx — vendored and trimmed from AI Elements
// (https://ai-sdk.dev/elements/components/message).
//
// The upstream file also ships message branching and file attachments bound to
// the AI SDK `UIMessage` type. Ordo's thread is a flat `ChatMessage[]`, so this
// vendor keeps the presentational core: the `from="user"|"assistant"` layout,
// the `MessageResponse` markdown renderer (Streamdown), and the action row.
// No AI SDK runtime is involved.

import type {
  ComponentProps,
  ComponentType,
  HTMLAttributes,
} from "react";
import { createElement, useEffect, useSyncExternalStore } from "react";
import type { MarkdownRendererProps } from "@/components/ai-elements/markdown-renderer";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/button";

/**
 * The Markdown engine (`streamdown`) lives in its own chunk and is imported
 * only after the chat shell has hydrated. Keeping this loader here — as a
 * dynamic import, not a static one — is what removes the parser from the
 * initial route payload. The module-level cache means every message shares one
 * promise and one component identity, so a streamed reply that re-renders on
 * each delta never remounts the renderer or flashes the fallback again.
 */
type MarkdownRendererComponent = ComponentType<MarkdownRendererProps>;

let LoadedMarkdownRenderer: MarkdownRendererComponent | null = null;
let markdownRendererPromise: Promise<MarkdownRendererComponent> | null = null;
const markdownRendererListeners = new Set<() => void>();

function notifyMarkdownRendererListeners(): void {
  for (const listener of markdownRendererListeners) listener();
}

function subscribeToMarkdownRenderer(listener: () => void): () => void {
  markdownRendererListeners.add(listener);
  return () => markdownRendererListeners.delete(listener);
}

function getLoadedMarkdownRenderer(): MarkdownRendererComponent | null {
  return LoadedMarkdownRenderer;
}

/**
 * Starts (or joins) the Markdown-renderer download. Exported so the thread can
 * warm the chunk as soon as the chat shell mounts, before the first token
 * arrives, instead of swapping a plain-text fallback into an in-flight answer.
 */
export function preloadMarkdownRenderer(): Promise<MarkdownRendererComponent> {
  if (LoadedMarkdownRenderer) return Promise.resolve(LoadedMarkdownRenderer);
  markdownRendererPromise ??= import(
    "@/components/ai-elements/markdown-renderer"
  )
    .then((mod) => {
      LoadedMarkdownRenderer = mod.MarkdownRenderer;
      notifyMarkdownRendererListeners();
      return mod.MarkdownRenderer;
    })
    .catch((error: unknown) => {
      markdownRendererPromise = null;
      throw error;
    });
  return markdownRendererPromise;
}

export type MessageProps = HTMLAttributes<HTMLDivElement> & {
  from: "user" | "assistant";
};

export const Message = ({ className, from, ...props }: MessageProps) => (
  // The caller may pass `dir` (resolved from the reply's text) to anchor an
  // assistant turn to the start of its own written direction — English → left,
  // Arabic → right. A bare `dir="auto"` here cannot do it: the wrapper's first
  // own text node is absent (its content is a nested block element), so `auto`
  // falls back to LTR and the box never mirrors. User turns stay right-pinned.
  <div
    className={cn(
      "group flex w-full flex-col gap-2",
      from === "user" ? "is-user ml-auto max-w-[90%] justify-end" : "is-assistant",
      className,
    )}
    {...props}
  />
);

export type MessageContentProps = HTMLAttributes<HTMLDivElement>;

export const MessageContent = ({
  children,
  className,
  ...props
}: MessageContentProps) => (
  <div
    className={cn(
      "is-user:dark relative flex w-full max-w-full min-w-0 flex-col gap-2 text-base leading-relaxed",
      "group-[.is-user]:ml-auto group-[.is-user]:rounded-2xl group-[.is-user]:rounded-br-md group-[.is-user]:bg-zinc-800 group-[.is-user]:px-4 group-[.is-user]:py-2.5 group-[.is-user]:text-white",
      "group-[.is-assistant]:text-foreground",
      className,
    )}
    {...props}
  >
    {children}
  </div>
);

export type MessageActionsProps = ComponentProps<"div">;

export const MessageActions = ({
  className,
  children,
  ...props
}: MessageActionsProps) => (
  <div className={cn("flex items-center gap-1", className)} {...props}>
    {children}
  </div>
);

export type MessageActionProps = ComponentProps<typeof Button> & {
  label: string;
};

export const MessageAction = ({
  children,
  label,
  variant = "ghost",
  size = "icon-sm",
  ...props
}: MessageActionProps) => (
  <Button size={size} type="button" variant={variant} {...props}>
    {children}
    <span className="sr-only">{label}</span>
  </Button>
);

export type MessageResponseProps = MarkdownRendererProps;

/**
 * Cheap, honest placeholder: the same reply text, unformatted, while the
 * Markdown chunk downloads. No spinner and no empty box, so the answer is
 * readable immediately and the swap only adds formatting.
 */
function MarkdownFallback({
  children,
  className,
  dir,
}: MarkdownRendererProps) {
  return (
    <div
      dir={dir}
      data-markdown-fallback=""
      className={cn(
        "size-full whitespace-pre-wrap break-words text-base leading-relaxed [unicode-bidi:plaintext]",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function MessageResponse(props: MessageResponseProps) {
  const Renderer = useSyncExternalStore(
    subscribeToMarkdownRenderer,
    getLoadedMarkdownRenderer,
    () => null,
  );

  useEffect(() => {
    void preloadMarkdownRenderer().catch(() => {
      // The plain-text fallback is a complete answer; a failed chunk fetch must
      // not turn a readable reply into an error.
    });
  }, []);

  if (!Renderer) return <MarkdownFallback {...props} />;
  return createElement(Renderer, props);
}
