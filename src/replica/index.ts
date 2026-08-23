/**
 * @lickle/state/replica
 *
 * Remote synchronisation. A {@link Replica} is the small surface a reactive
 * primitive exposes to be replicated: observe local mutations, apply remote
 * ones, and capture/restore the whole thing for catch-up. {@link replicate}
 * drives that surface over a {@link Transport}.
 *
 * The split between an *update* type `U` and a *snapshot* type `S` is what
 * lets different primitives replicate at their natural granularity: a plain
 * {@link atom} has nothing finer than its whole value, so `U = S = T`, while a
 * {@link keyed} atom ships one changed key at a time and keeps the full record
 * for `S`.
 *
 * @example
 * ```ts
 * import { keyed } from '@lickle/state/atom'
 * import { fromPort } from '@lickle/state/transport'
 * import { replicate, keyedReplica } from '@lickle/state/replica'
 *
 * const cursors = keyed<Record<string, { x: number; y: number }>>()
 * const stop = replicate(keyedReplica(cursors), fromPort(new BroadcastChannel('room')))
 *
 * cursors.set('alice', { x: 1, y: 2 }) // broadcasts one key, not the whole record
 * ```
 */

import type { TypeMap } from '../primitives.ts'
import type { Transport } from '../transport/index.ts'
import type { Atom, KeyedAtom } from '../atom/index.ts'

/**
 * The surface a reactive primitive must expose to be replicated.
 *
 * `U` is one incremental update; `S` is a full snapshot. They differ whenever a
 * primitive can describe a partial change — see {@link keyedReplica}.
 *
 * @group Types
 */
export interface Replica<U, S = U> {
  /** Observe local mutations as wire-shaped ops. Returns an unsubscribe function. */
  ops: (handler: (op: U) => void) => () => void
  /** Apply one op received from a peer. */
  apply: (op: U) => void
  /** Capture the entire state, for catch-up. */
  snapshot: () => S
  /**
   * Reconcile against a peer's snapshot.
   *
   * A restore is applied under the echo guard, so nothing it writes is
   * broadcast. Return any ops the peer still needs — a merging replica uses
   * this to publish the local values it decided to keep. Return nothing when
   * the snapshot is adopted wholesale.
   */
  restore: (snapshot: S) => U[] | void
}

/**
 * The wire protocol. Structured-clone safe, so `BroadcastChannel`, `Worker`,
 * and `MessagePort` transports need no codec; JSON-safe too, provided `U` and
 * `S` are.
 *
 * A `req` without `to` is a broadcast — any peer may answer.
 *
 * @group Types
 */
export type Msg<U, S> =
  | { t: 'op'; from: string; v: number; op: U }
  | { t: 'req'; from: string; to?: string }
  | { t: 'snap'; from: string; v: number; s: S }

/**
 * Bind a {@link Replica} to a {@link Transport}. Returns a dispose function.
 *
 * Local mutations broadcast as `op` messages carrying a monotonic per-peer
 * version. A receiver that sees a version gap has missed messages, so it asks
 * that peer for a snapshot instead of applying an update onto stale state. On
 * start, a broadcast `req` pulls current state from whoever is already there.
 *
 * The transport is assumed multicast and may echo — messages from `id` are
 * ignored. Applying a remote change still notifies local subscribers (React
 * bindings, effects); it just doesn't bounce back onto the wire.
 *
 * How conflicts resolve is the {@link Replica}'s business, not the engine's.
 * {@link atomReplica} and {@link keyedReplica} settle by arrival order, and a
 * peer joining a group that already has state adopts that snapshot wholesale —
 * so seed local state *after* calling `replicate`, not before, if it should be
 * broadcast. {@link lwwAtomReplica} and {@link lwwKeyedReplica} instead stamp
 * every write and merge on join, which is what you want across a network.
 *
 * Replication is active immediately. Wrap with {@link onMount} to defer it
 * until the atom has its first subscriber:
 * `onMount(cursors, () => replicate(keyedReplica(cursors), transport))`.
 *
 * @group Replication
 */
