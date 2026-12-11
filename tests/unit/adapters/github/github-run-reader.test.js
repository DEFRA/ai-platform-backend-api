import nock from 'nock'

import { createLogger } from '../../../../src/common/helpers/logging/logger.js'

vi.mock('../../../../src/common/helpers/logging/logger.js', () => ({
  createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn() }))
}))

// The repo's global test setup (.vite/setup-files.js) replaces global.fetch
// with vitest-fetch-mock for every file - undo that here so nock, which
// intercepts at the undici level, actually sees Octokit's requests.
const realFetch = globalThis.fetch

beforeAll(() => {
  vi.stubGlobal('fetch', realFetch)
})

afterAll(() => {
  vi.unstubAllGlobals()
})

const { createGithubRunReader, RUN_READ_PERMISSIONS } =
  await import('../../../../src/adapters/github/github-run-reader.js')
const { createGithubAppClient } =
  await import('../../../../src/adapters/github/github-app-client.js')
const github = await import('../../../fixtures/github-api.js')

const GITHUB_API = 'https://api.github.com'
const ARTIFACT_HOST = 'https://artifacts.example.test'
const REPOSITORY = 'DEFRA/ai-platform-tenants'
const TENANTS = '/repos/DEFRA/ai-platform-tenants'
const RUN_ID = 1001
const SHA = 'abc123'
const NOT_FOUND = { message: 'Not Found' }

function apiRun (overrides = {}) {
  return github.workflowRun({
    name: 'submit',
    path: '.github/workflows/submit.yml',
    head_branch: 'main',
    head_sha: SHA,
    event: 'workflow_dispatch',
    run_started_at: '2026-10-26T12:00:00Z',
    updated_at: '2026-10-26T12:05:00Z',
    actor: { login: 'octocat' },
    triggering_actor: { login: 'hubot' },
    ...overrides
  })
}

function replyWithArtifacts (artifacts) {
  return nock(GITHUB_API)
    .get(`${TENANTS}/actions/runs/${RUN_ID}/artifacts`)
    .query({ name: 'run-report-infradev.json' })
    .reply(200, artifacts)
}

function replyWithDownload (body, headers = {}) {
  nock(GITHUB_API)
    .get(`${TENANTS}/actions/artifacts/77/zip`)
    .reply(302, '', { location: `${ARTIFACT_HOST}/run-report-infradev.json` })

  return nock(ARTIFACT_HOST)
    .get('/run-report-infradev.json')
    .reply(200, body, headers)
}

function createReader (overrides = {}) {
  return createGithubRunReader(overrides)
}

afterEach(() => {
  nock.cleanAll()
})

