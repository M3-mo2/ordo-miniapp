import { describe, expect, it } from "vitest";

import {
  classifySubset,
  fontPreloadUrls,
  parseFontFaces,
  summarizePreloads,
} from "../measure-fonts.mjs";

describe("fontPreloadUrls", () => {
  it("finds literal preload link tags", () => {
    const html =
      '<link rel="preload" as="font" href="/_next/static/media/a-s.p.woff2"/>' +
      '<link rel="preload" as="script" href="/_next/static/chunks/b.js"/>';

    expect(fontPreloadUrls(html)).toEqual([
      "/_next/static/media/a-s.p.woff2",
    ]);
  });

  it("finds React Flight font hints", () => {
    const html =
      ':HL[\\"/_next/static/media/a-s.p.woff2\\",\\"font\\",{' +
      '\\"crossOrigin\\":\\"\\",\\"type\\":\\"font/woff2\\"}]';

    expect(fontPreloadUrls(html)).toEqual([
      "/_next/static/media/a-s.p.woff2",
    ]);
  });

  it("does not double count a font found in both forms", () => {
    const url = "/_next/static/media/a-s.p.woff2";
    const html =
      `<link rel="preload" as="font" href="${url}"/>` +
      `:HL[\\"${url}\\",\\"font\\"]`;

    expect(fontPreloadUrls(html)).toEqual([url]);
  });
});

describe("parseFontFaces", () => {
  it("reads family, weight, file, and unicode range", () => {
    const css =
      "@font-face{font-family:Geist;font-style:normal;font-weight:400;" +
      "font-display:swap;src:url(../media/a.woff2)format(\"woff2\");" +
      "unicode-range:U+??,U+131}";

    expect(parseFontFaces(css)).toEqual([
      {
        file: "a.woff2",
        family: "Geist",
        weight: "400",
        unicodeRange: "U+??,U+131",
      },
    ]);
  });

  it("skips faces without a woff2 source", () => {
    const css =
      "@font-face{font-family:Geist Fallback;src:local(Arial);" +
      "size-adjust:104.76%}";

    expect(parseFontFaces(css)).toEqual([]);
  });
});

describe("classifySubset", () => {
  it("recognises Arabic and Latin unicode ranges", () => {
    expect(classifySubset("U+6??,U+750-77F")).toBe("arabic");
    expect(classifySubset("U+??,U+131")).toBe("latin");
    expect(classifySubset("U+460-52F")).toBe("other");
  });
});

describe("summarizePreloads", () => {
  it("joins preload urls to their font face and size", () => {
    const faces = [
      {
        file: "a.woff2",
        family: "IBM Plex Sans Arabic",
        weight: "400",
        unicodeRange: "U+??,U+131",
      },
    ];

    expect(
      summarizePreloads(
        ["/_next/static/media/a.woff2"],
        faces,
        () => 2048,
      ),
    ).toEqual([
      {
        url: "/_next/static/media/a.woff2",
        file: "a.woff2",
        bytes: 2048,
        family: "IBM Plex Sans Arabic",
        weight: "400",
        subset: "latin",
      },
    ]);
  });

  it("marks missing files instead of throwing", () => {
    const rows = summarizePreloads(
      ["/_next/static/media/missing.woff2"],
      [],
      () => {
        throw new Error("missing");
      },
    );

    expect(rows[0]).toMatchObject({
      bytes: null,
      family: "unknown",
      subset: "unknown",
    });
  });
});
