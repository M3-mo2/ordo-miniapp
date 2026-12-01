"use client";

// components/ai-elements/message.tsx — vendored and trimmed from AI Elements
// (https://ai-sdk.dev/elements/components/message).
//
// The upstream file also ships message branching and file attachments bound to
// the AI SDK `UIMessage` type. Ordo's thread is a flat `ChatMessage[]`, so this
// vendor keeps the presentational core: the `from="user"|"assistant"` layout,
// the `MessageResponse` markdown renderer (Streamdown), and the action row.
// No AI SDK runtime is involved.

import type { ComponentProps, HTMLAttributes } from "react";
import { memo } from "react";
import { Streamdown, type Components } from "streamdown";
import { code } from "@streamdown/code";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { httpsUrl } from "@/lib/url";

/**
 * Shiki syntax highlighting for fenced code blocks, provided once at module
 * scope so the highlighter instance (and its async-loaded grammars) is shared
 * across every message instead of being re-created per reply.
 *
 * The `@streamdown/code` plugin runs Shiki's JavaScript regex engine (no WASM),
 * so it works in the browser. `github-dark` is the active theme — the app is
 * dark unconditionally — giving correct, language-aware token colors.
 */
const CODE_PLUGINS = { code };

/**
 * The `[light, dark]` Shiki themes. The app is always dark, so the second
 * entry is the one that renders; the first is only a fallback for the light
 * scheme a non-`.dark` context would use.
 */
const CODE_THEMES = ["github-light", "github-dark"] as const;

/**
 * Second layer for markdown images. Streamdown's own `img` renderer loads every
 * remote image the model writes (`![](https://…)`) on arrival — leaking the
 * reader's IP and timing to a host the reply chose — and its failed-download
 * fallback calls `window.open(url, "_blank")` with no features, handing that
 * page `window.opener` (reverse tabnabbing). This override keeps normal
 * images, pins them to absolute http(s), cuts the referrer, lazy-loads, and
 * shows a label for anything else. It also removes the download control.
 * hast-util-sanitize still runs first and is untouched.
 */
const SAFE_COMPONENTS: Components = {
  img: ({ src, alt, title }) => {
    const href = httpsUrl(src);
    const label = (alt ?? "").trim() || "Image";
    if (!href) {
      return (
        <span className="text-sm text-muted-foreground">[{label} blocked]</span>
      );
    }
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={href}
        alt={alt ?? ""}
        title={title}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        className="max-w-full rounded-lg"
      />
    );
  },
};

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
      "is-user:dark relative flex w-fit max-w-full min-w-0 flex-col gap-2 text-base leading-relaxed",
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

export type MessageResponseProps = ComponentProps<typeof Streamdown>;

export const MessageResponse = memo(
  ({ className, ...props }: MessageResponseProps) => (
    <Streamdown
      className={cn(
        "size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
        className,
      )}
      plugins={CODE_PLUGINS}
      shikiTheme={[CODE_THEMES[0], CODE_THEMES[1]]}
      {...props}
      components={SAFE_COMPONENTS}
    />
  ),
  (prevProps, nextProps) => prevProps.children === nextProps.children,
);

MessageResponse.displayName = "MessageResponse";
