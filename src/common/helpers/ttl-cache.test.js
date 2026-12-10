import { createTtlCache } from '#/common/helpers/ttl-cache.js'

function clock(start = 1000) {
  let at = start

  return {
    now: () => at,
    advance: (ms) => {
      at += ms
    }
  }
}

describe('#createTtlCache', () => {
  test('loads once and answers later calls from the cache within the ttl', async () => {
    const { now, advance } = clock()
    const cache = createTtlCache({ ttlMs: 100, now })
    const load = vi.fn(async () => 'value')

    await expect(cache.get('a', load)).resolves.toBe('value')
    advance(99)
    await expect(cache.get('a', load)).resolves.toBe('value')

    expect(load).toHaveBeenCalledTimes(1)
  })

  test('loads again once the ttl has passed', async () => {
    const { now, advance } = clock()
    const cache = createTtlCache({ ttlMs: 100, now })
    const load = vi.fn(async () => 'value')

    await cache.get('a', load)
    advance(100)
    await cache.get('a', load)

    expect(load).toHaveBeenCalledTimes(2)
  })

  test('shares one load between calls made while it is in flight', async () => {
    const cache = createTtlCache({ ttlMs: 100 })
    let finish
    const load = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )

    const calls = Promise.all([
      cache.get('a', load),
      cache.get('a', load),
      cache.get('a', load)
    ])
    finish('shared')

    await expect(calls).resolves.toEqual(['shared', 'shared', 'shared'])
    expect(load).toHaveBeenCalledTimes(1)
  })

  test('keeps sharing a load that takes longer than the ttl, so a slow upstream is read once', async () => {
    const { now, advance } = clock()
    const cache = createTtlCache({ ttlMs: 100, now })
    let finish
    const load = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )

    const first = cache.get('a', load)

    advance(500)

    const second = cache.get('a', load)

    finish('slow')

    await expect(Promise.all([first, second])).resolves.toEqual([
      'slow',
      'slow'
    ])
    expect(load).toHaveBeenCalledTimes(1)
  })

  test('counts the ttl from when the load succeeded, not from when it started', async () => {
    const { now, advance } = clock()
    const cache = createTtlCache({ ttlMs: 100, now })
    let finish
    const load = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )

    const first = cache.get('a', load)

    advance(500)
    finish('slow')
    await first
    advance(99)
    await cache.get('a', load)

    expect(load).toHaveBeenCalledTimes(1)
  })

  test('keeps each key separate', async () => {
    const cache = createTtlCache({ ttlMs: 100 })

    await expect(cache.get('a', async () => 1)).resolves.toBe(1)
    await expect(cache.get('b', async () => 2)).resolves.toBe(2)
  })

  test('never keeps a failure: the next call loads again', async () => {
    const cache = createTtlCache({ ttlMs: 100 })
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce('up')

    await expect(cache.get('a', load)).rejects.toThrow('down')
    await expect(cache.get('a', load)).resolves.toBe('up')

    expect(load).toHaveBeenCalledTimes(2)
  })

  test('does not cache at all when the ttl is 0', async () => {
    const cache = createTtlCache({ ttlMs: 0 })
    const load = vi.fn(async () => 'value')

    await cache.get('a', load)
    await cache.get('a', load)

    expect(load).toHaveBeenCalledTimes(2)
  })

  test('keeps an entry for ever when the ttl is Infinity', async () => {
    const { now, advance } = clock()
    const cache = createTtlCache({ ttlMs: Infinity, now })
    const load = vi.fn(async () => 'value')

    await cache.get('a', load)
    advance(Number.MAX_SAFE_INTEGER / 2)
    await cache.get('a', load)

    expect(load).toHaveBeenCalledTimes(1)
  })

  test('invalidate drops one key so the next call loads again', async () => {
    const cache = createTtlCache({ ttlMs: 100 })
    const load = vi.fn(async () => 'value')

    await cache.get('a', load)
    await cache.get('b', load)
    cache.invalidate('a')
    await cache.get('a', load)
    await cache.get('b', load)

    expect(load).toHaveBeenCalledTimes(3)
  })

  test('a load that fails after its key was invalidated and reloaded leaves the newer entry alone', async () => {
    const cache = createTtlCache({ ttlMs: 100 })
    let fail
    const slow = new Promise((_resolve, reject) => {
      fail = reject
    })

    const first = cache.get('a', () => slow)
    cache.invalidate('a')
    await cache.get('a', async () => 'fresh')
    fail(new Error('late'))
    await expect(first).rejects.toThrow('late')

    const load = vi.fn(async () => 'other')

    await expect(cache.get('a', load)).resolves.toBe('fresh')
    expect(load).not.toHaveBeenCalled()
  })

  test('holds at most maxEntries, dropping the oldest', async () => {
    const cache = createTtlCache({ ttlMs: 100, maxEntries: 2 })
    const load = vi.fn(async () => 'value')

    await cache.get('a', load)
    await cache.get('b', load)
    await cache.get('c', load)
    await cache.get('b', load)
    await cache.get('c', load)
    await cache.get('a', load)

    expect(load).toHaveBeenCalledTimes(4)
  })
})
