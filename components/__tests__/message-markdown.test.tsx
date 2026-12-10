import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  MessageResponse,
  preloadMarkdownRenderer,
} from "@/components/ai-elements/message";

// The markdown security story rests on Streamdown's DEFAULTS (hast-util-sanitize
// for `src`/`href`, linkSafety on) plus our own `components` override in
// components/ai-elements/message.tsx:48. streamdown is pinned exact (2.7.1) and
// dependabot now ignores its minor and major bumps on purpose: a minor release
// from this library is a security change even when semver says otherwise, and
// the 2.8.x bump (it stops overriding clobberPrefix="", so hast-util-sanitize's
// `user-content-` applies, plus logical CSS properties) is a
// deliberate ticket with a render pass, not a drive-by.
//
// These tests pin the OUTCOME, not the library's internals: a reply that writes a
// javascript:/data: image or link must produce no <img>, no anchor with that
// href, and nothing that executes. If a bump flips a default, this goes red.
//
// Every document pairs the hostile value with a safe https image on purpose: the
// safe image is the render barrier, so "no <img> for the hostile one" cannot pass
// just because nothing rendered yet.

// vitest.config.ts does not set `globals: true`, so @testing-library/react
// never registers its automatic cleanup (it only self-installs when a global
// afterEach exists). Every rendered tree would otherwise stay attached to
// document.body for the rest of this file.
afterEach(() => cleanup());

// These pin the security outcome of the real renderer, so wait for the lazy
// Markdown chunk once instead of making every case race the first download.
beforeAll(async () => {
  await preloadMarkdownRenderer();
});

const GOOD = "https://cdn.example.test/a.png";
const GOOD_IMG = `![ok](${GOOD})`;
const BAD_IMG = "![x](javascript:alert(1))";
const DATA_IMG = "![x](data:image/svg+xml;base64,PHN2Zy8+)";
const BAD_LINK = "[click](javascript:alert(1))";
const GOOD_LINK = "https://example.test/docs";

/** Any attribute anywhere in the tree that carries a script-bearing scheme. */
function scriptBearingAttributes(container: HTMLElement): string[] {
  const hits: string[] = [];
  for (const el of Array.from(container.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      if (/^\s*(javascript|data|vbscript|blob)\s*:/i.test(attr.value)) {
        hits.push(`${el.tagName.toLowerCase()}[${attr.name}]=${attr.value.slice(0, 40)}`);
      }
    }
  }
  return hits;
}

async function renderWithBarrier(markdown: string) {
  const view = render(<MessageResponse>{markdown}</MessageResponse>);
  await waitFor(() =>
    expect(view.container.querySelector(`img[src="${GOOD}"]`)).not.toBeNull(),
  );
  return view;
}

describe("markdown images", () => {
  it("renders an https image with lazy loading and no referrer", async () => {
    const { container } = await renderWithBarrier(GOOD_IMG);

    const img = container.querySelector(`img[src="${GOOD}"]`);
    expect(img?.getAttribute("loading")).toBe("lazy");
    expect(img?.getAttribute("decoding")).toBe("async");
    expect(img?.getAttribute("referrerpolicy")).toBe("no-referrer");
  });

  it("drops a javascript: image while the safe one still renders", async () => {
    const { container } = await renderWithBarrier(`${GOOD_IMG}\n\n${BAD_IMG}`);

    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(scriptBearingAttributes(container)).toEqual([]);
  });

  it("drops a data: image while the safe one still renders", async () => {
    const { container } = await renderWithBarrier(`${GOOD_IMG}\n\n${DATA_IMG}`);

    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(scriptBearingAttributes(container)).toEqual([]);
    expect(container.querySelector(`img:not([src="${GOOD}"])`)).toBeNull();
  });
});

describe("markdown links", () => {
  it("never emits an anchor carrying a javascript: href", async () => {
    const { container } = await renderWithBarrier(`${GOOD_IMG}\n\n${BAD_LINK}`);

    expect(container.querySelectorAll('a[href^="javascript:"]')).toHaveLength(0);
    expect(scriptBearingAttributes(container)).toEqual([]);
  });
});

describe("link safety", () => {
  it("renders an https link as a confirm button, never a live anchor", async () => {
    // The canary for `linkSafety: { enabled: true }`. Nothing else here covers
    // it: with the default off, sanitize still strips a javascript: scheme at
    // the HAST layer, so the hostile-link case above passes either way and the
    // barrier image renders regardless. This is the only assertion that goes
    // red if a minor bump turns linkSafety off, which would make every reply
    // link navigate on a single tap.
    const { container } = await renderWithBarrier(`${GOOD_IMG}\n\n[ok](${GOOD_LINK})`);

    const buttons = container.querySelectorAll('button[data-streamdown="link"]');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toContain("ok");
    // linkSafety off renders `<a href>` instead: the failure this test exists
    // to catch.
    expect(container.querySelector(`a[href="${GOOD_LINK}"]`)).toBeNull();
    expect(container.querySelectorAll("a")).toHaveLength(0);
  });
});

describe("the override cannot be dropped by a caller", () => {
  it("a caller-supplied img component is overridden, not merged", async () => {
    const Caller = () => <span>caller-img-renderer</span>;
    const { container } = render(
      // `components` is deliberately spread before our override in MessageResponse:
      // a future caller must not be able to remove the hardening silently.
      <MessageResponse components={{ img: Caller }}>{GOOD_IMG}</MessageResponse>,
    );
    await waitFor(() =>
      expect(container.querySelector(`img[src="${GOOD}"]`)).not.toBeNull(),
    );

    expect(container.textContent).not.toContain("caller-img-renderer");
  });
});
