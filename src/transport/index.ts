/**
 * @lickle/state/transport
 *
 * A minimal duplex channel. Send with `set`, receive with `sub` — the same
 * shape as the rest of the library's primitives, so anything writable and
 * subscribable can act as one.
 *
 * Pair with `@lickle/state/replica` to synchronise atoms across tabs, workers,
 * or frames.
 */

import type { Reactive, Writable } from '../primitives.ts'

/**
 * A duplex channel: sends payloads of type `S`, receives payloads of type `L`.
 * The two differ only when a layer transforms messages in one direction;
 * ordinarily `L` defaults to `S`.
 *
 * @group Types
 */
export interface Transport<S = unknown, L = S>
  extends Writable<[payload: S]>, Reactive<[handler: (payload: L) => void]> {}

/**
 * The subset of `MessagePort` / `Worker` / `BroadcastChannel` / `Window` that
 * {@link fromPort} needs.
 *
 * @group Types
 */
export interface Port {
  postMessage: (message: unknown) => void
  addEventListener: (type: string, listener: (msg: { data: unknown }) => void) => void
  removeEventListener: (type: string, listener: (msg: { data: unknown }) => void) => void
}

/**
 * Adapt any `postMessage`-style {@link Port} into a {@link Transport}. Payloads
 * travel by structured clone, so no codec is required.
 *
 * The payload type defaults to `any`, matching the port it wraps — a
 * `BroadcastChannel` hands back `MessageEvent.data`, which is untyped, and
 * there is no argument for TypeScript to infer a better answer from. Annotate
 * the call to have the wire checked.
 *
 * @example
 * ```ts
 * const acrossTabs = fromPort(new BroadcastChannel('room'))
 * const toWorker = fromPort(new Worker('./worker.js'))
 *
 * // Checked wire type:
 * const typed = fromPort<Msg<number, number>>(new BroadcastChannel('count'))
 * ```
 *
 * @group Transports
 */
export const fromPort = <S = any, L = S>(port: Port): Transport<S, L> => ({
  set: (payload: S) => port.postMessage(payload),
  sub: (handler: (payload: L) => void) => {
    const callback = (event: { data: unknown }) => handler(event.data as L)
    port.addEventListener('message', callback)
    return () => port.removeEventListener('message', callback)
  },
})
