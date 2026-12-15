import nock from 'nock'

import {
  createCollector,
  runInScope
} from '../../../../src/common/helpers/logging/call-collector.js'

const ARM_BASE_URL = 'https://management.azure.com'

// The repo's global test setup (.vite/setup-files.js) replaces global.fetch
// with vitest-fetch-mock for every file - undo that here so nock, which
// intercepts at the undici level, actually sees these requests.
const realFetch = globalThis.fetch

beforeAll(() => {
  vi.stubGlobal('fetch', realFetch)
})

afterAll(() => {
  vi.unstubAllGlobals()
})

function stubCredential (token = 'fake-arm-token') {
  return () => ({ getToken: async () => ({ token }) })
}

describe('the ARM client', () => {
  afterEach(() => {
    nock.cleanAll()
  })

  test(
    'sends a bearer token from the ' +
      'credential and returns parsed ' +
      'JSON',
    async () => {
      nock(ARM_BASE_URL)
        .matchHeader('authorization', 'Bearer fake-arm-token')
        .get('/path')
        .reply(200, { properties: { state: 'active' } })

      const { createArmClient } =
        await import('../../../../src/adapters/azure/arm-client.js')
      const armClient = createArmClient({ getCredential: stubCredential() })

      const result = await armClient.request('GET', '/path')

      expect(result).toEqual({ properties: { state: 'active' } })
    }
  )

  test('sends the If-Match header when ifMatch is provided', async () => {
    nock(ARM_BASE_URL).matchHeader('if-match', '*').delete('/path').reply(204)

    const { createArmClient } =
      await import('../../../../src/adapters/azure/arm-client.js')
    const armClient = createArmClient({ getCredential: stubCredential() })

    await armClient.request('DELETE', '/path', { ifMatch: '*' })

    expect(nock.isDone()).toBe(true)
  })

  test('returns null for a 204 response', async () => {
    nock(ARM_BASE_URL).post('/path').reply(204)

    const { createArmClient } =
      await import('../../../../src/adapters/azure/arm-client.js')
    const armClient = createArmClient({ getCredential: stubCredential() })

    const result = await armClient.request('POST', '/path')

    expect(result).toBeNull()
  })

  test('returns null for a 200 response with an empty body', async () => {
    nock(ARM_BASE_URL).delete('/path').reply(200, '')

    const { createArmClient } =
      await import('../../../../src/adapters/azure/arm-client.js')
    const armClient = createArmClient({ getCredential: stubCredential() })

    const result = await armClient.request('DELETE', '/path')

    expect(result).toBeNull()
  })

  test('sends a JSON body when provided', async () => {
    nock(ARM_BASE_URL)
      .put('/path', { properties: { state: 'active' } })
      .reply(200, {})

    const { createArmClient } =
      await import('../../../../src/adapters/azure/arm-client.js')
    const armClient = createArmClient({ getCredential: stubCredential() })

    await armClient.request('PUT', '/path', {
      body: { properties: { state: 'active' } }
    })

    expect(nock.isDone()).toBe(true)
  })

  test(
    'throws on a non-2xx response without leaking the response body',
    async () => {
      nock(ARM_BASE_URL)
        .get('/path')
        .reply(403, { error: { message: 'do-not-leak-this' } })

      const { createArmClient } =
        await import('../../../../src/adapters/azure/arm-client.js')
      const armClient = createArmClient({ getCredential: stubCredential() })

      await expect(armClient.request('GET', '/path')).rejects.toThrow(
        'ARM request failed: GET /path -> 403'
      )
    }
  )

  describe('a 202 Accepted', () => {
    const OPERATION = '/operations/1'
    const client = (options = {}) =>
      createArmClientWith({
        operationTimeoutMs: 1000,
        defaultPollMs: 0,
        ...options
      })

    async function createArmClientWith (options) {
      const { createArmClient } =
        await import('../../../../src/adapters/azure/arm-client.js')

      return createArmClient({ getCredential: stubCredential(), ...options })
    }

    test(
      'is polled at ' +
        'Azure-AsyncOperation until ' +
        'Succeeded, then resolves',
      async () => {
        nock(ARM_BASE_URL)
          .patch('/path')
          .reply(202, '', {
            'azure-asyncoperation': `${ARM_BASE_URL}${OPERATION}`,
            'retry-after': '0'
          })
        nock(ARM_BASE_URL)
          .get(OPERATION)
          .reply(200, { status: 'InProgress' })
          .get(OPERATION)
          .reply(200, { status: 'Succeeded' })

        await expect(
          (await client()).request('PATCH', '/path', { body: { a: 1 } })
        ).resolves.toBeNull()
        expect(nock.isDone()).toBe(true)
      }
    )

    test.each(['Failed', 'Canceled'])(
      'throws when the operation is %s, without its body',
      async (status) => {
        nock(ARM_BASE_URL)
          .patch('/path')
          .reply(202, '', {
            'azure-asyncoperation': `${ARM_BASE_URL}${OPERATION}`
          })
        nock(ARM_BASE_URL)
          .get(OPERATION)
          .reply(200, { status, error: { message: 'do-not-leak-this' } })

        await expect(
          (await client()).request('PATCH', '/path')
        ).rejects.toThrow(
          `ARM request failed: PATCH /path -> operation ${status.toLowerCase()}`
        )
      }
    )

    test(
      'throws when the operation does not end within the timeout',
      async () => {
        nock(ARM_BASE_URL)
          .patch('/path')
          .reply(202, '', {
            'azure-asyncoperation': `${ARM_BASE_URL}${OPERATION}`
          })
        nock(ARM_BASE_URL)
          .get(OPERATION)
          .times(1000)
          .reply(200, { status: 'InProgress' })

        await expect(
          (await client({ operationTimeoutMs: 50 })).request('PATCH', '/path')
        ).rejects.toThrow(
          'ARM request failed: PATCH /path -> operation timed out'
        )
      }
    )

    test(
      'a call’s own maxWaitMs bounds the wait, whatever the client’s ' +
        'timeout',
      async () => {
        nock(ARM_BASE_URL)
          .patch('/path')
          .reply(202, '', {
            'azure-asyncoperation': `${ARM_BASE_URL}${OPERATION}`
          })
        nock(ARM_BASE_URL)
          .get(OPERATION)
          .times(1000)
          .reply(200, { status: 'InProgress' })

        const started = Date.now()

        await expect(
          (await client({ operationTimeoutMs: 60_000 })).request(
            'PATCH',
            '/path',
            { maxWaitMs: 50 }
          )
        ).rejects.toThrow(
          'ARM request failed: PATCH /path -> operation timed out'
        )
        expect(Date.now() - started).toBeLessThan(5000)
      }
    )

    test('a delayed first response is cut off at maxWaitMs', async () => {
      nock(ARM_BASE_URL)
        .patch('/path')
        .reply(() => new Promise(() => {}))

      const started = Date.now()

      await expect(
        (await client()).request('PATCH', '/path', { maxWaitMs: 50 })
      ).rejects.toThrow(
        'ARM request failed: PATCH /path -> operation timed out'
      )
      expect(Date.now() - started).toBeLessThan(1500)
    })

    test('a token that never arrives is cut off at maxWaitMs', async () => {
      const { createArmClient } =
        await import('../../../../src/adapters/azure/arm-client.js')
      const armClient = createArmClient({
        getCredential: () => ({ getToken: () => new Promise(() => {}) })
      })

      await expect(
        armClient.request('GET', '/path', { maxWaitMs: 50 })
      ).rejects.toThrow('ARM request failed: GET /path -> operation timed out')
    })

    test(
      'a caller’s own abort stops the request before the deadline',
      async () => {
        nock(ARM_BASE_URL)
          .get('/path')
          .reply(() => new Promise(() => {}))

        const controller = new AbortController()
        const pending = (await client()).request('GET', '/path', {
          signal: controller.signal
        })

        controller.abort(new Error('caller gave up'))

        await expect(pending).rejects.toThrow('caller gave up')
      }
    )

    test.each([
      ['absent', undefined],
      ['empty', ''],
      ['not a number', 'soon'],
      ['negative', '-3']
    ])('waits defaultPollMs when Retry-After is %s', async (_name, value) => {
      const accepted = new Response(null, {
        status: 202,
        headers: {
          location: `${ARM_BASE_URL}${OPERATION}`,
          ...(value === undefined ? {} : { 'retry-after': value })
        }
      })
      const replies = [accepted, new Response('{"id":"done"}', { status: 200 })]

      vi.stubGlobal(
        'fetch',
        vi.fn(async () => replies.shift())
      )

      const timers = vi.spyOn(globalThis, 'setTimeout')

      try {
        await expect(
          (await client({ defaultPollMs: 37 })).request('PUT', '/path')
        ).resolves.toEqual({ id: 'done' })
        expect(timers.mock.calls.map(([, ms]) => ms)).toContain(37)
      } finally {
        timers.mockRestore()
        vi.stubGlobal('fetch', realFetch)
      }
    })

    test('releases the body of the 202 and of each polled 202', async () => {
      const cancelled = vi.fn()
      const reply = (status, headers, body) =>
        new Response(
          body ??
            new ReadableStream({
              start: (controller) => controller.enqueue(new Uint8Array([1])),
              cancel: cancelled
            }),
          { status, headers }
        )
      const location = { location: `${ARM_BASE_URL}${OPERATION}` }
      const replies = [
        reply(202, location),
        reply(202, location),
        reply(200, {}, JSON.stringify({ id: 'done' }))
      ]
      const fetchMock = vi.fn(async () => replies.shift())

      vi.stubGlobal('fetch', fetchMock)

      try {
        await expect((await client()).request('PUT', '/path')).resolves.toEqual(
          { id: 'done' }
        )
      } finally {
        vi.stubGlobal('fetch', realFetch)
      }

      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(cancelled).toHaveBeenCalledTimes(2)
    })

    test(
      'follows Location until it answers 200 and returns that body',
      async () => {
        nock(ARM_BASE_URL)
          .put('/path')
          .reply(202, '', { location: `${ARM_BASE_URL}${OPERATION}` })
        nock(ARM_BASE_URL)
          .get(OPERATION)
          .reply(202, '')
          .get(OPERATION)
          .reply(200, { id: 'done' })

        await expect((await client()).request('PUT', '/path')).resolves.toEqual(
          {
            id: 'done'
          }
        )
      }
    )

    test('throws when polling is refused', async () => {
      nock(ARM_BASE_URL)
        .patch('/path')
        .reply(202, '', {
          'azure-asyncoperation': `${ARM_BASE_URL}${OPERATION}`
        })
      nock(ARM_BASE_URL).get(OPERATION).reply(500, 'do-not-leak-this')

      await expect((await client()).request('PATCH', '/path')).rejects.toThrow(
        'ARM request failed: PATCH /path -> 500 while polling'
      )
    })

    test.each([
      ['no status URL', {}],
      ['a status URL outside ARM', { location: 'https://evil.example/x' }]
    ])('throws, without polling, with %s', async (_name, headers) => {
      nock(ARM_BASE_URL).patch('/path').reply(202, '', headers)

      await expect((await client()).request('PATCH', '/path')).rejects.toThrow(
        'accepted with no status URL'
      )
    })
  })

  describe('observes each request as one arm call', () => {
    async function observed (method, path, options, clientOptions = {}) {
      const { createArmClient } =
        await import('../../../../src/adapters/azure/arm-client.js')
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }
      const collector = createCollector({ logger })
      const armClient = createArmClient({
        getCredential: stubCredential(),
        defaultPollMs: 0,
        ...clientOptions
      })
      const error = await runInScope(collector, () =>
        armClient.request(method, path, options)
      ).then(
        () => undefined,
        (caught) => caught
      )

      return {
        error,
        collector,
        lines: [...logger.debug.mock.calls, ...logger.warn.mock.calls].map(
          ([fields]) => fields
        )
      }
    }

    test.each([
      ['GET', 'arm.get'],
      ['PUT', 'arm.put'],
      ['PATCH', 'arm.patch'],
      ['POST', 'arm.post'],
      ['DELETE', 'arm.delete']
    ])('names a %s as %s, with no path in the line', async (method, action) => {
      nock(ARM_BASE_URL)
        .intercept('/subscriptions/s1/resourceGroups/rg-team-x', method)
        .reply(200, {})

      const { lines } = await observed(
        method,
        '/subscriptions/s1/resourceGroups/rg-team-x'
      )

      expect(lines).toHaveLength(1)
      expect(lines[0].event).toMatchObject({ action, outcome: 'success' })
      expect(JSON.stringify(lines)).not.toMatch(/subscriptions|rg-team-x/)
    })

    test('writes one line for a request polled to its end', async () => {
      nock(ARM_BASE_URL)
        .patch('/path')
        .reply(202, '', {
          'azure-asyncoperation': `${ARM_BASE_URL}/operations/1`
        })
      nock(ARM_BASE_URL)
        .get('/operations/1')
        .reply(200, { status: 'InProgress' })
        .get('/operations/1')
        .reply(200, { status: 'Succeeded' })

      const { lines } = await observed('PATCH', '/path')

      expect(lines).toHaveLength(1)
      expect(lines[0].event.action).toBe('arm.patch')
    })

    test.each([
      [200, { id: 1 }],
      [200, ''],
      [204, '']
    ])(
      'writes the status of a successful request: %d',
      async (status, body) => {
        nock(ARM_BASE_URL).get('/path').reply(status, body)

        const { error, lines } = await observed('GET', '/path')

        expect(error).toBeUndefined()
        expect(lines[0]).toMatchObject({
          event: { outcome: 'success' },
          http: { response: { status_code: status } }
        })
      }
    )

    test('writes the status of the poll that ended the request', async () => {
      nock(ARM_BASE_URL)
        .patch('/path')
        .reply(202, '', {
          'azure-asyncoperation': `${ARM_BASE_URL}/operations/1`
        })
      nock(ARM_BASE_URL)
        .get('/operations/1')
        .reply(200, { status: 'Succeeded' })

      const { lines } = await observed('PATCH', '/path')

      expect(lines[0]).toMatchObject({
        event: { outcome: 'success' },
        http: { response: { status_code: 200 } }
      })
    })

    test('still resolves to the parsed body, not the status', async () => {
      const { createArmClient } =
        await import('../../../../src/adapters/azure/arm-client.js')

      nock(ARM_BASE_URL).get('/path').reply(200, { id: 1 })
      nock(ARM_BASE_URL).get('/empty').reply(204, '')

      const armClient = createArmClient({ getCredential: stubCredential() })

      await expect(armClient.request('GET', '/path')).resolves.toEqual({
        id: 1
      })
      await expect(armClient.request('GET', '/empty')).resolves.toBeNull()
    })

    test('writes a failure line with the status of a refusal', async () => {
      nock(ARM_BASE_URL)
        .get('/path')
        .reply(403, { error: { message: 'do-not-leak-this' } })

      const { error, lines } = await observed('GET', '/path')

      expect(error.message).toBe('ARM request failed: GET /path -> 403')
      expect(lines[0]).toMatchObject({
        event: { action: 'arm.get', outcome: 'failure', reason: 'http_error' },
        http: { response: { status_code: 403 } }
      })
      expect(JSON.stringify(lines)).not.toMatch(/do-not-leak-this|\/path/)
    })

    test('writes a failure line with the status of a failed poll', async () => {
      nock(ARM_BASE_URL)
        .patch('/path')
        .reply(202, '', {
          'azure-asyncoperation': `${ARM_BASE_URL}/operations/1`
        })
      nock(ARM_BASE_URL).get('/operations/1').reply(500, '')

      const { lines } = await observed('PATCH', '/path')

      expect(lines[0]).toMatchObject({
        event: { outcome: 'failure', reason: 'http_error' },
        http: { response: { status_code: 500 } }
      })
    })

    test('writes a timeout line when the wait runs out', async () => {
      nock(ARM_BASE_URL)
        .get('/path')
        .reply(() => new Promise(() => {}))

      const { error, lines } = await observed('GET', '/path', {
        maxWaitMs: 50
      })

      expect(error.message).toBe(
        'ARM request failed: GET /path -> operation timed out'
      )
      expect(lines[0]).toMatchObject({
        event: { action: 'arm.get', outcome: 'failure', reason: 'timeout' },
        error: { code: 'ETIMEDOUT' }
      })
    })

    test('writes a failure line when the operation itself fails', async () => {
      nock(ARM_BASE_URL)
        .patch('/path')
        .reply(202, '', {
          'azure-asyncoperation': `${ARM_BASE_URL}/operations/1`
        })
      nock(ARM_BASE_URL).get('/operations/1').reply(200, { status: 'Failed' })

      const { lines } = await observed('PATCH', '/path')

      expect(lines[0].event).toMatchObject({
        outcome: 'failure',
        reason: 'error'
      })
    })
  })
})
