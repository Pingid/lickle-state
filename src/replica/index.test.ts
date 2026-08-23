import { describe, expect, it, vi } from 'vitest'

import { atom, batch, keyed } from '../atom/index.ts'
import type { Transport } from '../transport/index.ts'
import { atomReplica, keyedReplica, lwwAtomReplica, lwwKeyedReplica, replicate, type Msg } from './index.ts'

/**
 * An echoing multicast bus: every attached transport receives every message,
 * including its own sends. That echo is deliberate — it exercises the
 * self-echo guard the way a real `BroadcastChannel` between frames would not.
 */
const hub = <M>() => {
  const handlers = new Set<(m: M) => void>()
  const sent: M[] = []
  let dropping = false
  return {
    sent,
    /** Swallow sends while `fn` runs, simulating lost messages. */
    drop: (fn: () => void) => {
      dropping = true
      try {
        fn()
      } finally {
        dropping = false
      }
    },
    port: (): Transport<M> => ({
      set: (m) => {
        sent.push(m)
        if (dropping) return
        for (const h of [...handlers]) h(m)
      },
      sub: (h) => {
        handlers.add(h)
        return () => handlers.delete(h)
      },
    }),
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0))

describe('replicate — atom', () => {
  it('propagates a local set to a peer', () => {
    const bus = hub<Msg<number, number>>()
    const a = atom(0)
    const b = atom(0)
    replicate(atomReplica(a), bus.port(), 'a')
    replicate(atomReplica(b), bus.port(), 'b')

    a.set(5)
    expect(b.get()).toBe(5)

    b.set(9)
    expect(a.get()).toBe(9)
  })

  it('does not echo a remote change back onto the wire', () => {
    const bus = hub<Msg<number, number>>()
    const a = atom(0)
    const b = atom(0)
    replicate(atomReplica(a), bus.port(), 'a')
    replicate(atomReplica(b), bus.port(), 'b')

    bus.sent.length = 0
    a.set(1)

    // Exactly one 'op' — b applied it without rebroadcasting.
    expect(bus.sent.filter((m) => m.t === 'op')).toHaveLength(1)
  })

  it('still notifies local subscribers when a change arrives remotely', () => {
    const bus = hub<Msg<number, number>>()
    const a = atom(0)
    const b = atom(0)
    replicate(atomReplica(a), bus.port(), 'a')
    replicate(atomReplica(b), bus.port(), 'b')

    const seen = vi.fn()
    b.sub(seen)
    a.set(3)

    expect(seen).toHaveBeenCalledTimes(1)
    expect(b.get()).toBe(3)
  })

  it('pulls existing state on join', () => {
    const bus = hub<Msg<number, number>>()
    const a = atom(0)
    replicate(atomReplica(a), bus.port(), 'a')
    a.set(42)

    const late = atom(0)
    replicate(atomReplica(late), bus.port(), 'late')

    expect(late.get()).toBe(42)
  })

  it('ignores a snapshot answering another peer‘s request', () => {
    const bus = hub<Msg<number, number>>()
    const a = atom(1)
    replicate(atomReplica(a), bus.port(), 'a')
    a.set(7) // clears `joining`

    const port = bus.port()
    port.set({ t: 'snap', from: 'someone-else', v: 3, s: 999 })

    expect(a.get()).toBe(7)
  })

  it('stops replicating after dispose', () => {
    const bus = hub<Msg<number, number>>()
    const a = atom(0)
    const b = atom(0)
    const stop = replicate(atomReplica(a), bus.port(), 'a')
    replicate(atomReplica(b), bus.port(), 'b')

    stop()
    a.set(5)

    expect(b.get()).toBe(0)
  })
})