export const replicate = <U, S>(
  replica: Replica<U, S>,
  // The replica comes first so `U`/`S` are fixed from it before this argument
  // is checked. Reversed, a bare `fromPort(new BroadcastChannel(...))` here is
  // resolved against unfixed type parameters and pins the wire type to `never`.
  transport: Transport<Msg<U, S>>,
  id: string = Math.random().toString(36).slice(2),
): (() => void) => {
  /** Last version accepted from each peer — gaps mean we missed something. */
  const peers = new Map<string, number>()
  /** Peers we've asked for a snapshot and are waiting on. */
  const pending = new Set<string>()
  let version = 0
  /** True until our opening broadcast `req` is answered, or we write locally. */
  let joining = true
  let remote = false

  const fromRemote = <R>(fn: () => R): R => {
    remote = true
    try {
      return fn()
    } finally {
      remote = false
    }
  }

  const broadcast = (op: U) => transport.set({ t: 'op', from: id, v: ++version, op })

  const offLocal = replica.ops((op) => {
    if (remote) return
    joining = false
    broadcast(op)
  })

  const offWire = transport.sub((m) => {
    if (m.from === id) return // self-echo

    if (m.t === 'req') {
      if (m.to && m.to !== id) return
      return transport.set({ t: 'snap', from: id, v: version, s: replica.snapshot() })
    }

    if (m.t === 'snap') {
      // Accept a snapshot we asked for, or the first answer to our opening
      // broadcast. Anything else is a response to some other peer's request.
      if (!pending.delete(m.from) && !joining) return
      joining = false
      peers.set(m.from, m.v)
      // A merging replica keeps some local values; those never reached the
      // wire during the restore, so publish them now.
      const outstanding = fromRemote(() => replica.restore(m.s))
      if (outstanding) for (const op of outstanding) broadcast(op)
      return
    }

    const last = peers.get(m.from) ?? 0
    if (m.v <= last) return // duplicate or replay
    if (m.v !== last + 1) {
      // Gap: ops were lost, so applying this one would leave us inconsistent.
      pending.add(m.from)
      return transport.set({ t: 'req', from: id, to: m.from })
    }
    peers.set(m.from, m.v)
    joining = false
    fromRemote(() => replica.apply(m.op))
  })

  transport.set({ t: 'req', from: id })

  return () => {
    offLocal()
    offWire()
  }
}

// ---- adapters ----

/**
 * Replicate an {@link Atom}. An atom has no granularity finer than its value,
 * so every change ships the whole thing and updates and snapshots coincide.
 *
 * @example
 * ```ts
 * const count = atom(0)
 * replicate(atomReplica(count), fromPort(new BroadcastChannel('count')))
 * ```
 *
 * @group Replication
 */
export const atomReplica = <T>(a: Atom<T>): Replica<T, T> => ({
  ops: (handler) => a.sub(() => handler(a.get())),
  apply: (value) => a.set(value),
  snapshot: () => a.get(),
  restore: (value) => a.set(value),
})

/**
 * One key's change on the wire: `[key]` is a delete, `[key, value]` is a set.
 * Tuple length carries the tag so no `undefined` has to survive serialisation.
 *
 * @group Types
 */
export type KeyOp<T extends TypeMap> = { [K in keyof T]: [K] | [K, T[K]] }[keyof T]

/**
 * Replicate a {@link KeyedAtom}, one changed key per message. A keyed atom's
 * global subscriber already reports `(key, value)` — that pair *is* the delta,
 * so partial replication needs no extra bookkeeping.
 *
 * `restore` diffs against the current contents, deleting keys the snapshot
 * omits, so peers converge on exactly the sender's state.
 *
 * @example
 * ```ts
 * const cursors = keyed<Record<string, Point>>()
 * replicate(keyedReplica(cursors), fromPort(new BroadcastChannel('room')))
 * cursors.set('alice', { x: 1, y: 2 }) // → { t: 'op', op: ['alice', { x: 1, y: 2 }] }
 * ```
 *
 * @group Replication
 */
export const keyedReplica = <T extends TypeMap>(k: KeyedAtom<T>): Replica<KeyOp<T>, Partial<T>> => ({
  ops: (handler) => k.sub((key, value) => handler((value === undefined ? [key] : [key, value]) as KeyOp<T>)),
  apply: (op) => (op.length === 1 ? k.delete(op[0]) : k.set(op[0], op[1] as T[keyof T])),
  snapshot: () => k.snapshot(),
  restore: (s) => {
    for (const key of Object.keys(k.snapshot())) if (!(key in s)) k.delete(key)
    for (const key of Object.keys(s)) k.set(key, s[key] as T[keyof T])
  },
})

// ---- last-writer-wins adapters ----

/**
 * "Present locally but never stamped by this replica" — beats a key no peer has
 * heard of, loses to any genuine timestamped write. Keeps state that predates
 * replication (rehydrated from storage, say) shareable without letting it
 * outrank a real edit.
 */
const UNSTAMPED = 0

/**
 * A timestamped value. `ts` is milliseconds from the adapter's clock.
 *
 * @group Types
 */
export interface Stamped<T> {
  value: T
  ts: number
}

/**
 * Replicate an {@link Atom} with last-writer-wins conflict resolution, for use
 * across a network where two clients can write concurrently and neither sees
 * the other's message first.
 *
 * Every local write carries a timestamp; a remote write is applied only if it
 * is at least as recent as the last one accepted for this atom. On join, the
 * newer of the two sides wins, and if that's the local one it is broadcast
 * rather than silently dropped — so an atom edited while disconnected survives
 * reconnection.
 *
 * A local write is always stamped strictly newer than anything the replica has
 * seen, even under clock skew. The mutation has already happened by the time
 * the adapter observes it, so a timestamp that lost would leave this peer
 * permanently out of step with the group.
 *
 * Pass `now` to supply a different clock — a server-corrected one, or a
 * deterministic counter in tests.
 *
 * @example
 * ```ts
 * const doc = atom('')
 * replicate(lwwAtomReplica(doc), socketTransport)
 * ```
 *
 * @group Replication
 */
