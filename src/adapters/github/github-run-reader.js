import { statusCodes } from '#/common/constants/status-codes.js'
import { createGithubAppClient } from '#/adapters/github/github-app-client.js'
import { createConditionalReader } from '#/adapters/github/github-conditional-reader.js'

// Read-only, down-scoped to the one repository a read targets.
export const RUN_READ_PERMISSIONS = {
  actions: 'read',
  contents: 'read',
  metadata: 'read'
}

const MAIN = 'main'
// The runs of a workflow read at a time while looking for the latest apply.
const RUNS_PAGE_SIZE = 30
// The most pages of runs looked through, so an environment that was never
// applied cannot cost a GitHub read for every run the workflow ever had. Past
// it the latest apply is taken as not found.
const MAX_RUN_PAGES = 10
// A report is written during its run, so it is never later than the run's last
// update; the margin covers the runner's clock being ahead of GitHub's.
const CLOCK_SKEW_MS = 60_000
// `base...head` with base the commit and head `main`: `ahead` means main has
// commits the commit lacks, so the commit is an ancestor of main.
const ON_MAIN_STATUSES = new Set(['ahead', 'identical'])

function parseRepo(fullName) {
  const [owner, repo] = fullName.split('/')
  return { owner, repo }
}

function timeOf(value) {
  const time = Date.parse(value)

  return Number.isNaN(time) ? null : time
}

// Whether a run could hold a report later than the latest found: one last
// updated before it (allowing for clock skew) cannot. A run that does not say
// when it was updated might have been.
function couldReportAfter(run, latest) {
  const best = timeOf(latest?.generatedAt)
  const updated = timeOf(run.updated_at)

  return best === null || updated === null || updated + CLOCK_SKEW_MS >= best
}

// A report is later than the latest only when it is strictly later, so of two
// at the same time the run created later stays. One with no time is later than
// nothing but never than a report with one.
function isLaterReport(report, latest) {
  if (!latest) {
    return true
  }

  const time = timeOf(report.generatedAt)
  const best = timeOf(latest.generatedAt)

  return time !== null && (best === null || time > best)
}

function toApply(report) {
  return {
    release: report.release,
    appliedSha: report.appliedSha,
    deployedAt: report.generatedAt,
    runUrl: report.run.url
  }
}

// The run report is uploaded unzipped (`archive: false`), so the download is
// the JSON file itself, whatever content type the storage host labels it.
function parseReport(data) {
  if (typeof data === 'string') {
    return JSON.parse(data)
  }

  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    return JSON.parse(Buffer.from(data).toString('utf8'))
  }

  return data
}

function toRun(run) {
  return {
    id: run.id,
    name: run.name,
    path: run.path,
    headBranch: run.head_branch,
    headSha: run.head_sha,
    status: run.status,
    conclusion: run.conclusion,
    event: run.event,
    runStartedAt: run.run_started_at,
    actor: run.actor?.login ?? null,
    triggeringActor: run.triggering_actor?.login ?? null,
    htmlUrl: run.html_url
  }
}

// Clients are built lazily, once per repository.
function createTargetResolver(createClient) {
  const clients = new Map()

  return function target(repository) {
    const { owner, repo } = parseRepo(repository)

    if (!clients.has(repository)) {
      clients.set(
        repository,
        createClient({
          repositoryNames: [repo],
          permissions: RUN_READ_PERMISSIONS
        })
      )
    }

    return { client: clients.get(repository), repo: { owner, repo } }
  }
}

// A missing resource reads as `fallback`; any other error propagates.
async function readOr({ target, reader }, fallback, repository, route, params) {
  const { client, repo } = target(repository)

  try {
    return await reader.read(client, route, { ...repo, ...params })
  } catch (error) {
    if (error.status === statusCodes.notFound) {
      return fallback
    }

    throw error
  }
}

async function readRunReport(access, { repository, runId, environment }) {
  const name = `run-report-${environment}.json`
  const { artifacts = [] } = await readOr(
    access,
    {},
    repository,
    'GET /repos/{owner}/{repo}/actions/runs/{run_id}/artifacts',
    { run_id: runId, name }
  )
  const artifact = artifacts.find(
    (candidate) => candidate.name === name && !candidate.expired
  )

  if (!artifact) {
    return null
  }

  const { client } = access.target(repository)
  const { data } = await client.request({
    method: 'GET',
    url: artifact.archive_download_url
  })

  return parseReport(data)
}