describe('replicate — keyed', () => {
  type Cursors = Record<string, { x: number; y: number }>

  it('ships one key at a time, not the whole record', () => {
    const bus = hub<Msg<any, any>>()
    const a = keyed<Cursors>()
    replicate(keyedReplica(a), bus.port(), 'a')

    bus.sent.length = 0
    a.set('alice', { x: 1, y: 2 })

    const ops = bus.sent.filter((m) => m.t === 'op')
    expect(ops).toHaveLength(1)
    expect(ops[0]).toMatchObject({ op: ['alice', { x: 1, y: 2 }] })
  })

  it('applies a remote set to the matching key only', () => {
    const bus = hub<Msg<any, any>>()
    const a = keyed<Cursors>()
    const b = keyed<Cursors>()
    replicate(keyedReplica(a), bus.port(), 'a')
    replicate(keyedReplica(b), bus.port(), 'b')

    // Written after joining, so it is broadcast rather than discarded.
    b.set('bob', { x: 9, y: 9 })
    a.set('alice', { x: 1, y: 2 })

    expect(b.get('alice')).toEqual({ x: 1, y: 2 })
    expect(b.get('bob')).toEqual({ x: 9, y: 9 })
    expect(a.get('bob')).toEqual({ x: 9, y: 9 })
  })

  it('discards pre-join local state in favour of the group snapshot', () => {
    const bus = hub<Msg<any, any>>()
    const a = keyed<Cursors>({ alice: { x: 1, y: 2 } })
    replicate(keyedReplica(a), bus.port(), 'a')

    // `b` never gets to broadcast `bob` — a snapshot restore is applied under
    // the echo guard, so keeping it would leave `a` permanently unaware.
    const b = keyed<Cursors>({ bob: { x: 9, y: 9 } })
    replicate(keyedReplica(b), bus.port(), 'b')

    expect(b.snapshot()).toEqual({ alice: { x: 1, y: 2 } })
  })

  it('replicates a delete as a single-element op', () => {
    const bus = hub<Msg<any, any>>()
    const a = keyed<Cursors>({ alice: { x: 1, y: 2 } })
    const b = keyed<Cursors>()
    replicate(keyedReplica(a), bus.port(), 'a')
    replicate(keyedReplica(b), bus.port(), 'b')

    expect(b.get('alice')).toEqual({ x: 1, y: 2 }) // via join snapshot

    bus.sent.length = 0
    a.delete('alice')

    expect(bus.sent.filter((m) => m.t === 'op')[0]).toMatchObject({ op: ['alice'] })
    expect(b.get('alice')).toBeUndefined()
  })

  it('fires per-key subscribers on the receiving side', () => {
    const bus = hub<Msg<any, any>>()
    const a = keyed<Cursors>()
    const b = keyed<Cursors>()
    replicate(keyedReplica(a), bus.port(), 'a')
    replicate(keyedReplica(b), bus.port(), 'b')

    const seen = vi.fn()
    b.sub('alice', seen)
    a.set('alice', { x: 1, y: 2 })

    expect(seen).toHaveBeenCalledWith({ x: 1, y: 2 })
  })

  it('restore drops keys the snapshot omits', () => {
    const bus = hub<Msg<any, any>>()
    const a = keyed<Cursors>({ alice: { x: 1, y: 1 } })
    replicate(keyedReplica(a), bus.port(), 'a')

    // A peer with a stale extra key joins and pulls a's snapshot.
    const b = keyed<Cursors>({ stale: { x: 0, y: 0 } })
    replicate(keyedReplica(b), bus.port(), 'b')

    expect(b.snapshot()).toEqual({ alice: { x: 1, y: 1 } })
  })
})

describe('replicate — gap recovery', () => {
  it('requests a snapshot when ops are lost, instead of applying onto stale state', () => {
    const bus = hub<Msg<any, any>>()
    const a = keyed<Record<string, number>>()
    const b = keyed<Record<string, number>>()
    replicate(keyedReplica(a), bus.port(), 'a')
    replicate(keyedReplica(b), bus.port(), 'b')

    a.set('one', 1)
    expect(b.snapshot()).toEqual({ one: 1 })

    // Two updates never reach b.
    bus.drop(() => {
      a.set('two', 2)
      a.set('three', 3)
    })
    expect(b.snapshot()).toEqual({ one: 1 })

    // The next op arrives with a version gap; b resyncs rather than applying it.
    a.set('four', 4)
    expect(b.snapshot()).toEqual({ one: 1, two: 2, three: 3, four: 4 })
  })

  it('ignores duplicate and replayed ops', () => {
    const bus = hub<Msg<number, number>>()
    const b = atom(0)
    replicate(atomReplica(b), bus.port(), 'b')

    const port = bus.port()
    port.set({ t: 'op', from: 'a', v: 1, op: 10 })
    expect(b.get()).toBe(10)

    port.set({ t: 'op', from: 'a', v: 1, op: 99 }) // replay
    expect(b.get()).toBe(10)
  })
})

describe('batch + keyed', () => {
  it('coalesces repeated writes to the same key', async () => {
    const k = batch(keyed<Record<string, number>>()) as ReturnType<typeof keyed<Record<string, number>>>
    const seen = vi.fn()
    k.sub(seen)

    k.set('a', 1)
    k.set('a', 2)
    await tick()

    expect(seen).toHaveBeenCalledTimes(1)
    expect(seen).toHaveBeenCalledWith('a', 2)
  })

  it('preserves writes to distinct keys', async () => {
    const k = batch(keyed<Record<string, number>>()) as ReturnType<typeof keyed<Record<string, number>>>
    const seen = vi.fn()
    k.sub(seen)

    k.set('a', 1)
    k.set('b', 2)
    await tick()

    expect(seen).toHaveBeenCalledTimes(2)
    expect(seen).toHaveBeenCalledWith('a', 1)
    expect(seen).toHaveBeenCalledWith('b', 2)
  })

  it('forwards the value to a per-key subscriber', async () => {
    const k = batch(keyed<Record<string, number>>()) as ReturnType<typeof keyed<Record<string, number>>>
    const seen = vi.fn()
    k.sub('a', seen)

    k.set('a', 1)
    await tick()

    expect(seen).toHaveBeenCalledWith(1)
  })
})

