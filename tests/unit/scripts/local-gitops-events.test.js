import {
  assertFlociEndpoint,
  createEventBuilder,
  eventGroupId,
  optionsOf,
  playCommand,
  statusesOf,
  takeMessage
} from '../../../scripts/local-gitops-events.js'
import {
  validateCommand,
  validateEvent
} from '../../../src/contracts/message-validators.js'
import { exampleCommand } from '../../fixtures/gitops-messages.js'

// The local helper is a dev script, outside the coverage and Sonar sources:
// these tests keep what it sends valid against the vendored schemas and prove
// it refuses to run against anything but Floci.

const OPERATION_ID = 'op-7f3c9a1e'

function pinCommand (overrides = {}) {
  return exampleCommand({
    operationId: 'a0b1c2d3-pin-operation',
    environment: 'infradev',
    team: 'platform',
    repository: 'DEFRA/ai-platform-deployments',
    path: 'environments/infradev/platform.json',
    document: '{"release":"v0.15.0"}',
    expectedRevision: undefined,
    expectedBase: null,
    ...overrides
  })
}

function applyCommand (overrides = {}) {
  const {
    action: _action,
    document: _document,
    expectedRevision: _expectedRevision,
    ...rest
  } = exampleCommand({ type: 'apply' })

  return { ...rest, ...overrides }
}

describe('checking that an endpoint is Floci', () => {
  it.each([
    'http://localhost:4566',
    'http://127.0.0.1:4566',
    'http://[::1]:4566',
    'http://floci:4566'
  ])('accepts %s', (url) => {
    expect(() => assertFlociEndpoint('AWS_SQS_ENDPOINT', url)).not.toThrow()
  })

  it.each([
    'https://sqs.eu-west-2.amazonaws.com',
    'http://localhost.example.com:4566',
    'http://floci.example.com:4566',
    'http://10.0.0.5:4566'
  ])('refuses %s, naming the setting and the host only', (url) => {
    expect(() => assertFlociEndpoint('AWS_SQS_ENDPOINT', url)).toThrow(
      /^Refusing to run: AWS_SQS_ENDPOINT points at [^/:]+, not Floci/
    )
  })

  it('refuses a value that is not a URL without echoing it', () => {
    expect(() => assertFlociEndpoint('AWS_SNS_ENDPOINT', 'not-a-url')).toThrow(
      'Refusing to run: AWS_SNS_ENDPOINT is not a URL'
    )
  })
})

describe('reading the options for the local run', () => {
  it('defaults to Floci on localhost with the worker queue and topic', () => {
    expect(optionsOf({ env: {}, argv: [] })).toEqual({
      sqsEndpoint: 'http://localhost:4566',
      snsEndpoint: 'http://localhost:4566',
      queueUrl:
        'http://localhost:4566/000000000000/aip_gitops_commands_worker.fifo',
      topicArn:
        'arn:aws:sns:eu-west-2:000000000000:aip_gitops_events_worker.fifo',
      intervalMs: 4000
    })
  })

  it('takes the backend’s own endpoint settings and the interval', () => {
    const options = optionsOf({
      env: {
        AWS_SQS_ENDPOINT: 'http://127.0.0.1:4566/',
        AWS_SNS_ENDPOINT: 'http://127.0.0.1:4566',
        AWS_REGION: 'eu-west-1'
      },
      argv: ['--interval-seconds', '1.5']
    })

    expect(options.queueUrl).toBe(
      'http://127.0.0.1:4566/000000000000/aip_gitops_commands_worker.fifo'
    )
    expect(options.topicArn).toContain(':eu-west-1:')
    expect(options.intervalMs).toBe(1500)
  })

  it('refuses a real AWS endpoint', () => {
    expect(() =>
      optionsOf({
        env: { AWS_SQS_ENDPOINT: 'https://sqs.eu-west-2.amazonaws.com' }
      })
    ).toThrow('Refusing to run: AWS_SQS_ENDPOINT points at sqs.eu-west-2')
  })

  it('refuses a real SNS endpoint', () => {
    expect(() =>
      optionsOf({
        env: { AWS_SNS_ENDPOINT: 'https://sns.eu-west-2.amazonaws.com' }
      })
    ).toThrow('Refusing to run: AWS_SNS_ENDPOINT points at sns.eu-west-2')
  })

  it('refuses a worker queue URL that is not Floci', () => {
    expect(() =>
      optionsOf({
        env: {
          GITOPS_WORKER_QUEUE_URL:
            'https://sqs.eu-west-2.amazonaws.com/123456789012/q.fifo'
        }
      })
    ).toThrow('Refusing to run: the worker queue URL points at sqs.eu-west-2')
  })

  it.each(['0', '-1', '61', 'soon'])('refuses an interval of %s', (seconds) => {
    expect(() =>
      optionsOf({ env: {}, argv: [`--interval-seconds=${seconds}`] })
    ).toThrow('--interval-seconds must be above 0 and at most 60')
  })
})

