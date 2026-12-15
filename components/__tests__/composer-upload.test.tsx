import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Composer } from "@/components/composer";
import { MAX_UPLOAD_BYTES, UploadError } from "@/lib/upload";

// Task 12: the composer's document upload affordance.
//
// docs/miniapp-api.md §6: uploads are two-step — the file is stored first
// (`POST .../uploads`, field `file`) and the returned `filename` is then sent
// as the `upload` value of the next `messages` call. The composer stays
// presentational (Ruling F2): the picker + pending-file chip are local state,
// while the actual upload and the turn are both **injected** by the parent
// (`onUploadFile` → `lib/upload.ts`; `onSend(text, upload?)` → `useChatStream`).
//
// Design (the "attach, then user sends" seam):
//   1. Paperclip opens a picker whose `accept` excludes images (mirrors the
//      server rule in Review Focus 5; the picker is the client-side mirror).
//   2. On pick the file uploads immediately; a persistent chip shows the stored
//      filename with a remove action.
//   3. The user presses Enter/send to fire `onSend(text, filename)`. Empty text
//      is allowed **while a file is pending** (the server substitutes the
//      standard instruction, §6 "Caption semantics").
//   4. An `unsupported_file_type` response toasts "Images aren't supported" and
//      clears the pending file (do not retry the same file).
//
// `toast` is mocked so no DOM toaster is needed.

vi.mock("@/lib/toast", () => {
  const toast = Object.assign(vi.fn(), {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    message: vi.fn(),
  });
  return { toast };
});

import { toast } from "@/lib/toast";

function makeFile(content: string, name = "notes.txt"): File {
  return new File([content], name, { type: "text/plain" });
}

/** The hidden `<input type="file">` the paperclip opens. */
function fileInput(): HTMLInputElement {
  return screen.getByTestId("file-input") as HTMLInputElement;
}

function renderComposer(
  overrides: Partial<Parameters<typeof Composer>[0]> = {},
) {
  const onSend = vi.fn<(text: string, upload?: string) => void>();
  const onStop = vi.fn();
  const onUploadFile = vi.fn<(file: File) => Promise<{ filename: string }>>(
    async () => ({ filename: "notes.txt" }),
  );
  render(
    <Composer
      onSend={onSend}
      onStop={onStop}
      onUploadFile={onUploadFile}
      {...overrides}
    />,
  );
  return { onSend, onStop, onUploadFile };
}

