import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AttachmentList } from "@/components/attachment-list";
import { DownloadError, downloadAttachment } from "@/lib/download";
import type { Attachment } from "@/lib/types";

// components/attachment-list.tsx — the download list under a finished reply
// (docs/miniapp-api.md §8(e)). It renders one row per `attachment` frame with
// the name, size and a download action; the action is mocked here so the
// component's wiring (cid + filename, busy state, soft failure) is pinned.

vi.mock("@/lib/download", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/download")>();
  return {
    ...actual,
    downloadAttachment: vi.fn(),
  };
});

const mockedDownload = vi.mocked(downloadAttachment);

const FILE: Attachment = { filename: "main.py", size: 812, zipped: false, count: 1 };
const BUNDLE: Attachment = {
  filename: "files-a1b2c3.zip",
  size: 12288,
  zipped: true,
  count: 3,
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

beforeEach(() => {
  mockedDownload.mockResolvedValue(undefined);
});

describe("AttachmentList", () => {
  it("renders nothing for an empty list", () => {
    const { container } = render(
      <AttachmentList cid="c1" attachments={[]} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("shows one row per file with its name and size", () => {
    render(<AttachmentList cid="c1" attachments={[FILE]} />);

    const rows = screen.getAllByTestId("attachment-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("main.py");
    expect(rows[0]).toHaveTextContent("812 B");
  });

  it("labels a bundle with its file count", () => {
    render(<AttachmentList cid="c1" attachments={[BUNDLE]} />);

    const row = screen.getByTestId("attachment-row");
    expect(row).toHaveTextContent("files-a1b2c3.zip");
    expect(row).toHaveTextContent("12 KB · 3 files");
  });


  it("strips bidi controls from the name, download attribute and aria-label, but keeps Arabic", () => {
    const spoofed: Attachment = {
      filename: "\u202Egpj.txt",
      size: 10,
      zipped: false,
      count: 1,
    };
    const arabic: Attachment = {
      filename: "تقرير.pdf",
      size: 10,
      zipped: false,
      count: 1,
    };
    render(<AttachmentList cid="c1" attachments={[spoofed, arabic]} />);

    const links = screen.getAllByTestId("attachment-link");
    const link = links[0];
    expect(link).toHaveTextContent("gpj.txt");
    expect(link.textContent).not.toContain("\u202E");
    expect(link).toHaveAttribute("download", "gpj.txt");
    expect(link).toHaveAttribute("title", "gpj.txt");
    // The route still addresses the server's real (encoded) name.
    expect(link.getAttribute("href")).toBe(
      "/api/conversations/c1/files/%E2%80%AEgpj.txt",
    );
    expect(
      screen.getByRole("button", { name: "Download gpj.txt" }),
    ).toBeInTheDocument();

    // A normal right-to-left name survives both the visible text and the
    // `download` attribute + accessible name.
    expect(links[1]).toHaveTextContent("تقرير.pdf");
    expect(links[1]).toHaveAttribute("download", "تقرير.pdf");
    expect(
      screen.getByRole("button", { name: "Download تقرير.pdf" }),
    ).toBeInTheDocument();
  });

  it("downloads the tapped file through the proxy with the cid", async () => {
    const user = userEvent.setup();
    render(<AttachmentList cid="c_9" attachments={[FILE]} />);

    await user.click(screen.getByRole("button", { name: "Download main.py" }));

    await waitFor(() =>
      expect(mockedDownload).toHaveBeenCalledWith("c_9", "main.py"),
    );
  });

  it("shows a soft note when the file is gone (404 not_found)", async () => {
    mockedDownload.mockRejectedValueOnce(new DownloadError("not_found", 404));
    const user = userEvent.setup();
    render(<AttachmentList cid="c1" attachments={[FILE]} />);

    await user.click(screen.getByRole("button", { name: "Download main.py" }));

    expect(
      await screen.findByText("That file is no longer available."),
    ).toBeInTheDocument();
    // The row stays; it is a soft failure, not a hard error.
    expect(screen.getByTestId("attachment-row")).toBeInTheDocument();
  });

  it("shows a generic note for any other failure", async () => {
    mockedDownload.mockRejectedValueOnce(new Error("boom"));
    const user = userEvent.setup();
    render(<AttachmentList cid="c1" attachments={[FILE]} />);

    await user.click(screen.getByRole("button", { name: "Download main.py" }));

    expect(
      await screen.findByText("Couldn't download the file. Try again."),
    ).toBeInTheDocument();
  });

  it("names the list for assistive tech", () => {
    render(<AttachmentList cid="c1" attachments={[FILE, BUNDLE]} />);

    expect(
      screen.getByRole("list", { name: "Files from this answer" }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });
});