describe('choosing the events a command leads to', () => {
  it('takes a submit all the way', () => {
    expect(statusesOf(exampleCommand())).toEqual([
      'requested',
      'committed',
      'deploying',
      'deployed'
    ])
  })

  it('takes a reconcile of a requested operation all the way', () => {
    expect(
      statusesOf(exampleCommand({ type: 'reconcile', state: 'requested' }))
    ).toEqual(['requested', 'committed', 'deploying', 'deployed'])
  })

  it.each(['committed', 'deploying', 'deployed'])(
    'applies a reconcile of a %s operation',
    (state) => {
      expect(
        statusesOf(
          exampleCommand({ type: 'reconcile', state, action: undefined })
        )
      ).toEqual(['deploying', 'deployed'])
    }
  )

  it('applies an apply for an operation', () => {
    expect(statusesOf(applyCommand())).toEqual(['deploying', 'deployed'])
  })

  it.each(['verified', 'active', 'timed-out'])(
    'sends nothing for a reconcile of a %s operation',
    (state) => {
      expect(statusesOf(exampleCommand({ type: 'reconcile', state }))).toEqual(
        []
      )
    }
  )

  it('sends nothing for an apply for no operation', () => {
    expect(
      statusesOf(applyCommand({ operationId: null, team: null, path: null }))
    ).toEqual([])
  })
})

describe('building the events for a command', () => {
  function buildAll (command) {
    let clock = Date.parse('2026-11-30T12:00:00Z')
    const { statuses, build } = createEventBuilder(
      command,
      () => (clock += 1000)
    )

    return statuses.map((status) => build(status))
  }

  it(
    'builds events valid against ' +
      'aip.gitops.event/1 for a team file ' +
      'submit',
    () => {
      for (const event of buildAll(exampleCommand())) {
        expect(validateEvent(event)).toEqual({ valid: true, errors: [] })
      }
    }
  )

  it('builds valid events for a platform pin submit, from the command', () => {
    const command = pinCommand()

    expect(validateCommand(command)).toEqual({ valid: true, errors: [] })

    const events = buildAll(command)

    expect(events.map(({ status }) => status)).toEqual([
      'requested',
      'committed',
      'deploying',
      'deployed'
    ])

    for (const event of events) {
      expect(validateEvent(event)).toEqual({ valid: true, errors: [] })
      expect(event).toMatchObject({
        operationId: command.operationId,
        environment: 'infradev',
        team: 'platform',
        path: 'environments/infradev/platform.json',
        requestedBy: command.requestedBy,
        action: 'write',
        runAttempt: 1
      })
      expect(event.runUrl).toBe(
        `https://github.com/DEFRA/ai-platform-deployments/actions/runs/${event.runId}`
      )
    }
  })

  it(
    'carries one fake commit from ' +
      'committed onwards, applied at ' +
      'deployed',
    () => {
      const [requested, committed, deploying, deployed] = buildAll(pinCommand())

      expect(requested.commitSha).toBeUndefined()
      expect(committed.commitSha).toMatch(/^[0-9a-f]{40}$/)
      expect(deploying.commitSha).toBe(committed.commitSha)
      expect(deployed.commitSha).toBe(committed.commitSha)
      expect(deployed.appliedSha).toBe(committed.commitSha)
      expect(deployed.resources).toEqual([])
      expect(deploying.committedAt).toBe(committed.committedAt)
    }
  )

  it('uses one submit run and one apply run, with unique event IDs', () => {
    const events = buildAll(pinCommand())
    const [requested, committed, deploying, deployed] = events

    expect(committed.runId).toBe(requested.runId)
    expect(deployed.runId).toBe(deploying.runId)
    expect(deploying.runId).toBeGreaterThan(requested.runId)
    expect(new Set(events.map(({ eventId }) => eventId)).size).toBe(4)
    expect(requested.source).toBe('submit')
    expect(deploying.source).toBe('apply')
  })

  it('stamps each event when it is built', () => {
    const [requested, committed] = buildAll(pinCommand())

    expect(Date.parse(committed.timestamp)).toBeGreaterThan(
      Date.parse(requested.timestamp)
    )
  })

  it('builds valid events for an apply, with a commit time of its own', () => {
    const events = buildAll(applyCommand())

    expect(events.map(({ status }) => status)).toEqual([
      'deploying',
      'deployed'
    ])

    for (const event of events) {
      expect(validateEvent(event)).toEqual({ valid: true, errors: [] })
    }
  })

  it('keeps a null traceparent and CDP request ID null', () => {
    const [event] = buildAll(
      pinCommand({ traceparent: null, cdpRequestId: null })
    )

    expect(event).toMatchObject({ traceparent: null, cdpRequestId: null })
    expect(validateEvent(event).valid).toBe(true)
  })

  it('has no events for a command that leads to none', () => {
    expect(
      createEventBuilder(exampleCommand({ type: 'reconcile', state: 'active' }))
        .statuses
    ).toEqual([])
  })
})

