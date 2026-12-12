import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachmentLinkUrl, attachmentUrl, downloadAttachment } from "@/lib/download";

// lib/download.ts — the client download helper (docs/miniapp-api.md §8(e)).
//
// The browser calls only the Mini App proxy route, never Ordo directly. A
// failure surfaces as `DownloadError` with the §3 code (`not_found` for a
// vanished/foreign name), so the UI can show a soft note.

const CID = "c_1";

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let anchors: HTMLAnchorElement[];

beforeEach(() => {
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);

  // jsdom has no object-URL implementation; stub it (keeping the URL
  // constructor intact) and capture the anchors the helper injects so we can
  // assert the save name.
  class FakeURL extends URL {}
  FakeURL.createObjectURL = vi.fn(() => "blob:fake");
  FakeURL.revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", FakeURL);

  anchors = [];
  const realCreate = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
    const el = realCreate(tag);
    if (tag === "a") {
      anchors.push(el as HTMLAnchorElement);
      // Never actually navigate in jsdom.
      (el as HTMLAnchorElement).click = vi.fn();
    }
    return el;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.Telegram;
});

describe("attachmentUrl", () => {
  it("builds the encoded proxy path", () => {
    expect(attachmentUrl("c_1", "main.py")).toBe(
      "/api/conversations/c_1/files/main.py",
    );
  });

  it("encodes names with spaces and separators", () => {
    expect(attachmentUrl("c_1", "my report.txt")).toBe(
      "/api/conversations/c_1/files/my%20report.txt",
    );
  });

  it("builds the link-minting path", () => {
    expect(attachmentLinkUrl("c_1", "main.py")).toBe(
      "/api/conversations/c_1/files/main.py/link",
    );
  });
});

describe("downloadAttachment", () => {
  it("fetches the proxy route and saves the blob under the filename", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(new Blob(["hello"]), { status: 200 }),
    );

    await downloadAttachment(CID, "main.py");

    const [url, init] = fetchMock.mock.calls.at(-1) ?? [];
    expect(String(url)).toBe("/api/conversations/c_1/files/main.py");
    expect(init?.credentials).toBe("include");

    expect(anchors).toHaveLength(1);
    expect(anchors[0].download).toBe("main.py");
    expect(anchors[0].href).toContain("blob:fake");
    expect(anchors[0].click).toHaveBeenCalled();
  });

  it("throws DownloadError with the §3 code on a 404", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "not_found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
    );

    await expect(downloadAttachment(CID, "gone.py")).rejects.toMatchObject({
      name: "DownloadError",
      code: "not_found",
      status: 404,
    });
    expect(anchors).toHaveLength(0);
  });

  it("maps a network failure to the generic code", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));

    await expect(downloadAttachment(CID, "main.py")).rejects.toMatchObject({
      name: "DownloadError",
      code: "error",
      status: 0,
    });
    expect(anchors).toHaveLength(0);
  });

  it("uses Telegram's native downloadFile inside the webview", async () => {
    // A Blob + `<a download>` is ignored in the Telegram webview. Telegram
    // fetches the URL itself **without cookies**, so the client probes with the
    // cookie, then mints a signed cookie-less URL and hands that to
    // `downloadFile`.
    const downloadFile = vi.fn((_params, callback?: (ok: boolean) => void) =>
      callback?.(true),
    );
    window.Telegram = {
      WebApp: { initData: "x", downloadFile } as TelegramWebApp,
    };
    fetchMock
      .mockResolvedValueOnce(new Response(new Blob(["hello"]), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ url: "/api/conversations/c_1/files/main.py?t=signed" }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

    await downloadAttachment(CID, "main.py");

    // First the cookie probe, then the link mint (both credentialed)…
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "/api/conversations/c_1/files/main.py",
    );
    const [mintUrl, mintInit] = fetchMock.mock.calls[1];
    expect(String(mintUrl)).toBe("/api/conversations/c_1/files/main.py/link");
    expect(mintInit?.method).toBe("POST");
    expect(mintInit?.credentials).toBe("include");

    // …and Telegram is handed the resolved absolute URL, with the browser-save
    // fallback unused.
    const [params] = downloadFile.mock.calls[0];
    expect(params).toEqual({
      url: "http://localhost:3000/api/conversations/c_1/files/main.py?t=signed",
      file_name: "main.py",
    });
    expect(anchors).toHaveLength(0);
  });

  it("surfaces a probe 404 as a soft error without minting", async () => {
    const downloadFile = vi.fn();
    window.Telegram = {
      WebApp: { initData: "x", downloadFile } as TelegramWebApp,
    };
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "not_found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
    );

    await expect(downloadAttachment(CID, "gone.py")).rejects.toMatchObject({
      code: "not_found",
    });
    expect(downloadFile).not.toHaveBeenCalled();
  });
});
