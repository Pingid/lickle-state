/**
 * @lickle/state/solid
 *
 * SolidJS bindings for `@lickle/state`.
 *
 * {@link useStore} bridges any {@link ReadableAtom} into a Solid accessor, with
 * an optional selector and equality check. {@link useSignal} bridges an
 * auto-tracked `@lickle/state/signal` getter. Both subscribe when called and
 * unsubscribe when the owning component or root is disposed.
 *
 * Supports Solid 1.8+ and 2.x.
 *
 * @example
 * ```tsx
 * import { atom } from '@lickle/state/atom'
 * import { useStore } from '@lickle/state/solid'
 *
 * const count = atom(0)
 *
 * function Counter() {
 *   const n = useStore(count)
 *   return <button onClick={() => count.set(n() + 1)}>{n()}</button>
 * }
 * ```
 */

import { createMemo, createSignal, onCleanup, type Accessor } from 'solid-js'
import { effect, type ReadableSignal } from '../signal/index.ts'
import type { ReadableAtom } from '../atom/index.ts'

// Values are boxed so that function-valued state is never mistaken for a
// derived-signal initialiser (Solid 2) or an updater. `ownedWrite` lets the
// external source write even when it is set from inside a Solid computation;
// Solid 1 ignores the option.
type Box<T> = { v: T }

const boxed = <T>(init: T, eq: (a: T, b: T) => boolean) => {
  const [get, set] = createSignal<Box<T>>({ v: init }, { equals: (a, b) => eq(a.v, b.v), ownedWrite: true } as {
    equals: (a: Box<T>, b: Box<T>) => boolean
  })
  return [() => get().v, (v: T) => void set(() => ({ v }))] as const
}

/**
 * Subscribe to a {@link ReadableAtom} and return a Solid accessor of the
 * selected value.
 *
 * `atom` may also be an accessor returning an atom (e.g. `() => props.atom`);
 * when it yields a different atom the old subscription is released and the
 * new atom is subscribed.
 *
 * `selector` maps the atom's value to the slice you care about. `eq` controls
 * when a new selected value is considered different (default `===`), so
 * dependents only update when the slice actually changes.
 *
 * @example
 * ```tsx
 * // full value
 * const n = useStore(count)
 *
 * // with selector — updates only when the name field changes
 * const name = useStore(userAtom, (u) => u.name)
 *
 * // with custom equality
 * const ids = useStore(listAtom, (l) => l.map((x) => x.id), shallowEqual)
 *
 * // reactive atom source — follows prop changes
 * const value = useStore(() => props.atom)
 * ```
 *
 * @group Hooks
 */
export const useStore = <A, B = A>(
  atom: ReadableAtom<A> | Accessor<ReadableAtom<A>>,
  selector: (value: A) => B = DEFAULT_SELECTOR,
  eq: (a: B, b: B) => boolean = DEFAULT_EQ,
): Accessor<B> => {
  if (typeof atom !== 'function') return subscribe(atom, selector, eq)
  // Re-runs when the accessor yields a new atom; onCleanup drops the previous
  // subscription. createMemo (unlike createEffect) has the same shape in
  // Solid 1 and 2.
  const current = createMemo(() => subscribe(atom(), selector, eq))
  return () => current()()
}

const subscribe = <A, B>(atom: ReadableAtom<A>, selector: (value: A) => B, eq: (a: B, b: B) => boolean) => {
  const [get, set] = boxed(selector(atom.get()), eq)
  onCleanup(atom.sub(() => set(selector(atom.get()))))
  return get
}

const DEFAULT_EQ = (a: any, b: any) => a === b
const DEFAULT_SELECTOR = (value: any) => value

/**
 * Bridge a signal (or any getter reading signals) from `@lickle/state/signal`
 * into a Solid accessor. Dependencies are auto-tracked, so a derived getter
 * like `() => a.get() + b.get()` works without listing its sources.
 *
 * @example
 * ```tsx
 * import { signal, memo } from '@lickle/state/signal'
 * import { useSignal } from '@lickle/state/solid'
 *
 * const count = signal(0)
 * const doubled = memo(() => count.get() * 2)
 *
 * function Counter() {
 *   const n = useSignal(doubled)
 *   return <button onClick={() => count.set((x) => x + 1)}>{n()}</button>
 * }
 * ```
 *
 * @group Hooks
 */
export const useSignal = <T>(source: ReadableSignal<T> | (() => T)): Accessor<T> => {
  const get = typeof source === 'function' ? source : () => source.get()
  // The lickle effect runs synchronously once to seed the value; later runs
  // push into the Solid signal. Seeding avoids a write during component setup.
  let push: ((v: T) => void) | undefined
  let initial!: T
  const stop = effect(() => {
    const v = get()
    if (push) push(v)
    else initial = v
  })
  const [read, write] = boxed(initial, DEFAULT_EQ)
  push = write
  onCleanup(stop)
  return read
}
