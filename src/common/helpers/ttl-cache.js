/**
 * A small in-memory cache for async reads. It keeps only successes: a failed
 * load is dropped at once, so the next call tries again and an outage is never
 * remembered. Calls made while a load is in flight share it, so a burst of
 * requests makes one read. A `ttlMs` of 0 turns the cache off; `Infinity`
 * keeps an entry until it is invalidated or pushed out by `maxEntries`.
 * @template T
 * @param {object} options
 * @param {number} options.ttlMs - how long an entry is answered from the cache, counted from when its load started
 * @param {number} [options.maxEntries] - the most entries held; the oldest is dropped first
 * @param {() => number} [options.now]
 * @returns {{get: (key: string, load: () => Promise<T>) => Promise<T>, invalidate: (key: string) => void}}
 */
export function createTtlCache({ ttlMs, maxEntries = 500, now = Date.now }) {
  const entries = new Map()

  function remember(key, entry) {
    entries.delete(key)
    entries.set(key, entry)

    if (entries.size > maxEntries) {
      entries.delete(entries.keys().next().value)
    }
  }

  return {
    get(key, load) {
      const held = entries.get(key)

      if (held && held.expiresAt > now()) {
        return held.promise
      }

      const promise = load()
      const entry = { promise, expiresAt: now() + ttlMs }

      remember(key, entry)
      promise.catch(() => {
        if (entries.get(key) === entry) {
          entries.delete(key)
        }
      })

      return promise
    },

    invalidate(key) {
      entries.delete(key)
    }
  }
}
