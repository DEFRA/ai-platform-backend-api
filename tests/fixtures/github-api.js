// GitHub REST response shapes for the GitOps contract, one factory per
// endpoint. Each takes overrides; never share a returned object between
// tests. Shapes follow GitHub's REST reference for API version 2026-03-10
// (fields this backend reads only) and the run report from
// ai-platform-infra checks/src/run-report.js; none has yet been checked
// against a live response - do that in WS5 milestone M6 and note it here.

const REPOSITORY_URL = 'https://github.com/DEFRA/ai-platform-tenants'
// The workflow run the run reader looks up, and the apply run a run report
// belongs to.
const DISPATCHED_RUN_ID = 1001
const APPLY_RUN_ID = 2002

/**
 * Body of `GET .../actions/runs/{run_id}`.
 * @param {object} [overrides]
 */
function workflowRun (overrides = {}) {
  return {
    id: DISPATCHED_RUN_ID,
    status: 'in_progress',
    conclusion: null,
    html_url: `${REPOSITORY_URL}/actions/runs/${DISPATCHED_RUN_ID}`,
    ...overrides
  }
}

/**
 * Body of `GET .../compare/{base}...{head}`.
 * @param {'ahead'|'behind'|'diverged'|'identical'} status
 */
function comparison (status) {
  return { status, ahead_by: status === 'ahead' ? 1 : 0, commits: [] }
}

/**
 * Body of `GET .../actions/runs/{run_id}/artifacts?name=run-report-{env}.json`.
 * @param {object[]} [artifacts]
 */
function artifactList (
  artifacts = [
    {
      id: 77,
      name: 'run-report-infradev.json',
      expired: false,
      archive_download_url:
        'https://api.github.com/repos/DEFRA/ai-platform-tenants/actions/artifacts/77/zip'
    }
  ]
) {
  return { total_count: artifacts.length, artifacts }
}

/**
 * Body of `GET .../commits/{ref}`.
 * @param {object} [overrides]
 */
function commit (overrides = {}) {
  return { sha: 'merge-sha', parents: [{ sha: 'parent-sha' }], ...overrides }
}

/**
 * Body of `GET .../contents/{path}?ref=...` for a file.
 * @param {string} text
 */
function fileContents (text) {
  return {
    type: 'file',
    encoding: 'base64',
    content: Buffer.from(text).toString('base64')
  }
}

/**
 * A tenants run report, as `buildRunReport` writes it, listing one
 * operation and the `alpha` team's resources.
 * @param {object} [overrides]
 */
function runReport (overrides = {}) {
  return {
    schemaVersion: 1,
    repository: 'DEFRA/ai-platform-tenants',
    environment: 'infradev',
    state: 'tenants',
    release: 'v0.4.0',
    run: {
      id: APPLY_RUN_ID,
      attempt: 1,
      url: `${REPOSITORY_URL}/actions/runs/${APPLY_RUN_ID}`
    },
    outcome: 'success',
    appliedSha: 'merge-sha',
    baseSha: 'parent-sha',
    operations: [
      {
        sha: 'merge-sha',
        operationIds: ['0123456789abcdef01234567'],
        traceparent: null
      }
    ],
    changes: { total: { create: 3, update: 0, delete: 0, replace: 0 } },
    failingTeams: [],
    unattributedFailure: false,
    failures: [],
    outputs: {
      teams: {
        sensitive: false,
        value: {
          alpha: {
            project: {
              id:
                '/subscriptions/00000000-0000-0000-0000-000000000000/' +
                'resourceGroups/rg-placeholder/providers/' +
                'Microsoft.CognitiveServices/accounts/aif-placeholder/' +
                'projects/aip-alpha'
            }
          }
        }
      }
    },
    generatedAt: '2026-10-13T10:10:00.000Z',
    ...overrides
  }
}

/**
 * A `fetch` for a GitHub that never answers: the call settles only when the
 * signal it is given aborts (a client timeout), so a timeout is proved with no
 * timer to race and no socket for the HTTP mock to tear down mid-response
 * (undici asserts on that). The signal may already have aborted when the
 * request is made (a slow first call), or abort while it waits; either settles
 * the call. Given no signal the call never settles, so a test of a timeout
 * that was not set fails by timing out.
 * @param {string|URL|Request} _url
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<never>}
 */
function silentFetch (_url, { signal } = {}) {
  return new Promise((_resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }

    signal?.addEventListener('abort', () => reject(signal.reason), {
      once: true
    })
  })
}

export {
  artifactList,
  comparison,
  commit,
  fileContents,
  runReport,
  silentFetch,
  workflowRun
}
