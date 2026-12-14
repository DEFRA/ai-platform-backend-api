import { observe, withCacheMiss } from './logging/observe.js'

/**
 * A small in-memory cache for async reads. It keeps only successes: a failed
 * load is dropped at once, so the next call tries again and an outage is never
 * remembered. Calls made while a load is in flight share it, however long it
 * takes, so a slow upstream is not read again by every request that arrives
 * meanwhile. A `ttlMs` of 0 turns the cache off, sharing included; `Infinity`
 * keeps an entry until it is invalidated or pushed out by `maxEntries`.
 * @template T
 * @param {object} options
 * @param {number} options.ttlMs - how long an entry is answered from the
 *   cache, counted from when its load succeeded
 * @param {number} [options.maxEntries] - the most entries held; the oldest is
 *   dropped first
 * @param {() => number} [options.now]
 * @param {{system: string, operation: string}} [options.observed] - what the
 *   cache reads, to report each answer as `{system}.{operation}` with
 *   `event.reason` `cache_hit` (held) or `cache_shared` (joined a load in
 *   flight); the calls a load makes are marked `cache_miss`. Not told, it
 *   reports nothing
 * @returns {{get: (key: string, load: () => Promise<T>) => Promise<T>,
 *   invalidate: (key: string) => void}}
 */
export function createTtlCache ({
  ttlMs,
  maxEntries = 500,
  now = Date.now,
  observed
}) {
  const entries = new Map()

  function remember (key, entry) {
    entries.delete(key)
    entries.set(key, entry)

    if (entries.size > maxEntries) {
      entries.delete(entries.keys().next().value)
    }
  }

  function answer (entry) {
    if (!observed) {
      return entry.promise
    }

    return observe(
      observed.system,
      observed.operation,
      (call) => {
        call.cache = entry.settled ? 'hit' : 'shared'

        return entry.promise
      }
    )
  }

  return {
    get (key, load) {
      if (ttlMs === 0) {
        return load()
      }

      const held = entries.get(key)

      if (held && held.expiresAt > now()) {
        return answer(held)
      }

      const promise = observed ? withCacheMiss(load) : load()
      // Pending until it settles, so it never expires while it is in flight.
      const entry = { promise, expiresAt: Infinity, settled: false }

      remember(key, entry)
      promise.then(
        () => {
          entry.expiresAt = now() + ttlMs
          entry.settled = true
        },
        () => {
          if (entries.get(key) === entry) {
            entries.delete(key)
          }
        }
      )

      return promise
    },

    invalidate (key) {
      entries.delete(key)
    }
  }
}