describe('the GitHub run reader', () => {
  describe('reading a run', () => {
    test(
      'maps the run, naming actor and triggering actor by login',
      async () => {
        nock(GITHUB_API)
          .get(`${TENANTS}/actions/runs/${RUN_ID}`)
          .reply(200, apiRun({ status: 'completed', conclusion: 'success' }))

        await expect(
          createReader().getRun({ repository: REPOSITORY, runId: RUN_ID })
        ).resolves.toEqual({
          id: RUN_ID,
          name: 'submit',
          path: '.github/workflows/submit.yml',
          headBranch: 'main',
          headSha: SHA,
          status: 'completed',
          conclusion: 'success',
          event: 'workflow_dispatch',
          runStartedAt: '2026-10-26T12:00:00Z',
          actor: 'octocat',
          triggeringActor: 'hubot',
          htmlUrl: `https://github.com/DEFRA/ai-platform-tenants/actions/runs/${RUN_ID}`
        })
      }
    )

    test('names no actor when the run has none', async () => {
      nock(GITHUB_API)
        .get(`${TENANTS}/actions/runs/${RUN_ID}`)
        .reply(200, apiRun({ actor: null, triggering_actor: undefined }))

      const run = await createReader().getRun({
        repository: REPOSITORY,
        runId: RUN_ID
      })

      expect(run).toMatchObject({ actor: null, triggeringActor: null })
    })

    test('returns null for a run that does not exist', async () => {
      nock(GITHUB_API)
        .get(`${TENANTS}/actions/runs/${RUN_ID}`)
        .reply(404, NOT_FOUND)

      await expect(
        createReader().getRun({ repository: REPOSITORY, runId: RUN_ID })
      ).resolves.toBeNull()
    })

    test('propagates a server error', async () => {
      nock(GITHUB_API)
        .get(`${TENANTS}/actions/runs/${RUN_ID}`)
        .reply(502, { message: 'Bad Gateway' })

      await expect(
        createReader().getRun({ repository: REPOSITORY, runId: RUN_ID })
      ).rejects.toMatchObject({ status: 502 })
    })
  })

  describe('reading a run report', () => {
    const report = github.runReport()
    const params = {
      repository: REPOSITORY,
      runId: RUN_ID,
      environment: 'infradev'
    }

    test('logs artifact download timings, not the URL or body', async () => {
      replyWithArtifacts(github.artifactList())
      replyWithDownload(report, { 'content-type': 'application/json' })
      const reader = createReader()
      const logger = createLogger.mock.results.at(-1).value

      await expect(reader.getRunReport(params)).resolves.toEqual(report)

      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            action:
              'GET /repos/{owner}/{repo}/actions/artifacts/' +
              '{artifact_id}/{archive_format}',
            duration: expect.any(Number),
            outcome: 'success'
          }),
          http: { response: { status_code: 200 } }
        }),
        'GitHub read completed'
      )
      expect(JSON.stringify(logger.info.mock.calls)).not.toContain(
        ARTIFACT_HOST
      )
      expect(JSON.stringify(logger.info.mock.calls)).not.toContain(
        'operationIds'
      )
    })

    test.each([
      [
        'a binary download',
        Buffer.from(JSON.stringify(report)),
        'application/octet-stream'
      ],
      ['a text download', JSON.stringify(report), 'text/plain']
    ])('parses the artifact from %s', async (_label, body, contentType) => {
      replyWithArtifacts(github.artifactList())
      replyWithDownload(body, { 'content-type': contentType })

      await expect(createReader().getRunReport(params)).resolves.toEqual(report)
    })

    test('uses an already parsed JSON body as it is', async () => {
      replyWithArtifacts(github.artifactList())
      replyWithDownload(report, { 'content-type': 'application/json' })

      await expect(createReader().getRunReport(params)).resolves.toEqual(report)
    })

    test('returns null when the run has no run report artifact', async () => {
      replyWithArtifacts(github.artifactList([]))

      await expect(createReader().getRunReport(params)).resolves.toBeNull()
    })

    test('ignores an expired artifact and one with another name', async () => {
      const [artifact] = github.artifactList().artifacts

      replyWithArtifacts(
        github.artifactList([
          { ...artifact, expired: true },
          { ...artifact, id: 78, name: 'run-report-sandbox.json' }
        ])
      )

      await expect(createReader().getRunReport(params)).resolves.toBeNull()
    })

    test(
      'returns null when the artifact listing is empty of a list',
      async () => {
        replyWithArtifacts({})

        await expect(createReader().getRunReport(params)).resolves.toBeNull()
      }
    )

    test('returns null when the run does not exist', async () => {
      nock(GITHUB_API)
        .get(`${TENANTS}/actions/runs/${RUN_ID}/artifacts`)
        .query(true)
        .reply(404, NOT_FOUND)

      await expect(createReader().getRunReport(params)).resolves.toBeNull()
    })

    test('propagates a failed download', async () => {
      replyWithArtifacts(github.artifactList())
      nock(GITHUB_API)
        .get(`${TENANTS}/actions/artifacts/77/zip`)
        .reply(500, { message: 'Server Error' })

      await expect(createReader().getRunReport(params)).rejects.toMatchObject({
        status: 500
      })
    })

    describe('an artifact never changes, so it is downloaded once', () => {
      test('lists artifacts again but does not download again', async () => {
        const reader = createReader()

        replyWithArtifacts(github.artifactList())
        replyWithDownload(report, { 'content-type': 'application/json' })
        await expect(reader.getRunReport(params)).resolves.toEqual(report)

        replyWithArtifacts(github.artifactList())
        await expect(reader.getRunReport(params)).resolves.toEqual(report)
      })

      test('downloads the report of a rerun, a new artifact', async () => {
        const reader = createReader()
        const [artifact] = github.artifactList().artifacts
        const rerun = github.runReport({ generatedAt: '2026-12-01T00:00:00Z' })

        replyWithArtifacts(github.artifactList())
        replyWithDownload(report, { 'content-type': 'application/json' })
        await reader.getRunReport(params)

        replyWithArtifacts(github.artifactList([{ ...artifact, id: 78 }]))
        nock(GITHUB_API)
          .get(`${TENANTS}/actions/artifacts/78/zip`)
          .reply(200, rerun)

        await expect(reader.getRunReport(params)).resolves.toEqual(rerun)
      })

      test('hands each caller its own copy', async () => {
        const reader = createReader()

        replyWithArtifacts(github.artifactList())
        replyWithDownload(report, { 'content-type': 'application/json' })
        const first = await reader.getRunReport(params)

        first.release = 'changed'
        replyWithArtifacts(github.artifactList())

        await expect(reader.getRunReport(params)).resolves.toEqual(report)
      })

      test('never keeps a failed download', async () => {
        const reader = createReader()

        replyWithArtifacts(github.artifactList())
        nock(GITHUB_API)
          .get(`${TENANTS}/actions/artifacts/77/zip`)
          .reply(500, { message: 'Server Error' })
        await expect(reader.getRunReport(params)).rejects.toMatchObject({
          status: 500
        })

        replyWithArtifacts(github.artifactList())
        replyWithDownload(report, { 'content-type': 'application/json' })
        await expect(reader.getRunReport(params)).resolves.toEqual(report)
      })
    })
  })

  describe('reading the latest platform apply', () => {
    const DEPLOYMENTS_REPOSITORY = 'DEFRA/ai-platform-deployments'
    const DEPLOYMENTS = '/repos/DEFRA/ai-platform-deployments'
    const WORKFLOW_RUNS = `${DEPLOYMENTS}/actions/workflows/apply.yml/runs`
    const params = {
      repository: DEPLOYMENTS_REPOSITORY,
      workflow: 'apply.yml',
      environment: 'infradev'
    }

    // A run is its id, or the fields of it that differ (`{id, updated_at}`).
    function replyWithRuns (runs, page = 1) {
      return nock(GITHUB_API)
        .get(WORKFLOW_RUNS)
        .query({
          status: 'completed',
          branch: 'main',
          per_page: '30',
          page: String(page)
        })
        .reply(200, {
          total_count: runs.length,
          workflow_runs: runs.map((run) =>
            apiRun(typeof run === 'number' ? { id: run } : run)
          )
        })
    }

    function replyWithReport (runId, report) {
      nock(GITHUB_API)
        .get(`${DEPLOYMENTS}/actions/runs/${runId}/artifacts`)
        .query({ name: 'run-report-infradev.json' })
        .reply(
          200,
          github.artifactList([
            {
              id: runId,
              name: 'run-report-infradev.json',
              expired: false,
              archive_download_url:
                `${GITHUB_API}${DEPLOYMENTS}/actions/artifacts/${runId}/` +
                'zip'
            }
          ])
        )
      nock(GITHUB_API)
        .get(`${DEPLOYMENTS}/actions/artifacts/${runId}/zip`)
        .reply(200, report)
    }

    function platformReport (overrides = {}) {
      return github.runReport({
        repository: DEPLOYMENTS_REPOSITORY,
        state: 'platform',
        release: 'v0.14.0',
        appliedSha: 'c'.repeat(40),
        generatedAt: '2026-11-20T09:30:00.000Z',
        run: {
          id: 7,
          attempt: 1,
          url: 'https://github.com/DEFRA/ai-platform-deployments/actions/runs/7'
        },
        ...overrides
      })
    }

    test(
      'is the release, settings tag and commit, applied commit, time and ' +
        'run of the newest successful platform apply that left a report for ' +
        'the environment',
      async () => {
        replyWithRuns([30, 20])
        replyWithReport(
          30,
          platformReport({
            release: 'v0.14.0',
            settings: 'v0.4.0',
            settingsSha: 'd'.repeat(40)
          })
        )

        await expect(
          createReader().getLatestPlatformApply(params)
        ).resolves.toEqual({
          release: 'v0.14.0',
          settings: 'v0.4.0',
          settingsSha: 'd'.repeat(40),
          appliedSha: 'c'.repeat(40),
          deployedAt: '2026-11-20T09:30:00.000Z',
          runUrl:
            'https://github.com/DEFRA/ai-platform-deployments/actions/runs/7'
        })
      }
    )

    test(
      'has null settings and commit when the report predates them (the ' +
        'report carries none)',
      async () => {
        replyWithRuns([30])
        replyWithReport(30, platformReport({ release: 'v0.14.0' }))

        await expect(
          createReader().getLatestPlatformApply(params)
        ).resolves.toMatchObject({
          release: 'v0.14.0',
          settings: null,
          settingsSha: null
        })
      }
    )

    test(
      'has a null commit when the ' +
        'report names settings but no ' +
        'commit',
      async () => {
        replyWithRuns([30])
        replyWithReport(
          30,
          platformReport({ release: 'v0.14.0', settings: 'v0.4.0' })
        )

        await expect(
          createReader().getLatestPlatformApply(params)
        ).resolves.toMatchObject({ settings: 'v0.4.0', settingsSha: null })
      }
    )

    test(
      'passes over a run with no report for the environment (another ' +
        'environment applied), and a report of the tenants state or a ' +
        'failed outcome',
      async () => {
        replyWithRuns([40, 30, 20, 10])
        replyWithReport(40, platformReport({ outcome: 'failure' }))
        nock(GITHUB_API)
          .get(`${DEPLOYMENTS}/actions/runs/30/artifacts`)
          .query(true)
          .reply(200, github.artifactList([]))
        replyWithReport(20, platformReport({ state: 'tenants' }))
        replyWithReport(10, platformReport({ release: 'v0.12.0' }))

        await expect(
          createReader().getLatestPlatformApply(params)
        ).resolves.toMatchObject({
          release: 'v0.12.0'
        })
      }
    )

    test(
      'reads the completed runs whatever their conclusion, so a ' +
        'successful platform apply in a workflow that failed later is found',
      async () => {
        replyWithRuns([{ id: 30, conclusion: 'failure' }])
        replyWithReport(30, platformReport({ release: 'v0.14.0' }))

        await expect(
          createReader().getLatestPlatformApply(params)
        ).resolves.toMatchObject({ release: 'v0.14.0' })
      }
    )

    describe(
      'when a run was rerun, so the runs are not in the order they ' +
        'reported',
      () => {
        const minutes = (minute) => `2026-11-20T09:${minute}:00.000Z`

        test(
          'is the report with the latest time, even when an older run (by ' +
            'id) holds it',
          async () => {
            replyWithRuns([
              { id: 30, updated_at: minutes('10') },
              { id: 20, updated_at: minutes('40') }
            ])
            replyWithReport(
              30,
              platformReport({ release: 'v0.14.0', generatedAt: minutes('10') })
            )
            replyWithReport(
              20,
              platformReport({ release: 'v0.15.0', generatedAt: minutes('40') })
            )

            await expect(
              createReader().getLatestPlatformApply(params)
            ).resolves.toMatchObject({
              release: 'v0.15.0',
              deployedAt: minutes('40')
            })
          }
        )

        test(
          'keeps the newer run when two reports have the same time',
          async () => {
            replyWithRuns([
              { id: 30, updated_at: minutes('10') },
              { id: 20, updated_at: minutes('10') }
            ])
            replyWithReport(
              30,
              platformReport({ release: 'v0.14.0', generatedAt: minutes('10') })
            )
            replyWithReport(
              20,
              platformReport({ release: 'v0.15.0', generatedAt: minutes('10') })
            )

            await expect(
              createReader().getLatestPlatformApply(params)
            ).resolves.toMatchObject({ release: 'v0.14.0' })
          }
        )

        test(
          'reads no report of a run that was last updated before the report ' +
            'found, but looks on through the later pages for one that was ' +
            'rerun',
          async () => {
            const settled = Array.from({ length: 30 }, (_, index) => ({
              id: 130 - index,
              updated_at:
                index === 0 ? minutes('10') : '2026-11-19T08:00:00.000Z'
            }))

            replyWithRuns(settled, 1)
            replyWithRuns([{ id: 50, updated_at: minutes('40') }], 2)
            replyWithReport(
              130,
              platformReport({ release: 'v0.14.0', generatedAt: minutes('10') })
            )
            replyWithReport(
              50,
              platformReport({ release: 'v0.15.0', generatedAt: minutes('40') })
            )

            // No artifact list is set up for the 29 settled runs behind the
            // match:
            // a request for one would fail the call.
            await expect(
              createReader().getLatestPlatformApply(params)
            ).resolves.toMatchObject({ release: 'v0.15.0' })
          }
        )

        test(
          'reads a run with no update ' +
            'time, as it might have been ' +
            'rerun',
          async () => {
            replyWithRuns([
              { id: 30, updated_at: minutes('10') },
              { id: 20, updated_at: undefined }
            ])
            replyWithReport(
              30,
              platformReport({ release: 'v0.14.0', generatedAt: minutes('10') })
            )
            replyWithReport(
              20,
              platformReport({ release: 'v0.15.0', generatedAt: minutes('40') })
            )

            await expect(
              createReader().getLatestPlatformApply(params)
            ).resolves.toMatchObject({ release: 'v0.15.0' })
          }
        )

        // The user's choice (R3-1, option A): after the first report is found,
        // one more page of runs is looked through for a rerun, then it stops.
        describe('after the first report is found', () => {
          const settled = (page) =>
            Array.from({ length: 30 }, (_, index) => ({
              id: page * 1000 + index,
              updated_at: '2026-11-19T08:00:00.000Z'
            }))

          function matchOnPageOne () {
            replyWithRuns(
              [{ id: 900, updated_at: minutes('10') }, ...settled(1).slice(1)],
              1
            )
            replyWithReport(
              900,
              platformReport({ release: 'v0.14.0', generatedAt: minutes('10') })
            )
          }

          test(
            'lists one more page of runs and no further, however many full ' +
              'pages follow',
            async () => {
              matchOnPageOne()

              const pageTwo = replyWithRuns(settled(2), 2)
              const laterPages = Array.from({ length: 8 }, (_, index) =>
                replyWithRuns(settled(index + 3), index + 3)
              )

              await expect(
                createReader().getLatestPlatformApply(params)
              ).resolves.toMatchObject({ release: 'v0.14.0' })
              expect(pageTwo.isDone()).toBe(true)
              expect(laterPages.map((page) => page.isDone())).toEqual(
                Array(8).fill(false)
              )
            }
          )

          test(
            'still finds a report of a rerun on that next page',
            async () => {
              matchOnPageOne()
              replyWithRuns(
                [...settled(2).slice(1), { id: 50, updated_at: minutes('40') }],
                2
              )
              replyWithReport(
                50,
                platformReport({
                  release: 'v0.15.0',
                  generatedAt: minutes('40')
                })
              )

              await expect(
                createReader().getLatestPlatformApply(params)
              ).resolves.toMatchObject({ release: 'v0.15.0' })
            }
          )

          test(
            'does not look on to a third page, so a later report there is ' +
              'not read (the trade-off)',
            async () => {
              matchOnPageOne()
              replyWithRuns(settled(2), 2)

              const pageThree = replyWithRuns(
                [{ id: 50, updated_at: minutes('50') }],
                3
              )

              replyWithReport(
                50,
                platformReport({
                  release: 'v0.16.0',
                  generatedAt: minutes('50')
                })
              )

              await expect(
                createReader().getLatestPlatformApply(params)
              ).resolves.toMatchObject({ release: 'v0.14.0' })
              expect(pageThree.isDone()).toBe(false)
            }
          )

          test(
            'looks through every page up to the cap while no report has ' +
              'been found, then one more once one is',
            async () => {
              for (let page = 1; page <= 4; page++) {
                replyWithRuns(settled(page), page)
              }
              nock(GITHUB_API)
                .get(/\/actions\/runs\/[1-4]\d{3}\/artifacts$/)
                .query(true)
                .times(120)
                .reply(200, github.artifactList([]))
              replyWithRuns(
                [
                  { id: 900, updated_at: minutes('10') },
                  ...settled(5).slice(1)
                ],
                5
              )
              replyWithReport(
                900,
                platformReport({
                  release: 'v0.14.0',
                  generatedAt: minutes('10')
                })
              )
              replyWithRuns(settled(6), 6)

              const pageSeven = replyWithRuns(settled(7), 7)

              await expect(
                createReader().getLatestPlatformApply(params)
              ).resolves.toMatchObject({ release: 'v0.14.0' })
              expect(pageSeven.isDone()).toBe(false)
            },
            60_000
          )
        })
      }
    )

    test(
      'goes on to the next page of runs when a whole page holds no report ' +
        'for the environment',
      async () => {
        const newerRuns = Array.from({ length: 30 }, (_, index) => 130 - index)

        replyWithRuns(newerRuns, 1)
        nock(GITHUB_API)
          .get(/\/actions\/runs\/1[0-3]\d\/artifacts$/)
          .query(true)
          .times(30)
          .reply(200, github.artifactList([]))
        replyWithRuns([5], 2)
        replyWithReport(5, platformReport({ release: 'v0.12.0' }))

        await expect(
          createReader().getLatestPlatformApply(params)
        ).resolves.toMatchObject({ release: 'v0.12.0' })
      },
      20_000
    ) // thirty-one answered requests in a row: ample under a loaded CI runner

    test(
      'stops at 10 pages of runs and is null, never reading a report ' +
        'behind them',
      async () => {
        for (let page = 1; page <= 10; page++) {
          replyWithRuns(
            Array.from({ length: 30 }, (_, index) => page * 1000 + index),
            page
          )
        }
        nock(GITHUB_API)
          .get(/\/actions\/runs\/\d+\/artifacts$/)
          .query(true)
          .times(300)
          .reply(200, github.artifactList([]))
        const beyondTheCap = replyWithRuns([5], 11)

        replyWithReport(5, platformReport({ release: 'v0.12.0' }))

        await expect(
          createReader().getLatestPlatformApply(params)
        ).resolves.toBeNull()
        expect(beyondTheCap.isDone()).toBe(false)
      },
      60_000
    ) // three hundred and one answered requests in a row

    test(
      'stops at the first page that is not full and is null when no run ' +
        'reported',
      async () => {
        replyWithRuns([30])
        nock(GITHUB_API)
          .get(`${DEPLOYMENTS}/actions/runs/30/artifacts`)
          .query(true)
          .reply(200, github.artifactList([]))

        await expect(
          createReader().getLatestPlatformApply(params)
        ).resolves.toBeNull()
      }
    )

    describe('overlapping the next page with the reports of this one', () => {
      const PAGE_SIZE = 30

      // A reader whose workflow-run pages answer at once and whose artifact
      // lists wait for `openGate`, so what is asked while reports are being
      // read can be seen.
      function createGatedReader (pages) {
        let openGate
        const gate = new Promise((resolve) => {
          openGate = resolve
        })
        const asked = []
        const reader = {
          read: vi.fn(async (_client, route, requested) => {
            if (route.includes('/workflows/')) {
              asked.push(`runs page ${requested.page}`)

              return { workflow_runs: pages[requested.page - 1] ?? [] }
            }

            asked.push('artifacts')
            await gate

            return { artifacts: [] }
          })
        }

        return {
          asked,
          openGate,
          reportReader: createGithubRunReader({
            createClient: () => ({}),
            reader
          })
        }
      }

      function runs (count, from = 1) {
        return Array.from({ length: count }, (_, index) =>
          apiRun({ id: from + index })
        )
      }

      test('reads the next page while reports are being read', async () => {
        const { asked, openGate, reportReader } = createGatedReader([
          runs(PAGE_SIZE),
          runs(2, 100)
        ])

        const latest = reportReader.getLatestPlatformApply(params)

        await vi.waitFor(() => expect(asked).toContain('runs page 2'))
        expect(asked.filter((read) => read === 'artifacts')).toHaveLength(1)

        openGate()
        await expect(latest).resolves.toBeNull()
      })

      test('asks for no further page after one that is not full', async () => {
        const { asked, openGate, reportReader } = createGatedReader([runs(3)])

        openGate()
        await reportReader.getLatestPlatformApply(params)

        expect(asked.filter((read) => read.startsWith('runs'))).toEqual([
          'runs page 1'
        ])
      })

      test('asks for no page past the cap', async () => {
        const full = Array.from({ length: 12 }, () => runs(PAGE_SIZE))
        const { asked, openGate, reportReader } = createGatedReader(full)

        openGate()
        await reportReader.getLatestPlatformApply(params)

        expect(asked.filter((read) => read.startsWith('runs'))).toHaveLength(10)
      })

      test('raises a failed next-page read where it is used', async () => {
        const reader = {
          read: vi.fn(async (_client, route, requested) => {
            if (route.includes('/workflows/') && requested.page === 2) {
              throw Object.assign(new Error('Bad Gateway'), { status: 502 })
            }

            return route.includes('/workflows/')
              ? { workflow_runs: runs(PAGE_SIZE) }
              : { artifacts: [] }
          })
        }

        await expect(
          createGithubRunReader({
            createClient: () => ({}),
            reader
          }).getLatestPlatformApply(params)
        ).rejects.toMatchObject({ status: 502 })
      })
    })

    test.each([
      ['no completed run', []],
      ['a run whose report says it did not succeed', [30]]
    ])('is null for %s', async (_name, ids) => {
      replyWithRuns(ids)

      if (ids.length > 0) {
        replyWithReport(30, platformReport({ outcome: 'failure' }))
      }

      await expect(
        createReader().getLatestPlatformApply(params)
      ).resolves.toBeNull()
    })

    test('is null when the workflow does not exist', async () => {
      nock(GITHUB_API).get(WORKFLOW_RUNS).query(true).reply(404, NOT_FOUND)

      await expect(
        createReader().getLatestPlatformApply(params)
      ).resolves.toBeNull()
    })

    test('propagates a server error', async () => {
      nock(GITHUB_API)
        .get(WORKFLOW_RUNS)
        .query(true)
        .reply(502, { message: 'Bad Gateway' })

      await expect(
        createReader().getLatestPlatformApply(params)
      ).rejects.toMatchObject({
        status: 502
      })
    })
  })

  describe('checking that a commit is on main', () => {
    test.each([
      ['ahead', true],
      ['identical', true],
      ['behind', false],
      ['diverged', false]
    ])('compares the commit to main: %s is %s', async (status, expected) => {
      const scope = nock(GITHUB_API)
        .get(`${TENANTS}/compare/${SHA}...main`)
        .query({ per_page: 1 })
        .reply(200, github.comparison(status))

      await expect(
        createReader().isOnMain({ repository: REPOSITORY, sha: SHA })
      ).resolves.toBe(expected)
      expect(scope.isDone()).toBe(true)
    })

    test('is false for a commit GitHub does not know', async () => {
      nock(GITHUB_API)
        .get(`${TENANTS}/compare/${SHA}...main`)
        .query(true)
        .reply(404, NOT_FOUND)

      await expect(
        createReader().isOnMain({ repository: REPOSITORY, sha: SHA })
      ).resolves.toBe(false)
    })
  })

  describe('looking up the permission of an actor', () => {
    test.each(['admin', 'write', 'read', 'none'])(
      'returns the %s permission',
      async (permission) => {
        nock(GITHUB_API)
          .get(`${TENANTS}/collaborators/octocat/permission`)
          .reply(200, { permission, user: { login: 'octocat' } })

        await expect(
          createReader().getActorPermission({
            repository: REPOSITORY,
            username: 'octocat'
          })
        ).resolves.toBe(permission)
      }
    )

    test('returns null for a user GitHub does not know', async () => {
      nock(GITHUB_API)
        .get(`${TENANTS}/collaborators/ghost/permission`)
        .reply(404, NOT_FOUND)

      await expect(
        createReader().getActorPermission({
          repository: REPOSITORY,
          username: 'ghost'
        })
      ).resolves.toBeNull()
    })

    test('returns null when the response names no permission', async () => {
      nock(GITHUB_API)
        .get(`${TENANTS}/collaborators/octocat/permission`)
        .reply(200, {})

      await expect(
        createReader().getActorPermission({
          repository: REPOSITORY,
          username: 'octocat'
        })
      ).resolves.toBeNull()
    })
  })

  describe('building the GitHub clients', () => {
    test('builds one read-only client per repository, lazily', async () => {
      const createClient = vi.fn(createGithubAppClient)
      const reader = createReader({ createClient })

      expect(createClient).not.toHaveBeenCalled()

      nock(GITHUB_API)
        .persist()
        .get(/\/actions\/runs\/\d+$/)
        .reply(200, apiRun())

      await reader.getRun({ repository: REPOSITORY, runId: RUN_ID })
      await reader.getRun({ repository: REPOSITORY, runId: 1002 })
      await reader.getRun({
        repository: 'DEFRA/ai-platform-deployments',
        runId: RUN_ID
      })

      expect(RUN_READ_PERMISSIONS).toEqual({
        actions: 'read',
        contents: 'read',
        metadata: 'read'
      })
      expect(Object.values(RUN_READ_PERMISSIONS)).not.toContain('write')
      expect(createClient.mock.calls).toEqual([
        [
          {
            repositoryNames: ['ai-platform-tenants'],
            permissions: RUN_READ_PERMISSIONS
          }
        ],
        [
          {
            repositoryNames: ['ai-platform-deployments'],
            permissions: RUN_READ_PERMISSIONS
          }
        ]
      ])
    })
  })

  test('only ever sends GET requests', async () => {
    const writes = []
    const methods = []
    const reads = nock(GITHUB_API).persist()

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
      nock(GITHUB_API)
        .persist()
        .intercept(/.*/, method)
        .reply((request) => {
          writes.push(`${request.method} ${new URL(request.url).pathname}`)
          return [500, { message: 'a reader must not write' }]
        })
    }

    reads.on('request', (request) => methods.push(request.method))
    reads.get(/\/actions\/runs\/\d+$/).reply(200, apiRun())
    reads
      .get(/\/artifacts$/)
      .query(true)
      .reply(200, github.artifactList())
    reads
      .get(/\/artifacts\/77\/zip$/)
      .reply(200, JSON.stringify(github.runReport()))
    reads
      .get(/\/compare\//)
      .query(true)
      .reply(200, github.comparison('ahead'))
    reads.get(/\/permission$/).reply(200, { permission: 'write' })

    const reader = createReader()

    await reader.getRun({ repository: REPOSITORY, runId: RUN_ID })
    await reader.getRunReport({
      repository: REPOSITORY,
      runId: RUN_ID,
      environment: 'infradev'
    })
    await reader.isOnMain({ repository: REPOSITORY, sha: SHA })
    await reader.getActorPermission({
      repository: REPOSITORY,
      username: 'octocat'
    })

    expect(methods).toHaveLength(5)
    expect(new Set(methods)).toEqual(new Set(['GET']))
    expect(writes).toEqual([])
  })
})
