"use client";

// components/ai-elements/prompt-input.tsx — vendored and trimmed from AI
// Elements (https://ai-sdk.dev/elements/components/prompt-input).
//
// The upstream file also ships an `ai`-SDK file-attachment provider, speech
// input, and action menus. Ordo's composer owns its own two-step document
// upload flow (docs/miniapp-api.md §6), so this vendor keeps only the
// presentational shell — the rounded `InputGroup` frame, the auto-growing
// textarea with the Enter-to-submit contract, and the tools/footer layout.
// No AI SDK runtime is involved.

import type {
  ComponentProps,
  HTMLAttributes,
  KeyboardEventHandler,
} from "react";
import { useState } from "react";
import { CornerDownLeft, Loader2, Square, X } from "lucide-react";
import { cn } from "@/lib/cn";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group";

export type PromptInputProps = Omit<
  ComponentProps<"form">,
  "onSubmit" | "onError"
> & {
  onSubmit?: ComponentProps<"form">["onSubmit"];
  /**
   * Extra classes for the rounded `InputGroup` frame — the box the user sees.
   * Styling the form (`className`) only moves the padding around the box.
   */
  controlClassName?: string;
  /** Alias for `controlClassName` (the frame itself). */
  groupClassName?: string;
};

export const PromptInput = ({
  className,
  controlClassName,
  groupClassName,
  children,
  ...props
}: PromptInputProps) => (
  <form className={cn("w-full", className)} {...props}>
    <InputGroup
      className={cn("overflow-hidden", controlClassName, groupClassName)}
    >
      {children}
    </InputGroup>
  </form>
);

export type PromptInputTextareaProps = ComponentProps<typeof InputGroupTextarea>;

export const PromptInputTextarea = ({
  className,
  placeholder = "What would you like to know?",
  onKeyDown,
  ...props
}: PromptInputTextareaProps) => {
  const [isComposing, setIsComposing] = useState(false);

  const handleKeyDown: KeyboardEventHandler<HTMLTextAreaElement> = (event) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;

    if (event.key === "Enter") {
      if (isComposing || event.nativeEvent.isComposing) return;
      if (event.shiftKey) return;
      event.preventDefault();

      const form = event.currentTarget.form;
      const submitButton = form?.querySelector(
        "button[type=submit]",
      ) as HTMLButtonElement | null;
      if (submitButton?.disabled) return;
      form?.requestSubmit();
    }
  };

  return (
    <InputGroupTextarea
      className={cn(
        "field-sizing-content max-h-40 min-h-11 text-base leading-relaxed md:text-base [unicode-bidi:plaintext]",
        className,
      )}
      dir="auto"
      name="message"
      onCompositionEnd={() => setIsComposing(false)}
      onCompositionStart={() => setIsComposing(true)}
      onKeyDown={handleKeyDown}
      placeholder={placeholder}
      {...props}
    />
  );
};

export type PromptInputHeaderProps = Omit<
  ComponentProps<typeof InputGroupAddon>,
  "align"
>;

export const PromptInputHeader = ({
  className,
  ...props
}: PromptInputHeaderProps) => (
  <InputGroupAddon
    align="block-end"
    className={cn("order-first flex-wrap gap-1", className)}
    {...props}
  />
);

export type PromptInputFooterProps = Omit<
  ComponentProps<typeof InputGroupAddon>,
  "align"
>;

export const PromptInputFooter = ({
  className,
  ...props
}: PromptInputFooterProps) => (
  <InputGroupAddon
    align="block-end"
    className={cn("justify-between gap-1", className)}
    {...props}
  />
);

export type PromptInputToolsProps = HTMLAttributes<HTMLDivElement>;

export const PromptInputTools = ({
  className,
  ...props
}: PromptInputToolsProps) => (
  <div className={cn("flex items-center gap-1", className)} {...props} />
);

export type PromptInputButtonProps = ComponentProps<typeof InputGroupButton>;

export const PromptInputButton = ({
  variant = "ghost",
  className,
  size,
  ...props
}: PromptInputButtonProps) => (
  <InputGroupButton
    className={cn(className)}
    size={size ?? "icon-sm"}
    type="button"
    variant={variant}
    {...props}
  />
);

export type PromptInputSubmitProps = ComponentProps<typeof InputGroupButton> & {
  /** `streaming` swaps the send glyph for a stop glyph. */
  status?: "ready" | "submitted" | "streaming" | "error";
};

export const PromptInputSubmit = ({
  className,
  variant = "default",
  size = "icon-sm",
  status,
  children,
  ...props
}: PromptInputSubmitProps) => {
  let Icon = <CornerDownLeft className="size-4" aria-hidden="true" />;

  if (status === "submitted") {
    Icon = <Loader2 className="size-4 animate-spin" aria-hidden="true" />;
  } else if (status === "streaming") {
    Icon = <Square className="size-4" aria-hidden="true" />;
  } else if (status === "error") {
    Icon = <X className="size-4" aria-hidden="true" />;
  }

  return (
    <InputGroupButton
      aria-label="Submit"
      className={cn(className)}
      size={size}
      type="submit"
      variant={variant}
      {...props}
    >
      {children ?? Icon}
    </InputGroupButton>
  );
};
