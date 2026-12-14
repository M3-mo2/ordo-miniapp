import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  TELEGRAM_SDK_INTEGRITY,
  TELEGRAM_SDK_SRC,
} from "@/lib/telegram-sdk";

describe("vendored Telegram SDK", () => {
  it("loads the SDK from this origin, never telegram.org", () => {
    expect(TELEGRAM_SDK_SRC).toBe("/telegram-web-app.js");
    expect(TELEGRAM_SDK_SRC).not.toMatch(/^https?:/);
    expect(TELEGRAM_SDK_SRC).not.toContain("telegram.org");
  });

  it("pins SRI to the exact vendored bytes", () => {
    const bytes = readFileSync(
      join(process.cwd(), "public/telegram-web-app.js"),
    );
    const digest = createHash("sha384").update(bytes).digest("base64");
    expect(TELEGRAM_SDK_INTEGRITY).toBe(`sha384-${digest}`);
  });
});
