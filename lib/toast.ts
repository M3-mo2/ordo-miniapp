// lib/toast.ts — the app's toast store (tiny, dependency-free).
//
// The audit's defect was that every `toast.*` call was invisible because no
// toast surface was mounted. Mounting the old `<Toaster/>` fixed the silence
// but cost 6–12 KB gzip on a route that was already at its 200 KB first-load
// ceiling (that library's core itself was ~10 KB of the old bundle), so the app now
// owns the surface: a module-level queue plus `components/toast-host.tsx`.
//
// The API mirrors the three calls the app makes (`toast(message)`,
// `toast.error`, `toast.info`) and keeps `success`/`warning` for parity. A
// toast lives 6 s and at most three are shown; dismissing is explicit.

export type ToastKind = "error" | "success" | "info" | "warning";

export type ToastItem = {
  id: number;
  message: string;
  kind: ToastKind;
};

/** How long a toast stays up before it dismisses itself. */
export const TOAST_LIFETIME_MS = 6000;
/** How many toasts may stack at once (newest last). */
const MAX_TOASTS = 3;

let items: readonly ToastItem[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function push(kind: ToastKind, message: string): number {
  const id = nextId++;
  items = [...items, { id, message, kind }].slice(-MAX_TOASTS);
  emit();
  setTimeout(() => dismiss(id), TOAST_LIFETIME_MS);
  return id;
}

/** Removes one toast (its timer, or the dismiss button). */
export function dismiss(id: number): void {
  const next = items.filter((item) => item.id !== id);
  if (next.length === items.length) return;
  items = next;
  emit();
}

export function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getToasts(): readonly ToastItem[] {
  return items;
}

const EMPTY_TOASTS: readonly ToastItem[] = [];
/** Server/initial snapshot (no toasts before a user action). */
export function getServerToasts(): readonly ToastItem[] {
  return EMPTY_TOASTS;
}

type ToastFn = ((message: string) => number) & {
  error: (message: string) => number;
  success: (message: string) => number;
  info: (message: string) => number;
  warning: (message: string) => number;
  dismiss: (id: number) => void;
};

/**
 * `toast(message)` is informational; the four typed calls set the kind that
 * chooses the icon and the live-region politeness.
 */
export const toast: ToastFn = Object.assign(
  (message: string) => push("info", message),
  {
    error: (message: string) => push("error", message),
    success: (message: string) => push("success", message),
    info: (message: string) => push("info", message),
    warning: (message: string) => push("warning", message),
    dismiss,
  },
);

/** Test-only: clears the queue between cases. */
export function resetToasts(): void {
  items = EMPTY_TOASTS;
  emit();
}
