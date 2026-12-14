import { describe, expect, it } from "vitest";
import { detectTextDirection } from "@/lib/utils";

// The assistant message alignment fix: an assistant reply is anchored to the
// start of its own written direction, resolved from the first strong character
// (English → ltr/left, Arabic → rtl/right). A bare `dir="auto"` on the wrapper
// cannot do this because its content is a nested block, so the direction is
// resolved from the message text instead.

describe("detectTextDirection", () => {
  it("resolves English and other Latin text to ltr", () => {
    expect(detectTextDirection("Ok.")).toBe("ltr");
    expect(detectTextDirection("Hello, world")).toBe("ltr");
    expect(detectTextDirection("Ünïcödé")).toBe("ltr");
  });

  it("resolves Arabic text to rtl", () => {
    expect(detectTextDirection("حسنا")).toBe("rtl");
    expect(
      detectTextDirection(
        "أوردر مساعد محادثة يمكنه مساعدتك في كتابة الأكواد البرمجية.",
      ),
    ).toBe("rtl");
  });

  it("resolves Hebrew text to rtl", () => {
    expect(detectTextDirection("שלום")).toBe("rtl");
  });

  it("skips leading digits, punctuation, and whitespace (neutral)", () => {
    // "1. " and "«" are direction-neutral; the first strong char is Arabic.
    expect(detectTextDirection("1. مرحبا")).toBe("rtl");
    expect(detectTextDirection("«مرحبا»")).toBe("rtl");
    // …and the first strong char is Latin here.
    expect(detectTextDirection("42 apples")).toBe("ltr");
  });

  it("uses the first strong character when directions are mixed", () => {
    expect(detectTextDirection("hello مرحبا")).toBe("ltr");
    expect(detectTextDirection("مرحبا hello")).toBe("rtl");
  });

  it("does not treat Arabic-Indic digits or Arabic punctuation as strong RTL", () => {
    // U+0660–0669 were inside the matched block, so a reply opening with a
    // number in Arabic-Indic digits anchored the whole bubble RTL.
    expect(detectTextDirection("٢٠٢٤ was a year")).toBe("ltr");
    expect(detectTextDirection("٢٠٢٤ كان عاماً")).toBe("rtl");
    // U+060C / 061B / 061F / 0640 / 06DD are neutral too.
    expect(detectTextDirection("، hello")).toBe("ltr");
    expect(detectTextDirection("؟ hello")).toBe("ltr");
    expect(detectTextDirection("ـــ hello")).toBe("ltr");
    // A real Arabic letter still resolves RTL.
    expect(detectTextDirection("مرحبا 2024")).toBe("rtl");
  });

  it("defaults to ltr for empty or neutral-only content", () => {
    expect(detectTextDirection("")).toBe("ltr");
    expect(detectTextDirection("   ")).toBe("ltr");
    expect(detectTextDirection("123 ...")).toBe("ltr");
  });
});
