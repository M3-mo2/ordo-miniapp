"use client";

import { Download, FileText } from "lucide-react";
import { cn } from "@/lib/cn";
import { sanitizeFileName } from "@/lib/safe-filename";
import type { ChatAttachment } from "@/lib/types";

type MessageAttachmentsProps = {
  attachments?: readonly ChatAttachment[];
  conversationId?: string | null;
  className?: string;
};

function fileHref(conversationId: string, filename: string): string {
  return `/api/conversations/${encodeURIComponent(conversationId)}/files/${encodeURIComponent(filename)}`;
}

export function MessageAttachments({
  attachments,
  conversationId,
  className,
}: MessageAttachmentsProps) {
  if (!attachments || attachments.length === 0) return null;

  const cid = conversationId?.trim();
  const chipClass =
    "group inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border border-border/60 bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <div
      data-testid="message-attachments"
      className={cn("flex w-full min-w-0 max-w-full flex-wrap gap-1.5", className)}
    >
      {attachments.map((attachment, index) => {
        const displayName = sanitizeFileName(attachment.filename);
        const children = (
          <>
            <FileText className="size-3.5 shrink-0" aria-hidden="true" />
            <span
              className="min-w-0 max-w-[16rem] truncate font-mono text-[11px]"
              title={displayName}
            >
              {displayName}
            </span>
            <Download className="size-3.5 shrink-0" aria-hidden="true" />
          </>
        );

        return cid ? (
          <a
            key={`${attachment.filename}-${index}`}
            data-testid="message-attachment"
            href={fileHref(cid, attachment.filename)}
            download={displayName}
            aria-label={`Download ${displayName}`}
            className={chipClass}
          >
            {children}
          </a>
        ) : (
          <span
            key={`${attachment.filename}-${index}`}
            data-testid="message-attachment"
            className={chipClass}
          >
            {children}
          </span>
        );
      })}
    </div>
  );
}
