export { cn } from "@/lib/cn"

/**
 * Resolves the writing direction of a string from its first strong character.
 *
 * Used to anchor an assistant reply to the start of its own written direction
 * (English → `ltr`/left, Arabic/Hebrew → `rtl`/right). A blank string, or one
 * whose first strong character is Latin, resolves to `"ltr"`.
 *
 * Strong (direction-bearing) ranges matched: Hebrew, Arabic, Syriac, Thaana,
 * NKo, and the Arabic presentation forms. Digits, punctuation, and whitespace
 * are direction-neutral and skipped — including the Arabic-script marks that
 * live inside the Arabic blocks but carry no direction: Arabic-Indic digits
 * (0660–0669, 06F0–06F9), the Arabic punctuation marks (060C, 061B, 061F,
 * 066A–066D), tatweel (0640) and the Arabic number/date signs (0600–0605,
 * 06DD). A reply that opens with `٢٠٢٤` or `،` is not thereby Arabic.
 */
export function detectTextDirection(text: string): "ltr" | "rtl" {
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    // Arabic-script marks that are direction-neutral (see the doc comment).
    if (
      (code >= 0x0600 && code <= 0x0605) ||
      code === 0x060c ||
      code === 0x061b ||
      code === 0x061f ||
      code === 0x0640 ||
      (code >= 0x0660 && code <= 0x066d) ||
      code === 0x06dd ||
      (code >= 0x06f0 && code <= 0x06f9)
    ) {
      continue;
    }
    // Hebrew (0590–05FF), Arabic (0600–06FF), Syriac (0700–074F),
    // Arabic Supplement (0750–077F), Thaana (0780–07BF), NKo (07C0–07FF),
    // Arabic Extended-A (08A0–08FF), Arabic Presentation Forms-B (FE70–FEFF).
    if (
      (code >= 0x0590 && code <= 0x08ff) ||
      (code >= 0xfb1d && code <= 0xfdff) ||
      (code >= 0xfe70 && code <= 0xfeff)
    ) {
      return "rtl";
    }
    // Latin and other strong LTR letters.
    if (/[A-Za-z\u00c0-\u02af\u0370-\u058f]/.test(ch)) {
      return "ltr";
    }
  }
  return "ltr";
}