describe('the event group of an operation', () => {
  it('is the operation, as the worker’s events publisher', () => {
    expect(eventGroupId({ operationId: OPERATION_ID })).toBe(OPERATION_ID)
  })
})

describe('playing the events of a command', () => {
  function setup (command, { failOn } = {}) {
    const calls = []
    const sleeps = []
    const logs = []
    const publish = vi.fn(async (event) => {
      if (event.status === failOn) {
        throw new Error('SNS is down')
      }

      calls.push(event)
    })
    const sleep = vi.fn(async (ms) => {
      sleeps.push(ms)
    })

    return {
      calls,
      sleeps,
      logs,
      publish,
      play: () =>
        playCommand({
          command,
          publish,
          sleep,
          intervalMs: 4000,
          log: (line) => logs.push(line)
        })
    }
  }

  it('publishes the events in pipeline order, an interval apart', async () => {
    const { calls, sleeps, logs, play } = setup(pinCommand())

    await play()

    expect(calls.map(({ status }) => status)).toEqual([
      'requested',
      'committed',
      'deploying',
      'deployed'
    ])
    expect(sleeps).toEqual([4000, 4000, 4000, 4000])
    expect(logs).toHaveLength(4)
    expect(logs[3]).toBe('Sent deployed for operation a0b1c2d3-pin-operation')
  })

  it('says so when there is nothing to send', async () => {
    const { calls, logs, play } = setup(
      exampleCommand({ type: 'reconcile', state: 'active' })
    )

    await play()

    expect(calls).toEqual([])
    expect(logs).toEqual([
      `Nothing to send for reconcile (operation ${OPERATION_ID})`
    ])
  })

  it(
    'stops at a publish failure, leaving the later events unsent',
    async () => {
      const { calls, play } = setup(pinCommand(), { failOn: 'deploying' })

      await expect(play()).rejects.toThrow('SNS is down')
      expect(calls.map(({ status }) => status)).toEqual([
        'requested',
        'committed'
      ])
    }
  )

  it('refuses to send an event that fails the schema', async () => {
    const { calls, play } = setup(
      pinCommand({ repository: 'not a repository' })
    )

    await expect(play()).rejects.toThrow(/^The requested event is not valid: /)
    expect(calls).toEqual([])
  })

  it('stops when the sleep is cut short', async () => {
    const calls = []

    await expect(
      playCommand({
        command: pinCommand(),
        publish: async (event) => calls.push(event),
        sleep: async () => {
          throw new Error('aborted')
        },
        intervalMs: 1,
        log: () => {}
      })
    ).rejects.toThrow('aborted')
    expect(calls).toEqual([])
  })
})

describe('taking a message from the queue', () => {
  function setup (body) {
    const logs = []
    const acknowledge = vi.fn(async () => {})
    const start = vi.fn()

    return {
      logs,
      acknowledge,
      start,
      take: () =>
        takeMessage({
          message: { Body: body },
          acknowledge,
          start,
          log: (line) => logs.push(line)
        })
    }
  }

  it(
    'deletes a valid command from the queue and starts its events',
    async () => {
      const command = pinCommand()
      const { logs, acknowledge, start, take } = setup(JSON.stringify(command))

      await take()

      expect(acknowledge).toHaveBeenCalledOnce()
      expect(start).toHaveBeenCalledWith(command)
      expect(logs).toEqual([
        'Received submit for operation a0b1c2d3-pin-operation ' +
          '(infradev/platform)'
      ])
    }
  )

  it('never logs the document', async () => {
    const { logs, take } = setup(
      JSON.stringify(pinCommand({ document: '{"secret":"do-not-log"}' }))
    )

    await take()

    expect(logs.join('\n')).not.toContain('do-not-log')
  })

  it('names the state of a reconcile', async () => {
    const { logs, take } = setup(
      JSON.stringify(exampleCommand({ type: 'reconcile', state: 'deploying' }))
    )

    await take()

    expect(logs[0]).toContain('Received reconcile from deploying')
  })

  it('drops a message that is not JSON, deleting it', async () => {
    const { logs, acknowledge, start, take } = setup('not json')

    await take()

    expect(acknowledge).toHaveBeenCalledOnce()
    expect(start).not.toHaveBeenCalled()
    expect(logs).toEqual(['Dropped a message that is not JSON'])
  })

  it('drops a command that fails the schema, saying where', async () => {
    const { logs, start, take } = setup(
      JSON.stringify(exampleCommand({ type: 'teleport' }))
    )

    await take()

    expect(start).not.toHaveBeenCalled()
    expect(logs[0]).toMatch(/^Dropped a command that is not valid: \/type /)
  })
})