export const lwwAtomReplica = <T>(a: Atom<T>, now: () => number = Date.now): Replica<Stamped<T>, Stamped<T>> => {
  let stamp = UNSTAMPED
  let applying = false

  const write = (op: Stamped<T>) => {
    stamp = op.ts
    applying = true
    try {
      a.set(op.value)
    } finally {
      applying = false
    }
  }

  return {
    ops: (handler) =>
      a.sub(() => {
        if (applying) return
        stamp = Math.max(now(), stamp + 1)
        handler({ value: a.get(), ts: stamp })
      }),
    apply: (op) => {
      if (op.ts < stamp) return // stale — our value already wins
      write(op)
    },
    snapshot: () => ({ value: a.get(), ts: stamp }),
    restore: (snap) => {
      if (snap.ts >= stamp) return write(snap)
      // Ours is newer: keep it, and hand it back so the peer catches up.
      return [{ value: a.get(), ts: stamp }]
    },
  }
}

/**
 * One key's timestamped change: `[key, ts]` is a delete, `[key, ts, value]` is
 * a set. As with {@link KeyOp}, tuple length carries the tag.
 *
 * @group Types
 */
export type LwwKeyOp<T extends TypeMap> = { [K in keyof T]: [K, number] | [K, number, T[K]] }[keyof T]

/**
 * A {@link lwwKeyedReplica} snapshot: the live entries plus every key's write
 * time. `stamps` outlives `values` — a deleted key keeps its timestamp as a
 * tombstone, so a peer holding an older set for that key won't resurrect it.
 *
 * @group Types
 */
export interface LwwKeyedSnapshot<T extends TypeMap> {
  values: Partial<T>
  stamps: Partial<Record<keyof T, number>>
}

/**
 * Replicate a {@link KeyedAtom} with per-key last-writer-wins, for use across a
 * network. Conflicts are resolved one key at a time, so two clients editing
 * different keys never contend at all.
 *
 * On join, the two sides merge key by key: newer remote keys are adopted, newer
 * local keys are kept *and* broadcast. Offline edits survive reconnection, and
 * deletes leave tombstones so a peer that missed one can't bring the key back.
 *
 * As with {@link lwwAtomReplica}, local writes are stamped strictly newer than
 * anything already seen for that key, and `now` is injectable.
 *
 * @example
 * ```ts
 * const cursors = keyed<Record<string, Point>>()
 * replicate(lwwKeyedReplica(cursors), socketTransport)
 * cursors.set('alice', { x: 1, y: 2 }) // → op: ['alice', 1740000000000, { x: 1, y: 2 }]
 * ```
 *
 * @group Replication
 */
export const lwwKeyedReplica = <T extends TypeMap>(
  k: KeyedAtom<T>,
  now: () => number = Date.now,
): Replica<LwwKeyOp<T>, LwwKeyedSnapshot<T>> => {
  const stamps = new Map<keyof T, number>()
  let applying = false

  const stampOf = (key: keyof T, present: boolean) => stamps.get(key) ?? (present ? UNSTAMPED : -Infinity)

  const write = (key: keyof T, ts: number, value: T[keyof T] | undefined, isSet: boolean) => {
    stamps.set(key, ts)
    applying = true
    try {
      if (isSet) k.set(key, value as T[keyof T])
      else k.delete(key)
    } finally {
      applying = false
    }
  }

  const op = (key: keyof T, ts: number, value: T[keyof T] | undefined, isSet: boolean) =>
    (isSet ? [key, ts, value] : [key, ts]) as LwwKeyOp<T>

  return {
    ops: (handler) =>
      k.sub((key, value) => {
        if (applying) return
        const ts = Math.max(now(), stampOf(key, true) + 1)
        stamps.set(key, ts)
        handler(op(key, ts, value, value !== undefined))
      }),

    apply: (incoming) => {
      const [key, ts] = incoming
      if (ts < stampOf(key, key in k.snapshot())) return // stale
      write(key, ts, incoming[2] as T[keyof T] | undefined, incoming.length === 3)
    },

    snapshot: () => ({
      values: k.snapshot(),
      stamps: Object.fromEntries(stamps) as Partial<Record<keyof T, number>>,
    }),

    restore: ({ values, stamps: theirs }) => {
      const local = k.snapshot()
      const outstanding: LwwKeyOp<T>[] = []
      // Union of both sides — a key either peer knows about needs arbitrating,
      // including ones present only as a tombstone.
      const keys = new Set<keyof T>([...Object.keys(local), ...Object.keys(values), ...Object.keys(theirs)])

      for (const key of keys) {
        const mine = stampOf(key, key in local)
        const theirTs = theirs[key] ?? (key in values ? UNSTAMPED : -Infinity)

        if (theirTs >= mine) {
          // Ties go to the group, so two unstamped peers converge instead of
          // each keeping its own value.
          if (theirTs === -Infinity) continue
          write(key, theirTs, values[key] as T[keyof T] | undefined, key in values)
        } else if (mine !== -Infinity) {
          outstanding.push(op(key, mine, local[key] as T[keyof T] | undefined, key in local))
        }
      }

      return outstanding
    },
  }
}
