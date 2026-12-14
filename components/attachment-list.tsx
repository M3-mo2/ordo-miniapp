"use client";

// components/attachment-list.tsx — the download list under a finished reply.
//
// docs/miniapp-api.md §5 "Attachments" / §8(e): when a turn's tools create or
// modify files, Ordo ends the stream with one `attachment` frame per file (or a
// single `files.zip` bundle for three or more). The hook collects them onto the
// finalized assistant message, and this component renders them under the reply
// so the user can download what the agent produced.
//
// The list is presentational except for the download action: tapping a row
// fetches the bytes through the Mini App proxy route (`lib/download.ts`) and
// saves them. A `404 not_found` (the file is gone, or the name was invalid) is
// surfaced softly — the row stays, and a toast explains — never as a hard error.
//
// It renders nothing for an empty list, so the thread can place it
// unconditionally after every assistant message.

import { Download, Loader2 } from "lucide-react";
import { useState } from "react";
import { FileText } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { attachmentSubtitle } from "@/lib/attachments";
import { DownloadError, downloadAttachment } from "@/lib/download";
import { sanitizeFileName } from "@/lib/safe-filename";
import type { Attachment } from "@/lib/types";

type AttachmentListProps = {
  /** The conversation the files belong to (for the download route). */
  cid: string;
  /** The turn's produced files; an empty list renders nothing. */
  attachments: readonly Attachment[];
  /**
   * Individual produced files derived from the turn's tool displays. For a
   * three-or-more-file turn the wire sends only the ZIP `attachment`, so these
   * are what keep each file one tap away. They render before the ZIP.
   */
  files?: readonly Attachment[];
  className?: string;
};

/** The relative download route the token flow already serves. */
function fileHref(cid: string, filename: string): string {
  return `/api/conversations/${encodeURIComponent(cid)}/files/${encodeURIComponent(filename)}`;
}

export function AttachmentList({
  cid,
  attachments,
  files,
  className,
}: AttachmentListProps) {
  // The filename currently downloading, so its row can show a spinner and its
  // button disables (one download at a time).
  const [busy, setBusy] = useState<string | null>(null);
  // The §3 code of the last failed download, shown as a soft inline note.
  const [failed, setFailed] = useState<string | null>(null);

  // Merge the derived individual files with the attachment frames: the frame's
  // metadata wins, individual rows come first, and the ZIP is always last.
  const merged = new Map<string, Attachment>();
  for (const file of files ?? []) merged.set(file.filename, file);
  for (const file of attachments) {
    if (file.zipped) continue;
    const existing = merged.get(file.filename);
    const size = file.size ?? existing?.size;
    merged.set(file.filename, {
      ...existing,
      ...file,
      ...(size !== undefined ? { size } : {}),
    });
  }
  const rows = [
    ...merged.values(),
    ...attachments.filter((file) => file.zipped),
  ];

  if (rows.length === 0) return null;

  const handleDownload = async (filename: string) => {
    if (busy) return;
    setBusy(filename);
    setFailed(null);
    try {
      await downloadAttachment(cid, filename);
    } catch (error) {
      setFailed(error instanceof DownloadError ? error.code : "error");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      data-testid="attachment-list"
      className={className ? `w-full min-w-0 ${className}` : "w-full min-w-0"}
    >
      <ItemGroup aria-label="Files from this answer">
        {rows.map((file, index) => {
          const displayName = sanitizeFileName(file.filename);
          return (
            // ItemGroup is role="list"; each row declares itself a listitem.
            <Item
              key={`${file.filename}-${index}`}
              role="listitem"
              data-testid="attachment-row"
              variant="outline"
              size="sm"
            >
              <ItemMedia>
                {/* The visible name already ends in the extension, so the icon is
                    decorative (matching the ReUI example). */}
                <FileText className="size-4 text-muted-foreground" aria-hidden="true" />
              </ItemMedia>
              <ItemContent className="min-w-0">
                <ItemTitle className="max-w-full">
                  <a
                    data-testid="attachment-link"
                    href={fileHref(cid, file.filename)}
                    download={displayName}
                    title={displayName}
                    className="block max-w-full truncate underline-offset-2 hover:underline"
                    dir="auto"
                  >
                    {displayName}
                  </a>
                </ItemTitle>
                <ItemDescription>
                  {file.size === undefined
                    ? "File"
                    : attachmentSubtitle(
                        file.size,
                        file.zipped ?? false,
                        file.count ?? 1,
                      )}
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Download ${displayName}`}
                  disabled={busy !== null}
                  onClick={() => void handleDownload(file.filename)}
                >
                  {busy === file.filename ? (
                    <Loader2 className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Download aria-hidden="true" />
                  )}
                </Button>
              </ItemActions>
            </Item>
          );
        })}
      </ItemGroup>
      {failed ? (
        <p
          role="status"
          className="mt-1.5 px-1 text-xs text-muted-foreground"
        >
          {failed === "not_found"
            ? "That file is no longer available."
            : "Couldn't download the file. Try again."}
        </p>
      ) : null}
    </div>
  );
}
