"use client";

// A tiny "load after the shell" wrapper for components that are not on the
// first paint path. It is the same idea as the Markdown renderer's loader
// (`components/ai-elements/message.tsx`): a module-level cache + a
// `useSyncExternalStore` subscription, so every instance shares one promise
// and one component identity.
//
// The exported `preload()` is what tests await before rendering, so they can
// still assert synchronously on the real component instead of racing its first
// chunk. Production never calls it directly; the wrapper starts the download
// on mount.

import {
  useEffect,
  useSyncExternalStore,
  type ComponentType,
} from "react";

export type LazyWidget<P extends object> = {
  Component: ComponentType<P>;
  preload: () => Promise<void>;
};

export function createLazyWidget<M, P extends object>(
  loader: () => Promise<M>,
  pick: (module: M) => ComponentType<P>,
): LazyWidget<P> {
  let Loaded: ComponentType<P> | null = null;
  let promise: Promise<void> | null = null;
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of listeners) listener();
  }

  function preload(): Promise<void> {
    if (Loaded) return Promise.resolve();
    promise ??= loader()
      .then((module) => {
        Loaded = pick(module);
        notify();
      })
      .catch((error: unknown) => {
        promise = null;
        throw error;
      });
    return promise;
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function getLoaded(): ComponentType<P> | null {
    return Loaded;
  }

  function Component(props: P) {
    const Resolved = useSyncExternalStore(subscribe, getLoaded, () => null);
    useEffect(() => {
      void preload().catch(() => {
        // A missing optional card must not take the thread down.
      });
    }, []);
    if (!Resolved) return null;
    return <Resolved {...props} />;
  }

  return { Component, preload };
}
