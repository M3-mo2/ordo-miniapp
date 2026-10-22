export { cn } from "cn"

/**
 * Resolves the writing direction of a string from its first strong character.
 *
 * Used to anchor an assistant reply to the start of its own written direction
 * (English → `ltr`/left, Arabic/Hebrew → `rtl`/right). A blank string, or one
 * whose first strong character is Latin, resolves to `"ltr"`.
 *
 * Strong (direction-bearing) ranges matched: Hebrew, Arabic, Syriac, Thaana,
 * NKo, and the Arabic presentation forms. Digits, punctuation, and whitespace
 * are direction-neutral and skipped.
 */
export function detectTextDirection(text: string): "ltr" | "rtl" {
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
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