beforeEach(() => {
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Composer document upload", () => {
  it("uploads a file and sends the upload name together with the typed text", async () => {
    const user = userEvent.setup();
    const { onSend, onUploadFile } = renderComposer();

    await user.upload(fileInput(), makeFile("hello"));

    // The file was uploaded through the injected handler and its stored name is
    // shown as a pending chip.
    expect(onUploadFile).toHaveBeenCalledTimes(1);
    expect(onUploadFile.mock.calls[0][0].name).toBe("notes.txt");
    const chip = await screen.findByTestId("pending-upload");
    expect(chip).toHaveTextContent("notes.txt");

    await user.type(screen.getByRole("textbox"), "summarize this");
    await user.keyboard("{Enter}");

    // The typed text and the stored filename both reach the stream seam.
    expect(onSend).toHaveBeenCalledWith("summarize this", "notes.txt");
  });

  it("allows sending an empty text when a file is pending", async () => {
    const user = userEvent.setup();
    const { onSend } = renderComposer();

    await user.upload(fileInput(), makeFile("hello"));
    await screen.findByTestId("pending-upload");

    // No text typed: the send button is enabled because a file is attached.
    const send = screen.getByRole("button", { name: /send/i });
    expect(send).toBeEnabled();
    await user.click(send);

    // Empty text is allowed — the server substitutes the instruction (§6).
    expect(onSend).toHaveBeenCalledWith("", "notes.txt");
  });

  it("surfaces unsupported_file_type and clears the selection", async () => {
    const user = userEvent.setup();
    const onUploadFile = vi.fn(async () => {
      throw new UploadError("unsupported_file_type", 400);
    });
    const { onSend } = renderComposer({ onUploadFile });

    await user.upload(fileInput(), makeFile("not-really-a-document", "photo.txt"));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Images aren't supported"),
    );
    // The selection is cleared (never retry the same rejected file)…
    expect(screen.queryByTestId("pending-upload")).not.toBeInTheDocument();
    // …and nothing was sent.
    expect(onSend).not.toHaveBeenCalled();
  });

  it("D7: names the upload limit and the wait on too_many_uploads", async () => {
    const user = userEvent.setup();
    const onUploadFile = vi.fn(async () => {
      throw new UploadError("too_many_uploads", 429, undefined, 1);
    });
    renderComposer({ onUploadFile });

    await user.upload(fileInput(), makeFile("hello"));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Too many uploads at once — only 2 can run. Wait 1 second and try again.",
      ),
    );
    expect(screen.queryByTestId("pending-upload")).not.toBeInTheDocument();
  });

  it("toasts a file_too_large failure with the size limit", async () => {
    const user = userEvent.setup();
    const onUploadFile = vi.fn(async () => {
      throw new UploadError("file_too_large", 413);
    });
    renderComposer({ onUploadFile });

    await user.upload(fileInput(), makeFile("huge"));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("That file is over the 20 MB limit"),
    );
    expect(screen.queryByTestId("pending-upload")).not.toBeInTheDocument();
  });

  it("refuses an oversize pick locally with the size and the limit", async () => {
    const user = userEvent.setup();
    const { onUploadFile, onSend } = renderComposer();
    const file = makeFile("anything", "huge.pdf");
    Object.defineProperty(file, "size", {
      value: MAX_UPLOAD_BYTES + 1024 * 1024,
    });

    await user.upload(fileInput(), file);

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "That file is 21.0 MB — the limit is 20 MB.",
      ),
    );
    // The uploader never runs, so no request can start.
    expect(onUploadFile).not.toHaveBeenCalled();
    expect(screen.queryByTestId("pending-upload")).not.toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("names a 403 forbidden as a misconfiguration, not a retry", async () => {
    const user = userEvent.setup();
    const onUploadFile = vi.fn(async () => {
      throw new UploadError("forbidden", 403);
    });
    const { onSend } = renderComposer({ onUploadFile });

    await user.upload(fileInput(), makeFile("hello"));

    // The route refused before it looked at the file (wrong APP_ORIGIN, §3), so
    // the pick cannot succeed on a second try — say what is actually wrong.
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "This app is misconfigured — the request was refused before it was sent. Reopen it from Telegram.",
      ),
    );
    expect(toast.error).not.toHaveBeenCalledWith(
      expect.stringMatching(/try again|couldn't upload/i),
    );
    expect(screen.queryByTestId("pending-upload")).not.toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("answers a 403 banned with the blocked copy, never a retry", async () => {
    const user = userEvent.setup();
    const onUploadFile = vi.fn(async () => {
      throw new UploadError("banned", 403);
    });
    const { onSend } = renderComposer({ onUploadFile });

    await user.upload(fileInput(), makeFile("hello"));

    // docs §3 `banned`: a decision about the account, not about this file. The
    // shell replaces itself with the blocked screen (lib/refusal.ts BLOCKED_COPY);
    // this toast is what the composer can say meanwhile, and a retry line here
    // would promise a second attempt the server will refuse again.
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "This account's access to the bot was removed. Retrying will not help — contact the bot's operator.",
      ),
    );
    expect(toast.error).not.toHaveBeenCalledWith(
      expect.stringMatching(/try again|couldn't upload/i),
    );
    expect(screen.queryByTestId("pending-upload")).not.toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("strips bidi controls from the pending chip but keeps an Arabic name", async () => {
    const user = userEvent.setup();
    const onUploadFile = vi.fn(async (file: File) => ({ filename: file.name }));
    renderComposer({ onUploadFile });

    await user.upload(fileInput(), makeFile("x", "\u202Egpj.txt"));
    let chip = await screen.findByTestId("pending-upload");
    expect(chip).toHaveTextContent("gpj.txt");
    expect(chip.textContent).not.toContain("\u202E");

    await user.click(screen.getByRole("button", { name: /remove file/i }));
    await user.upload(fileInput(), makeFile("x", "تقرير.pdf"));
    chip = await screen.findByTestId("pending-upload");
    // A legitimate right-to-left name is not mangled by the stripper.
    expect(chip).toHaveTextContent("تقرير.pdf");
  });

  it("limits the picker to documents (no image/*)", () => {
    renderComposer();

    const accept = fileInput().getAttribute("accept") ?? "";
    // The server rejects images by content (Review Focus 5); the picker mirrors
    // that rule so the user is not led into a guaranteed failure.
    expect(accept).not.toContain("image/");
    // A bare `*` would re-admit images.
    expect(accept.trim()).not.toBe("*");
    expect(accept).not.toContain("*/*");
    // Common documents are offered.
    expect(accept).toContain(".pdf");
    expect(accept).toContain(".txt");
  });

  it("removes the pending file without sending", async () => {
    const user = userEvent.setup();
    const { onSend } = renderComposer();

    await user.upload(fileInput(), makeFile("hello"));
    await screen.findByTestId("pending-upload");

    await user.click(screen.getByRole("button", { name: /remove file/i }));

    expect(screen.queryByTestId("pending-upload")).not.toBeInTheDocument();
    // With the file gone and no text, sending is blocked again.
    expect(screen.getByRole("button", { name: /send/i })).toBeDisabled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("opens the picker when the paperclip is clicked", async () => {
    const user = userEvent.setup();
    renderComposer();

    const input = fileInput();
    const click = vi.spyOn(input, "click");
    await user.click(screen.getByRole("button", { name: /attach a file/i }));
    expect(click).toHaveBeenCalledTimes(1);
  });

  // Fix round 1 (M1): pressing Enter while a turn is streaming must not discard
  // the pending file. `submit()` is a no-op then (the busy guard drops the
  // send), so clearing the chip would silently lose the user's attachment.
  it("keeps the pending file when Enter is pressed while streaming", async () => {
    const user = userEvent.setup();
    const { onSend } = renderComposer({ streaming: true });

    await user.upload(fileInput(), makeFile("hello"));
    const chip = await screen.findByTestId("pending-upload");

    await user.type(screen.getByRole("textbox"), "hi");
    await user.keyboard("{Enter}");

    // No send happened (streaming), and the attachment is still attached.
    expect(onSend).not.toHaveBeenCalled();
    expect(chip).toBeInTheDocument();
    expect(screen.getByTestId("pending-upload")).toHaveTextContent("notes.txt");
  });

  it("D1: keeps the draft and attachment when the send is rejected", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(() => ({ ok: false as const, code: "invalid_session" }));
    render(
      <Composer
        onSend={onSend}
        onStop={vi.fn()}
        onUploadFile={async () => ({ filename: "notes.txt" })}
      />,
    );

    await user.upload(fileInput(), makeFile("hello"));
    await screen.findByTestId("pending-upload");
    await user.type(screen.getByRole("textbox"), "do not lose me");
    await user.keyboard("{Enter}");

    await waitFor(() =>
      expect(screen.getByTestId("send-error")).toHaveTextContent(
        "Your session expired",
      ),
    );
    // Both the typed text and the stored filename are still here.
    expect(screen.getByRole("textbox")).toHaveValue("do not lose me");
    expect(screen.getByTestId("pending-upload")).toHaveTextContent("notes.txt");
    expect(screen.getByTestId("send-retry")).toBeInTheDocument();
  });
});
