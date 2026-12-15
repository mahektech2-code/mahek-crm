import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { initialState } from "./initial";
import type { State } from "../model";

/**
 * THE APP'S ONE STORE. Every screen reads it and every action writes it, so a
 * label read by the scanner, a reply from the office and a tap all change the
 * same state and only the screens drawing what changed draw again.
 *
 * `get` and `set` are for the logic modules; a screen uses `useApp`.
 */
export const useStore = create<State>(() => initialState());

export const get = (): State => useStore.getState();

type Patch = Partial<State> | null;

/** Merge a patch, or what a function of the current state returns. `then` runs once it is in. */
export function set(patch: Patch | ((s: State) => Patch), then?: () => void): void {
  const p = typeof patch === "function" ? patch(get()) : patch;
  if (p) useStore.setState(p);
  then?.();
}

/** Read part of the state in a screen: `const { net, queue } = useApp((s) => ({ net: s.net, queue: s.queue }))`. */
export function useApp<T>(pick: (s: State) => T): T {
  return useStore(useShallow(pick));
}