/**
 * Creates the GitHub reader for workflow runs, their run reports, commit
 * ancestry and actor permissions. It only ever reads. Repositories are
 * passed per call as `owner/name`; clients are built lazily, once per
 * repository, so this is safe to construct with GitHub config unset.
 * @param {object} [deps]
 * @param {typeof createGithubAppClient} [deps.createClient]
 * @param {ReturnType<typeof createConditionalReader>} [deps.reader]
 */
export function createGithubRunReader({
  createClient = createGithubAppClient,
  reader = createConditionalReader()
} = {}) {
  const access = { target: createTargetResolver(createClient), reader }

  return {
    /**
     * A workflow run, or null when it does not exist.
     * @param {{repository: string, runId: number}} params
     */
    async getRun({ repository, runId }) {
      const run = await readOr(
        access,
        null,
        repository,
        'GET /repos/{owner}/{repo}/actions/runs/{run_id}',
        { run_id: runId }
      )

      return run && toRun(run)
    },

    /**
     * The parsed `run-report-{environment}.json` artifact of a run, or null
     * when the run has no unexpired one.
     * @param {{repository: string, runId: number, environment: string}} params
     */
    async getRunReport(params) {
      return readRunReport(access, params)
    },

    /**
     * What the latest successful platform apply of an environment left: the
     * release it applied, that release's commit, when, and the run (D6's
     * fallback for an environment with no recorded operation). Looks through
     * the completed runs of the workflow on `main`, newest created first, a
     * page at a time, whatever their conclusion (a later job of the workflow
     * can fail after the platform applied), for the runs with a successful
     * `platform` run report for the environment (a run can be for another
     * environment or for the tenants state). The latest is the one whose
     * report is latest, not the newest created: a rerun of an older run
     * reports later. So after the first is found, the later pages are still
     * listed, but a run's report is read only when the run was updated after
     * the best report found (a run cannot report after its last update, give
     * or take clock skew). It stops when the runs are exhausted or
     * `MAX_RUN_PAGES` pages have been read (then what was found, or null).
     * @param {{repository: string, workflow: string, environment: string}} params
     * @returns {Promise<{release: string, appliedSha: string, deployedAt: string, runUrl: string}|null>}
     */
    async getLatestPlatformApply({ repository, workflow, environment }) {
      let latest = null

      for (let page = 1; page <= MAX_RUN_PAGES; page++) {
        const { workflow_runs: runs = [] } = await readOr(
          access,
          {},
          repository,
          'GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs',
          {
            workflow_id: workflow,
            status: 'completed',
            branch: MAIN,
            per_page: RUNS_PAGE_SIZE,
            page
          }
        ) // NOSONAR

        for (const run of runs) {
          if (!couldReportAfter(run, latest)) {
            continue
          }

          // Newest first, stopping nowhere: sequential on purpose, so a read
          // is only made for a run that could still be the latest.
          const report = await readRunReport(access, {
            repository,
            runId: run.id,
            environment
          }) // NOSONAR

          if (
            report?.state === 'platform' &&
            report.outcome === 'success' &&
            isLaterReport(report, latest)
          ) {
            latest = report
          }
        }

        if (runs.length < RUNS_PAGE_SIZE) {
          break
        }
      }

      return latest && toApply(latest)
    },

    /**
     * Whether a commit is on `main`: an ancestor of it, or its tip.
     * @param {{repository: string, sha: string}} params
     * @returns {Promise<boolean>}
     */
    async isOnMain({ repository, sha }) {
      const { status } = await readOr(
        access,
        {},
        repository,
        'GET /repos/{owner}/{repo}/compare/{basehead}',
        { basehead: `${sha}...${MAIN}`, per_page: 1 }
      )

      return ON_MAIN_STATUSES.has(status)
    },

    /**
     * A user's permission on a repository (`admin`, `write`, `read`,
     * `none`, ...), or null when GitHub does not know the user there.
     * @param {{repository: string, username: string}} params
     * @returns {Promise<string|null>}
     */
    async getActorPermission({ repository, username }) {
      const collaborator = await readOr(
        access,
        null,
        repository,
        'GET /repos/{owner}/{repo}/collaborators/{username}/permission',
        { username }
      )

      return collaborator?.permission ?? null
    }
  }
}
