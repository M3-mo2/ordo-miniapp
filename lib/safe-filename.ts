// Server-supplied names are shown verbatim by several components. A bidi
// control character makes `\u202Egpj.exe` render as if it were `exe.jpg` (the
// classic download deception). Strip the control characters wherever a name is
// displayed or written into a `download` attribute; the original name is still
// what the files route addresses, so an existing file keeps working.
//
// Ranges covered: the bidi embedding/override controls U+202A–U+202E, the
// isolates U+2066–U+2069, and the marks U+200E/U+200F.

const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/g;

export function sanitizeFileName(name: string): string {
  return name.replace(BIDI_CONTROLS, "");
}
