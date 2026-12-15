import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { resetToasts, toast } from "@/lib/toast";
import RootLayout from "@/app/layout";

// The audit's silent-failure defect: every `toast.*` call had no surface,
// because no `<Toaster/>` was mounted anywhere. This pins the mount (exactly
// one), the document language/direction the real chrome is written in, and
// that a toast actually reaches the DOM.
//
// `next/font/google` is a build-time transform, not something vitest can run;
// the font variables are irrelevant to what these tests assert.
// jsdom implements neither `matchMedia` nor `ResizeObserver`; the toast host reads the
// former to pick a mobile/desktop layout.
if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "--font-geist-sans" }),
  IBM_Plex_Sans_Arabic: () => ({ variable: "--font-arabic-sans" }),
}));

const params = Promise.resolve({});

afterEach(() => {
  cleanup();
  resetToasts();
});

describe("root layout", () => {
  it("mounts exactly one toast surface and shows a toast in it", async () => {
    const { baseElement } = render(
      <RootLayout params={params}>
        <div>chat</div>
      </RootLayout>,
    );

    // The toaster renders its surface only once it owns a toast, and portals
    // into the document — so the toast is the observable proof it is mounted.
    toast.error("Images aren't supported");
    await waitFor(() => {
      expect(
        baseElement.querySelectorAll("[data-toast]").length,
      ).toBeGreaterThan(0);
    });
    // Exactly one surface: a second <Toaster/> would duplicate every message.
    expect(
      baseElement.querySelectorAll('[data-testid="toast-host"]'),
    ).toHaveLength(1);
    expect(baseElement.textContent).toContain("Images aren't supported");
  });

  it("declares the language and direction the chrome is actually written in", () => {
    const { container } = render(
      <RootLayout params={params}>
        <div>chat</div>
      </RootLayout>,
    );
    const html = container.ownerDocument.documentElement;
    expect(html).toHaveAttribute("lang", "en");
    expect(html).toHaveAttribute("dir", "ltr");
  });
});