describe('keyed.snapshot', () => {
  it('returns a detached copy of the current entries', () => {
    const k = keyed<Record<string, number>>({ a: 1 })
    const snap = k.snapshot()
    expect(snap).toEqual({ a: 1 })

    k.set('b', 2)
    expect(snap).toEqual({ a: 1 }) // not a live view
    expect(k.snapshot()).toEqual({ a: 1, b: 2 })
  })

  it('round-trips through the constructor', () => {
    const a = keyed<Record<string, number>>({ x: 1, y: 2 })
    expect(keyed(a.snapshot()).snapshot()).toEqual({ x: 1, y: 2 })
  })
})

describe('lwwAtomReplica', () => {
  /** Deterministic clock — `clock.t` is the timestamp the next write receives. */
  const clock = () => {
    const c = { t: 1000, now: () => c.t }
    return c
  }

  it('a sequential local write always propagates, even from a lagging clock', () => {
    const bus = hub<Msg<any, any>>()
    const ca = clock()
    const cb = clock()
    const a = atom('')
    const b = atom('')
    replicate(lwwAtomReplica(a, ca.now), bus.port(), 'a')
    replicate(lwwAtomReplica(b, cb.now), bus.port(), 'b')

    cb.t = 2000
    b.set('newer')
    expect(a.get()).toBe('newer')

    // `a` saw b's write before making its own, so this is not a conflict —
    // it is simply the latest write. Its clock lagging must not strand `a` on
    // a value no peer agrees with.
    ca.t = 1500
    a.set('later-but-lagging')
    expect(b.get()).toBe('later-but-lagging')
  })

  it('resolves genuinely concurrent writes by timestamp', () => {
    const bus = hub<Msg<any, any>>()
    let ta = 1000
    let tb = 1000
    const a = atom('')
    const b = atom('')
    replicate(
      lwwAtomReplica(a, () => ta),
      bus.port(),
      'a',
    )
    replicate(
      lwwAtomReplica(b, () => tb),
      bus.port(),
      'b',
    )

    // Partitioned: neither write reaches the other, so both are made blind.
    bus.drop(() => {
      ta = 3000
      a.set('from-a')
      tb = 2000
      b.set('from-b')
    })
    expect(a.get()).toBe('from-a')
    expect(b.get()).toBe('from-b')

    // Healing: `b` — the peer that loses — sends the next op, exposing the
    // version gap and triggering a merge. Arrival order favours b; the
    // timestamps do not, and the timestamps decide.
    b.set('from-b-again')
    expect(a.get()).toBe('from-a')
    expect(b.get()).toBe('from-a')
  })

  it('stamps a local write strictly newer than anything seen, despite skew', () => {
    const bus = hub<Msg<any, any>>()
    const ca = clock()
    const a = atom(0)
    const b = atom(0)
    replicate(lwwAtomReplica(a, ca.now), bus.port(), 'a')
    replicate(
      lwwAtomReplica(b, () => 9_000_000),
      bus.port(),
      'b',
    )

    b.set(1) // far-future timestamp
    expect(a.get()).toBe(1)

    // a's clock is way behind, but its own write must still propagate —
    // otherwise a would sit on a value no peer agrees with.
    a.set(2)
    expect(b.get()).toBe(2)
  })

  it('broadcasts the local value on join when it is newer', () => {
    const bus = hub<Msg<any, any>>()
    const a = atom('old')
    replicate(
      lwwAtomReplica(a, () => 1000),
      bus.port(),
      'a',
    )
    a.set('from-a') // ts 1000

    // `b` edited while disconnected, more recently.
    const b = atom('offline-edit')
    const cb = clock()
    cb.t = 5000
    const rb = lwwAtomReplica(b, cb.now)
    rb.apply({ value: 'offline-edit', ts: 5000 }) // simulate the local stamp
    replicate(rb, bus.port(), 'b')

    expect(b.get()).toBe('offline-edit')
    expect(a.get()).toBe('offline-edit') // a caught up rather than overwriting
  })

  it('adopts the peer snapshot on join when the peer is newer', () => {
    const bus = hub<Msg<any, any>>()
    const a = atom('')
    replicate(
      lwwAtomReplica(a, () => 5000),
      bus.port(),
      'a',
    )
    a.set('from-a')

    const b = atom('stale')
    replicate(
      lwwAtomReplica(b, () => 1000),
      bus.port(),
      'b',
    )

    expect(b.get()).toBe('from-a')
  })
})

