import { test, expect, describe } from 'vitest'
import { createRoot, createMemo, createSignal, flush } from 'solid-js'
import { atom } from '../atom/index.ts'
import { signal, memo } from '../signal/index.ts'
import { useStore, useSignal } from './index.ts'

describe('useStore', () => {
  test('reads the atom and follows updates', () => {
    const count = atom(0)
    createRoot((dispose) => {
      const n = useStore(count)
      expect(n()).toBe(0)
      count.set(2)
      flush()
      expect(n()).toBe(2)
      dispose()
    })
  })

  test('selector + eq gate downstream recomputation', () => {
    const user = atom({ name: 'a', age: 1 })
    createRoot((dispose) => {
      const name = useStore(user, (u) => u.name)
      let runs = 0
      const m = createMemo(() => (runs++, name()))
      m()
      user.set({ name: 'a', age: 2 })
      flush()
      m()
      expect(runs).toBe(1)
      user.set({ name: 'b', age: 2 })
      flush()
      expect(m()).toBe('b')
      expect(runs).toBe(2)
      dispose()
    })
  })

  test('holds function values without calling them', () => {
    const f1 = () => 1
    const f2 = () => 2
    const fn = atom(f1)
    createRoot((dispose) => {
      const v = useStore(fn)
      expect(v()).toBe(f1)
      fn.set(f2)
      flush()
      expect(v()).toBe(f2)
      dispose()
    })
  })

  test('unsubscribes on dispose', () => {
    const count = atom(0)
    let subs = 0
    const tracked = { get: count.get, sub: (cb: () => void) => (subs++, count.sub(cb)) }
    createRoot((dispose) => {
      useStore(tracked)
      expect(subs).toBe(1)
      dispose()
    })
    // after dispose, setting must not throw or leak into a disposed signal
    count.set(1)
  })
})

describe('useStore with an atom accessor', () => {
  test('follows the current atom and resubscribes on change', () => {
    const a = atom(1)
    const b = atom(10)
    let aSubs = 0
    const trackedA = { get: a.get, sub: (cb: () => void) => (aSubs++, a.sub(cb)) }
    const { v, setSource, dispose } = createRoot((dispose) => {
      const [source, setSource] = createSignal<typeof a | typeof trackedA>(trackedA)
      return { v: useStore(source, (n) => n * 2), setSource, dispose }
    })
    expect(v()).toBe(2)
    a.set(2)
    flush()
    expect(v()).toBe(4)

    setSource(b)
    flush()
    expect(v()).toBe(20)
    b.set(11)
    flush()
    expect(v()).toBe(22)

    // old atom no longer drives the value
    a.set(100)
    flush()
    expect(v()).toBe(22)
    expect(aSubs).toBe(1)
    dispose()
  })

  test('releases the subscription on dispose', () => {
    const a = atom(0)
    let live = 0
    const tracked = {
      get: a.get,
      sub: (cb: () => void) => {
        live++
        const off = a.sub(cb)
        return () => (live--, off())
      },
    }
    createRoot((dispose) => {
      const v = useStore(() => tracked)
      v()
      expect(live).toBe(1)
      dispose()
    })
    expect(live).toBe(0)
  })
})

describe('useSignal', () => {
  test('bridges signals and derived getters', () => {
    const a = signal(1)
    const b = signal(2)
    const doubled = memo(() => a.get() * 2)
    createRoot((dispose) => {
      const d = useSignal(doubled)
      const sum = useSignal(() => a.get() + b.get())
      expect(d()).toBe(2)
      expect(sum()).toBe(3)
      a.set(5)
      flush()
      expect(d()).toBe(10)
      expect(sum()).toBe(7)
      dispose()
    })
  })

  test('stops tracking on dispose', () => {
    const a = signal(1)
    let reads = 0
    createRoot((dispose) => {
      useSignal(() => (reads++, a.get()))
      dispose()
    })
    a.set(2)
    expect(reads).toBe(1)
  })
})
