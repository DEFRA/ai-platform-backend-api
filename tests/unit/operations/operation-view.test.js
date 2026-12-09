import { FAILURE_CODES } from '../../../src/operations/operation-projection.js'
import {
  STEP_KEYS,
  toAdminOperationView,
  toOperationView
} from '../../../src/operations/operation-view.js'

const T = (minute) => `2026-11-12T10:${String(minute).padStart(2, '0')}:00.000Z`
const ADD = { entryId: 'e1', modelSlug: 'gpt-4o', change: 'add' }
const REMOVE = { entryId: 'e1', modelSlug: 'gpt-4o', change: 'remove' }
const LIMITS = { tokensPerMinute: 2000, requestsPerMinute: 30 }
const LIMITS_ITEM = { kind: 'limits', change: 'set', limits: LIMITS }

// An operation that went through `states`, one minute apart from minute 0.
function operationThrough (states, overrides = {}) {
  const history = states.map((state, index) => ({
    state,
    at: T(index),
    source: 'backend'
  }))

  return {
    _id: '0193a000-0000-7000-8000-0000000abcde',
    type: 'team-file.write',
    teamId: 'team-1',
    environment: 'infradev',
    state: states.at(-1),
    items: [ADD],
    history,
    gitops: {},
    attempt: 1,
    createdAt: T(0),
    updatedAt: T(states.length - 1),
    requestedByUserId: 'user-1',
    slot: 'active',
    ...overrides
  }
}

function statusesOf (view) {
  return view.steps.map(({ status }) => status)
}