describe('lwwKeyedReplica', () => {
  type Doc = Record<string, string>

  it('resolves concurrent writes per key, leaving uncontended keys alone', () => {
    const bus = hub<Msg<any, any>>()
    const a = keyed<Doc>()
    const b = keyed<Doc>()
    let ta = 1000
    let tb = 1000
    replicate(
      lwwKeyedReplica(a, () => ta),
      bus.port(),
      'a',
    )
    replicate(
      lwwKeyedReplica(b, () => tb),
      bus.port(),
      'b',
    )

    // Partitioned: both edit `title` blind, and each edits a key the other
    // never touches.
    bus.drop(() => {
      ta = 3000
      a.set('title', 'from-a')
      a.set('only-a', 'a')
      tb = 2000
      b.set('title', 'from-b')
      b.set('only-b', 'b')
    })

    // Healing: `b` — which loses the contested key — sends the next op,
    // exposing the version gap and triggering a merge.
    tb = 2500
    b.set('heal', 'x')

    const expected = { title: 'from-a', 'only-a': 'a', 'only-b': 'b', heal: 'x' }
    expect(b.snapshot()).toEqual(expected) // 3000 beat 2000 on the contested key
    expect(a.snapshot()).toEqual(expected) // uncontended keys survive from both sides
  })

  it('a sequential local write always propagates, even from a lagging clock', () => {
    const bus = hub<Msg<any, any>>()
    const a = keyed<Doc>()
    const b = keyed<Doc>()
    let ta = 1000
    replicate(
      lwwKeyedReplica(a, () => ta),
      bus.port(),
      'a',
    )
    replicate(
      lwwKeyedReplica(b, () => 5000),
      bus.port(),
      'b',
    )

    b.set('title', 'from-b')
    expect(a.get('title')).toBe('from-b')

    ta = 2000 // behind b's clock, but this write came after seeing b's
    a.set('title', 'from-a')
    expect(b.get('title')).toBe('from-a')
  })

  it('keeps a delete tombstone so a stale set cannot resurrect the key', () => {
    const bus = hub<Msg<any, any>>()
    const a = keyed<Doc>()
    const replica = lwwKeyedReplica(a, () => 5000)
    replicate(replica, bus.port(), 'a')

    a.set('k', 'v')
    a.delete('k') // tombstoned at ts >= 5000

    replica.apply(['k', 4000, 'resurrect'] as any)
    expect(a.get('k')).toBeUndefined()

    // A genuinely newer set does bring it back.
    replica.apply(['k', 6000, 'back'] as any)
    expect(a.get('k')).toBe('back')
  })

  it('merges on join — each side keeps its newer keys and shares them', () => {
    const bus = hub<Msg<any, any>>()
    const a = keyed<Doc>()
    replicate(
      lwwKeyedReplica(a, () => 1000),
      bus.port(),
      'a',
    )
    a.set('shared', 'from-a')
    a.set('only-a', 'a')

    // `b` was edited offline: newer on `shared`, plus a key `a` has never seen.
    const b = keyed<Doc>()
    const rb = lwwKeyedReplica(b, () => 9000)
    rb.apply(['shared', 9000, 'from-b'] as any)
    rb.apply(['only-b', 9000, 'b'] as any)
    replicate(rb, bus.port(), 'b')

    const expected = { shared: 'from-b', 'only-a': 'a', 'only-b': 'b' }
    expect(b.snapshot()).toEqual(expected)
    expect(a.snapshot()).toEqual(expected) // b's kept keys were broadcast, not dropped
  })

  it('shares pre-replication state but lets any stamped write outrank it', () => {
    const bus = hub<Msg<any, any>>()
    // `a` was rehydrated from storage before replicating — no stamps.
    const a = keyed<Doc>({ rehydrated: 'from-disk', contested: 'from-disk' })
    replicate(
      lwwKeyedReplica(a, () => 1000),
      bus.port(),
      'a',
    )

    const b = keyed<Doc>()
    const rb = lwwKeyedReplica(b, () => 2000)
    rb.apply(['contested', 2000, 'edited'] as any)
    replicate(rb, bus.port(), 'b')

    expect(b.get('rehydrated')).toBe('from-disk') // unstamped state still propagates
    expect(a.get('contested')).toBe('edited') // but loses to a real write
  })
})
