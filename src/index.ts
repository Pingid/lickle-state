/**
 * @lickle/state
 *
 * Root barrel — re-exports the atom, signal, persist, transport, and replica
 * namespaces together with the shared primitive types and functional utilities.
 */

export * as Transport from './transport/index.ts'
export * as Persist from './persist/index.ts'
export * as Replica from './replica/index.ts'
export * as Signal from './signal/index.ts'
export * as Atom from './atom/index.ts'

export * from './primitives.ts'
export * from './util.ts'
