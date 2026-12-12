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
import { FileType, getFileType } from "@/components/reui/file-type";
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
import type { Attachment } from "@/lib/types";

type AttachmentListProps = {
  /** The conversation the files belong to (for the download route). */
  cid: string;
  /** The turn's produced files; an empty list renders nothing. */
  attachments: readonly Attachment[];
  className?: string;
};

export function AttachmentList({ cid, attachments, className }: AttachmentListProps) {
  // The filename currently downloading, so its row can show a spinner and its
  // button disables (one download at a time).
  const [busy, setBusy] = useState<string | null>(null);
  // The §3 code of the last failed download, shown as a soft inline note.
  const [failed, setFailed] = useState<string | null>(null);

  if (attachments.length === 0) return null;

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
    <div data-testid="attachment-list" className={className}>
      <ItemGroup aria-label="Files from this answer">
        {attachments.map((file) => (
          // ItemGroup is role="list"; each row declares itself a listitem.
          <Item
            key={file.filename}
            role="listitem"
            data-testid="attachment-row"
            variant="outline"
            size="sm"
          >
            <ItemMedia>
              {/* The visible name already ends in the extension, so the icon is
                  decorative (matching the ReUI example). */}
              <FileType
                type={getFileType(file.filename)}
                variant="light"
                size="sm"
                aria-hidden="true"
              />
            </ItemMedia>
            <ItemContent className="min-w-0">
              <ItemTitle className="max-w-full">
                <span className="truncate" title={file.filename} dir="auto">
                  {file.filename}
                </span>
              </ItemTitle>
              <ItemDescription>
                {attachmentSubtitle(
                  file.size ?? 0,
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
                aria-label={`Download ${file.filename}`}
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
        ))}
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