describe('toOperationView', () => {
  test(
    'names the operation, its ' +
      'environment, state and times, and ' +
      'who asked',
    () => {
      const view = toOperationView(operationThrough(['requested']), {
        requesterName: 'Amelia Shaw'
      })

      expect(view).toMatchObject({
        id: '0193a000-0000-7000-8000-0000000abcde',
        environment: 'infradev',
        kind: 'model',
        state: 'requested',
        requestedBy: { name: 'Amelia Shaw' },
        createdAt: T(0),
        updatedAt: T(0),
        failureReason: null,
        runUrl: null,
        supportReference: 'AIP-ABCDE',
        open: true
      })
    }
  )

  test(
    'has no requester name for a change the platform made itself or a ' +
      'person who has left',
    () => {
      expect(
        toOperationView(operationThrough(['requested'])).requestedBy
      ).toBeNull()
    }
  )

  test('shows the five steps with the time each was reached', () => {
    const view = toOperationView(
      operationThrough(['requested', 'committed', 'deploying', 'deployed'])
    )

    expect(view.steps.map(({ key }) => key)).toEqual(STEP_KEYS)
    expect(view.steps.map(({ label }) => label)).toEqual([
      'Request received',
      'Checks passed',
      'Deploying',
      'Deployed',
      'Ready to use'
    ])
    expect(statusesOf(view)).toEqual([
      'done',
      'done',
      'done',
      'current',
      'todo'
    ])
    expect(view.steps.map(({ at }) => at)).toEqual([
      T(0),
      T(1),
      T(2),
      T(3),
      null
    ])
  })

  test.each([
    ['queued', ['queued'], ['current', 'todo', 'todo', 'todo', 'todo']],
    ['requested', ['requested'], ['current', 'todo', 'todo', 'todo', 'todo']],
    [
      'committed',
      ['requested', 'committed'],
      ['done', 'current', 'todo', 'todo', 'todo']
    ],
    [
      'verified',
      ['requested', 'committed', 'deploying', 'deployed', 'verified'],
      ['done', 'done', 'done', 'done', 'current']
    ],
    [
      'active',
      ['requested', 'committed', 'deploying', 'deployed', 'verified', 'active'],
      ['done', 'done', 'done', 'done', 'done']
    ],
    [
      'removed',
      ['requested', 'committed', 'deploying', 'deployed', 'removed'],
      ['done', 'done', 'done', 'done', 'done']
    ]
  ])(
    'marks the steps of an operation in the state %s',
    (_name, states, expected) => {
      const view = toOperationView(
        operationThrough(states, { slot: undefined })
      )

      expect(statusesOf(view)).toEqual(expected)
    }
  )

  test(
    'a step the operation went past without an event reads as reached at ' +
      'the next one',
    () => {
      const view = toOperationView(
        operationThrough(['requested', 'deployed', 'active'], {
          slot: undefined
        })
      )

      expect(view.steps.map(({ at }) => at)).toEqual([
        T(0),
        T(1),
        T(1),
        T(1),
        T(2)
      ])
    }
  )

  describe('a change that failed its checks', () => {
    const failed = operationThrough(['requested', 'checks-failed'], {
      slot: undefined,
      error: {
        code: FAILURE_CODES.CHECKS_FAILED,
        message: 'The team file is not valid',
        retryable: false
      },
      gitops: { submitRunUrl: 'https://github.com/DEFRA/x/actions/runs/1' }
    })

    test(
      'fails the checks step with the reason, the run and the support ' +
        'reference',
      () => {
        const view = toOperationView(failed)

        expect(statusesOf(view)).toEqual([
          'done',
          'failed',
          'todo',
          'todo',
          'todo'
        ])
        expect(view.steps[1].at).toBe(T(1))
        expect(view).toMatchObject({
          state: 'checks-failed',
          failureReason: 'The team file is not valid',
          runUrl: 'https://github.com/DEFRA/x/actions/runs/1',
          supportReference: 'AIP-ABCDE',
          open: false
        })
      }
    )
  })

  describe('a deployment that failed', () => {
    const states = ['requested', 'committed', 'deploying', 'deploy-failed']

    test('fails the deploying step and prefers the apply run', () => {
      const view = toOperationView(
        operationThrough(states, {
          slot: undefined,
          error: { code: FAILURE_CODES.DEPLOY_FAILED, retryable: false },
          gitops: {
            submitRunUrl: 'https://github.com/DEFRA/x/actions/runs/1',
            applyRunUrl: 'https://github.com/DEFRA/x/actions/runs/2'
          }
        })
      )

      expect(statusesOf(view)).toEqual([
        'done',
        'done',
        'failed',
        'todo',
        'todo'
      ])
      expect(view.steps[2].at).toBe(T(3))
      expect(view.failureReason).toBe('The deployment failed')
      expect(view.runUrl).toBe('https://github.com/DEFRA/x/actions/runs/2')
    })

    test(
      'fails the deployed step when the ' + 'resources could not be confirmed',
      () => {
        const view = toOperationView(
          operationThrough(
            [
              'requested',
              'committed',
              'deploying',
              'deployed',
              'deploy-failed'
            ],
            {
              slot: undefined,
              error: {
                code: FAILURE_CODES.VERIFY_FAILED,
                message: 'resource-not-succeeded'
              }
            }
          )
        )

        expect(statusesOf(view)).toEqual([
          'done',
          'done',
          'done',
          'failed',
          'todo'
        ])
        expect(view.failureReason).toMatch(/could not be confirmed/)
      }
    )

    test('says so when the revert failed too', () => {
      const view = toOperationView(
        operationThrough(states, {
          revertFailed: true,
          error: { code: FAILURE_CODES.DEPLOY_FAILED }
        })
      )

      expect(view.failureReason).toMatch(/reverting the change failed too/)
      expect(view.open).toBe(true)
    })
  })

  describe('a removal', () => {
    test(
      'that failed says the model is still deployed and quotes the ' +
        'reference',
      () => {
        const view = toOperationView(
          operationThrough(['requested', 'deploy-failed'], {
            type: 'team-file.remove',
            items: [REMOVE],
            slot: undefined,
            error: { code: FAILURE_CODES.DEPLOY_FAILED }
          })
        )

        expect(view.failureReason).toMatch(/still deployed.*AIP-ABCDE/)
        expect(view.changes).toEqual([
          { kind: 'model', change: 'remove', modelSlug: 'gpt-4o' }
        ])
      }
    )
  })

  describe('an operation that timed out', () => {
    test.each([
      ['requested', 1],
      ['committed', 2],
      ['deploying', 3],
      ['deployed', 4]
    ])('fails the step after %s, the one it was waiting for', (left, index) => {
      const states = ['requested', 'committed', 'deploying', 'deployed']
      const reached = states.slice(0, states.indexOf(left) + 1)
      const view = toOperationView(
        operationThrough([...reached, 'timed-out'], {
          leftState: left,
          slot: undefined,
          error: { code: FAILURE_CODES.TIMED_OUT }
        })
      )

      expect(view.steps.findIndex(({ status }) => status === 'failed')).toBe(
        index
      )
      expect(view.failureReason).toBe('The setup did not finish in time')
      expect(view.state).toBe('timed-out')
    })
  })

  describe('kind and changes', () => {
    test(
      'reads items with no kind as models, so an operation from before ' +
        'limits changes keeps working',
      () => {
        const view = toOperationView(operationThrough(['requested']))

        expect(view.kind).toBe('model')
        expect(view.changes).toEqual([
          { kind: 'model', change: 'add', modelSlug: 'gpt-4o' }
        ])
      }
    )

    test('names a limits change with the limits it asks for', () => {
      const view = toOperationView(
        operationThrough(['requested'], { items: [LIMITS_ITEM] })
      )

      expect(view.kind).toBe('limits')
      expect(view.changes).toEqual([
        { kind: 'limits', change: 'set', limits: LIMITS }
      ])
    })

    test(
      'is mixed when a waiting operation merged a model and a limits ' +
        'change',
      () => {
        const view = toOperationView(
          operationThrough(['queued'], { items: [ADD, LIMITS_ITEM] })
        )

        expect(view.kind).toBe('mixed')
        expect(view.changes).toHaveLength(2)
      }
    )

    test('is a revert for the platform undoing a failed change', () => {
      const view = toOperationView(
        operationThrough(['requested'], { type: 'team-file.revert' })
      )

      expect(view.kind).toBe('revert')
    })

    test('names the application of a federation item', () => {
      const view = toOperationView(
        operationThrough(['requested'], {
          items: [
            {
              kind: 'federation',
              entryId: 'f1',
              change: 'add',
              name: 'beta-api',
              federation: { host: 'cdp', name: 'beta-api', service: 'beta-api' }
            },
            {
              kind: 'federation',
              entryId: 'f2',
              change: 'remove',
              name: 'data-app',
              federation: {
                host: 'azure',
                name: 'data-app',
                principalId: '6f504113-6b64-43f2-ade9-242e05780007'
              }
            }
          ]
        })
      )

      expect(view.kind).toBe('federation')
      expect(view.changes).toEqual([
        {
          kind: 'federation',
          change: 'add',
          application: { name: 'beta-api', host: 'cdp', service: 'beta-api' }
        },
        {
          kind: 'federation',
          change: 'remove',
          application: {
            name: 'data-app',
            host: 'azure',
            principalId: '6f504113-6b64-43f2-ade9-242e05780007'
          }
        }
      ])
    })

    test('keeps the kind of an item it knows nothing more of', () => {
      const view = toOperationView(
        operationThrough(['requested'], {
          items: [{ kind: 'federation', entryId: 'f1', change: 'add' }]
        })
      )

      expect(view.changes).toEqual([{ kind: 'federation', change: 'add' }])
    })
  })

  test(
    'holds no personal data beyond the requester name, and never the ' +
      'document or the outbox',
    () => {
      const view = toOperationView(
        operationThrough(['requested'], {
          document: '{"secret":true}',
          outbox: [{ commandId: 'c1' }],
          requestedBy: 'entra:00000000-0000-0000-0000-000000000001',
          traceparent: '00-abc'
        }),
        { requesterName: 'Amelia Shaw' }
      )
      const text = JSON.stringify(view)

      expect(text).not.toMatch(/secret|commandId|entra:|traceparent|user-1/)
    }
  )

  test(
    'a deployment that recovered from a failure shows the time of the ' +
      'later success for its Deployed step',
    () => {
      const view = toOperationView(
        operationThrough(
          [
            'requested',
            'committed',
            'deploying',
            'deploy-failed',
            'deployed',
            'verified'
          ],
          { slot: undefined }
        )
      )

      expect(statusesOf(view)).toEqual([
        'done',
        'done',
        'done',
        'done',
        'current'
      ])
      // Not minute 3, the failure's.
      expect(view.steps.map(({ at }) => at)).toEqual([
        T(0),
        T(1),
        T(2),
        T(4),
        T(5)
      ])
    }
  )

  test(
    'an operation with no history ' +
      'still shows its first step at ' +
      'creation',
    () => {
      const view = toOperationView({
        ...operationThrough(['requested']),
        history: undefined
      })

      expect(view.steps[0]).toMatchObject({ status: 'current', at: T(0) })
    }
  )

  test(
    'a failed operation with an empty history has no time for its failed ' +
      'step',
    () => {
      const view = toOperationView(
        operationThrough(['checks-failed'], { history: [] })
      )

      expect(view.steps[1]).toMatchObject({ status: 'failed', at: null })
    }
  )

  test(
    'a timed-out operation that does not say where it was waiting for ' +
      'fails the checks',
    () => {
      const view = toOperationView(
        operationThrough(['requested', 'timed-out'], { leftState: undefined })
      )

      expect(statusesOf(view)).toEqual([
        'done',
        'failed',
        'todo',
        'todo',
        'todo'
      ])
    }
  )

  test(
    'an operation holding no items ' + 'is a model change with no ' + 'changes',
    () => {
      const none = toOperationView(
        operationThrough(['requested'], { items: [] })
      )
      const absent = toOperationView(
        operationThrough(['requested'], { items: undefined })
      )

      expect(none).toMatchObject({ kind: 'model', changes: [] })
      expect(absent).toMatchObject({ kind: 'model', changes: [] })
      expect(absent.failureReason).toBeNull()
    }
  )
})

