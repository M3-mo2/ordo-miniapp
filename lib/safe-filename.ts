// Server-supplied names are shown verbatim by several components. A bidi
// control character makes `\u202Egpj.exe` render as if it were `exe.jpg` (the
// classic download deception). Strip the control characters wherever a name is
// displayed or written into a `download` attribute; the original name is still
// what the files route addresses, so an existing file keeps working.
//
// The strip set is the same character class the upload rule refuses
// (`BIDI_OR_FORMAT` in `lib/filename.ts`), so display and admission cannot
// drift: if the server denies U+061C/U+FEFF, the UI must not render them.

import { BIDI_OR_FORMAT } from "@/lib/filename";

const BIDI_CONTROLS = new RegExp(BIDI_OR_FORMAT.source, "gu");

export function sanitizeFileName(name: string): string {
  return name.replace(BIDI_CONTROLS, "");
}