describe('toAdminOperationView', () => {
  const PIN = {
    release: 'v0.15.0',
    previousRelease: 'v0.14.0',
    settings: 'v0.3.0',
    settingsSha: 'c'.repeat(40),
    previousSettings: 'v0.2.0',
    order: 'rollback',
    reason: 'Back out the plan change'
  }

  function pinThrough (states, overrides = {}) {
    return operationThrough(states, {
      type: 'pin.write',
      teamId: 'platform',
      items: [],
      pin: PIN,
      gitops: { applyRunUrl: 'https://github.com/DEFRA/x/actions/runs/7' },
      ...overrides
    })
  }

  test(
    'is the contract shape: id, type, environment, state, five steps, ' +
      'run, who asked, times and the pin',
    () => {
      const view = toAdminOperationView(
        pinThrough(['requested', 'committed', 'deploying']),
        { requesterName: 'Jo Bloggs', retryable: false }
      )

      expect(Object.keys(view).sort()).toEqual([
        'createdAt',
        'environment',
        'failure',
        'finishedAt',
        'id',
        'platform',
        'requestedByName',
        'retryable',
        'runUrl',
        'state',
        'steps',
        'type'
      ])
      expect(view).toMatchObject({
        id: '0193a000-0000-7000-8000-0000000abcde',
        type: 'pin.write',
        environment: 'infradev',
        state: 'deploying',
        failure: null,
        runUrl: 'https://github.com/DEFRA/x/actions/runs/7',
        retryable: false,
        requestedByName: 'Jo Bloggs',
        createdAt: T(0),
        finishedAt: null,
        platform: PIN
      })
      expect(view.steps.map(({ key }) => key)).toEqual(STEP_KEYS)
      expect(view.steps).toHaveLength(5)
    }
  )

  test(
    'carries the pin of a portal deployment, and null for an operation ' +
      'that is not one; a stored pin with no order has none, not a made-up ' +
      'in-order',
    () => {
      expect(
        toAdminOperationView(operationThrough(['requested'])).platform
      ).toBe(null)
      expect(
        toAdminOperationView(pinThrough(['requested'], { pin: undefined }))
          .platform
      ).toBe(null)
      expect(
        toAdminOperationView(
          pinThrough(['requested'], { pin: { release: 'v1.0.0' } })
        ).platform
      ).toEqual({
        release: 'v1.0.0',
        previousRelease: null,
        settings: null,
        settingsSha: null,
        previousSettings: null,
        order: null,
        settingsOrder: null,
        reason: null
      })
    }
  )

  test.each([
    ['earlier settings than the ones replaced', 'v0.1.0', 'rollback'],
    ['newer settings', 'v0.3.0', 'in-order']
  ])(
    'tells settingsOrder from the settings and the ones they replaced, ' +
      'never stored: %s',
    (_name, settings, expected) => {
      const { platform } = toAdminOperationView(
        pinThrough(['requested'], {
          pin: { ...PIN, settings, previousSettings: 'v0.2.0' }
        })
      )

      expect(platform.settingsOrder).toBe(expected)
    }
  )

  test(
    'carries the settings chosen with their commit and the settings they ' +
      'replaced, and null for a pin recorded before settings were chosen ' +
      '(P7a), never a made-up value',
    () => {
      const { platform } = toAdminOperationView(pinThrough(['requested']))
      const { platform: before } = toAdminOperationView(
        pinThrough(['requested'], {
          pin: {
            release: 'v0.15.0',
            previousRelease: 'v0.14.0',
            order: 'in-order',
            reason: null
          }
        })
      )

      expect(platform).toMatchObject({
        settings: 'v0.3.0',
        settingsSha: 'c'.repeat(40),
        previousSettings: 'v0.2.0'
      })
      expect(before).toMatchObject({
        settings: null,
        settingsSha: null,
        previousSettings: null
      })
    }
  )

  describe('what the apply put in the pin (Q3 A)', () => {
    function appliedThrough (applied) {
      return toAdminOperationView(pinThrough(['deployed'], { applied }))
        .platform
    }

    test(
      'names what was applied and is not replaced when it is the release, ' +
        'settings and commit chosen',
      () => {
        expect(
          appliedThrough({
            release: 'v0.15.0',
            settings: 'v0.3.0',
            settingsSha: 'c'.repeat(40),
            operationId: 'op-1'
          })
        ).toMatchObject({
          applied: {
            release: 'v0.15.0',
            settings: 'v0.3.0',
            settingsSha: 'c'.repeat(40)
          },
          replaced: false
        })
      }
    )

    test(
      'is replaced, naming the release that was applied, when a later pin ' +
        'was',
      () => {
        const platform = appliedThrough({
          release: 'v0.16.0',
          settings: null,
          operationId: 'op-2'
        })

        expect(platform).toMatchObject({
          release: 'v0.15.0',
          applied: { release: 'v0.16.0', settings: null, settingsSha: null },
          replaced: true
        })
        expect(Object.keys(platform.applied)).toEqual([
          'release',
          'settings',
          'settingsSha'
        ])
      }
    )

    test.each([
      [
        'other settings under the release chosen',
        { settings: 'v0.4.0', settingsSha: 'c'.repeat(40) }
      ],
      [
        'another commit under the settings chosen',
        { settings: 'v0.3.0', settingsSha: 'd'.repeat(40) }
      ],
      ['no settings at all', { settings: null, settingsSha: null }]
    ])(
      'is replaced when the release is the one chosen but the apply put in %s',
      (_name, settings) => {
        expect(
          appliedThrough({
            release: 'v0.15.0',
            ...settings,
            operationId: 'op-3'
          })
        ).toMatchObject({
          applied: { release: 'v0.15.0', ...settings },
          replaced: true
        })
      }
    )

    test(
      'sends neither applied nor replaced for an operation recorded ' +
        'before the apply was read',
      () => {
        const platform = appliedThrough(undefined)

        expect(platform).not.toHaveProperty('applied')
        expect(platform).not.toHaveProperty('replaced')
        expect(platform).toMatchObject({ release: 'v0.15.0' })
      }
    )

    test(
      'claims nothing when the apply was read and failed: applied null, ' +
        'not replaced',
      () => {
        expect(appliedThrough(null)).toMatchObject({
          applied: null,
          replaced: false
        })
      }
    )

    test(
      'has no settings or commit for ' +
        'an applied pin stored without ' +
        'them',
      () => {
        expect(appliedThrough({ release: 'v0.15.0' }).applied).toEqual({
          release: 'v0.15.0',
          settings: null,
          settingsSha: null
        })
      }
    )
  })

  test(
    'has no requester name when the person is unknown, and is not ' +
      'retryable unless told',
    () => {
      const view = toAdminOperationView(pinThrough(['requested']))

      expect(view.requestedByName).toBeNull()
      expect(view.retryable).toBe(false)
    }
  )

  test(
    'an open operation has no finish time; one that ended has the time of ' +
      'its last event',
    () => {
      const open = toAdminOperationView(pinThrough(['requested', 'committed']))
      const { slot, ...endedOperation } = pinThrough([
        'requested',
        'committed',
        'deploying',
        'deployed',
        'verified',
        'active'
      ])
      const ended = toAdminOperationView(endedOperation)

      expect(slot).toBe('active')
      expect(open.finishedAt).toBeNull()
      expect(ended.finishedAt).toBe(T(5))
      expect(ended.failure).toBeNull()
    }
  )

  test(
    'an operation with no slot that has not reached an end has no finish ' +
      'time',
    () => {
      const { slot: _slot, ...external } = pinThrough(['deploying'], {
        type: 'external.autoPin',
        pin: undefined
      })

      expect(toAdminOperationView(external).finishedAt).toBeNull()
    }
  )

  test(
    'falls back to the update time for ' + 'an ended operation with no history',
    () => {
      const { slot: _slot, ...ended } = pinThrough(['active'], {
        history: undefined,
        updatedAt: T(9)
      })

      expect(toAdminOperationView(ended).finishedAt).toBe(T(9))
    }
  )

  test.each([
    [
      'a refused check',
      ['requested', 'checks-failed'],
      {
        error: {
          code: FAILURE_CODES.CHECKS_FAILED,
          message: 'The plan would remove resources.',
          retryable: false
        }
      },
      {
        step: 'checks',
        code: 'checks-failed',
        reason: 'The plan would remove resources.'
      }
    ],
    [
      'a refusal because the pin moved',
      ['requested', 'checks-failed'],
      {
        error: {
          code: FAILURE_CODES.CHECKS_FAILED,
          message: 'The pin moved.',
          retryable: false,
          refusal: 'stale-revision'
        }
      },
      { step: 'checks', code: 'stale-revision', reason: 'The pin moved.' }
    ],
    [
      'a failed apply',
      ['requested', 'committed', 'deploying', 'deploy-failed'],
      {
        error: {
          code: FAILURE_CODES.DEPLOY_FAILED,
          message: 'apply failed',
          retryable: false
        }
      },
      {
        step: 'deploying',
        code: 'deploy-failed',
        reason: 'The deployment failed'
      }
    ],
    [
      'a timeout',
      ['requested', 'committed', 'timed-out'],
      {
        leftState: 'committed',
        error: {
          code: FAILURE_CODES.TIMED_OUT,
          message: 'Resubmission ran out',
          retryable: false
        }
      },
      {
        step: 'deploying',
        code: 'timed-out',
        reason: 'The setup did not finish in time'
      }
    ]
  ])(
    'shows %s as a failure with its step, code, reason, run and reference',
    (_name, states, extra, expected) => {
      const { slot: _slot, ...operation } = pinThrough(states, extra)
      const { failure } = toAdminOperationView(operation, { retryable: true })

      expect(failure).toEqual({
        ...expected,
        runUrl: 'https://github.com/DEFRA/x/actions/runs/7',
        reference: 'AIP-ABCDE'
      })
    }
  )

  test(
    'holds no document, outbox, trace ' + 'identifier or requester principal',
    () => {
      const view = toAdminOperationView(
        pinThrough(['requested'], {
          document: '{"release":"v0.15.0"}',
          outbox: [{ commandId: 'c1' }],
          traceparent: '00-abc',
          requestedBy: 'entra:1234'
        })
      )

      expect(JSON.stringify(view)).not.toMatch(
        /entra:|00-abc|commandId|document/
      )
    }
  )
})
