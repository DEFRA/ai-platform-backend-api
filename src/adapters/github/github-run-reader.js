import { statusCodes } from '../../common/constants/status-codes.js'
import { createTtlCache } from '../../common/helpers/ttl-cache.js'
import { createGithubAppClient } from './github-app-client.js'
import {
  createConditionalReader,
  isNotFound
} from './github-conditional-reader.js'

// Read-only, down-scoped to the one repository a read targets.
const RUN_READ_PERMISSIONS = {
  actions: 'read',
  contents: 'read',
  metadata: 'read'
}

const MAIN = 'main'
// The run reports kept by artifact id, the newest; a report is a few hundred
// bytes, and a run of the platform workflow makes one for each environment.
const MAX_CACHED_REPORTS = 200
// The runs of a workflow read at a time while looking for the latest apply.
const RUNS_PAGE_SIZE = 30
// The most pages of runs looked through, so an environment that was never
// applied cannot cost a GitHub read for every run the workflow ever had. Past
// it the latest apply is taken as not found.
const MAX_RUN_PAGES = 10
// Once a report is found, this many more pages are looked through for a rerun
// of an older run that reported later (the user's choice, 2 Dec 2026: one),
// then the search stops: a rerun further back than that is not seen.
const PAGES_AFTER_MATCH = 1
// A report is written during its run, so it is never later than the run's last
// update; the margin covers the runner's clock being ahead of GitHub's.
const CLOCK_SKEW_MS = 60_000
// `base...head` with base the commit and head `main`: `ahead` means main has
// commits the commit lacks, so the commit is an ancestor of main.
const ON_MAIN_STATUSES = new Set(['ahead', 'identical'])
const ARTIFACT_DOWNLOAD_ROUTE =
  'GET /repos/{owner}/{repo}/actions/artifacts/{artifact_id}/{archive_format}'

function parseRepo (fullName) {
  const [owner, repo] = fullName.split('/')
  return { owner, repo }
}

function timeOf (value) {
  const time = Date.parse(value)

  return Number.isNaN(time) ? null : time
}

// Whether a run could hold a report later than the latest found: one last
// updated before it (allowing for clock skew) cannot. A run that does not say
// when it was updated might have been.
function couldReportAfter (run, latest) {
  const best = timeOf(latest?.generatedAt)
  const updated = timeOf(run.updated_at)

  return best === null || updated === null || updated + CLOCK_SKEW_MS >= best
}

// A report is later than the latest only when it is strictly later, so of two
// at the same time the run created later stays. One with no time is later than
// nothing but never than a report with one.
function isLaterReport (report, latest) {
  if (!latest) {
    return true
  }

  const time = timeOf(report.generatedAt)
  const best = timeOf(latest.generatedAt)

  return time !== null && (best === null || time > best)
}

function toApply (report) {
  return {
    release: report.release,
    settings: typeof report.settings === 'string' ? report.settings : null,
    settingsSha:
      typeof report.settingsSha === 'string' ? report.settingsSha : null,
    appliedSha: report.appliedSha,
    deployedAt: report.generatedAt,
    runUrl: report.run.url
  }
}

// One page of the completed runs of a workflow on `main`, newest created first.
async function readRunsPage (access, { repository, workflow, page }) {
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
  )

  return runs
}

function isSuccessfulPlatformReport (report) {
  return report?.state === 'platform' && report.outcome === 'success'
}

// The later of `latest` and the successful platform reports of the runs given.
// Sequential on purpose: a report is read only for a run that could still
// hold one later than the best found so far.
async function latestReportOf (access, { runs, latest, ...target }) {
  let best = latest

  for (const run of runs) {
    if (couldReportAfter(run, best)) {
      const query = { ...target, runId: run.id }
      const report = await readRunReport(access, query) // NOSONAR

      if (isSuccessfulPlatformReport(report) && isLaterReport(report, best)) {
        best = report
      }
    }
  }

  return best
}

// The latest successful platform apply the runs hold a report of, page after
// page until the first page that is not full, the page after
// `PAGES_AFTER_MATCH`
// past the first report found, or `MAX_RUN_PAGES`.
async function latestPlatformApply (
  access,
  { repository, workflow, environment }
) {
  const readPage = (page) =>
    readRunsPage(access, { repository, workflow, page })
  let latest = null
  let matchedOn = null
  let lastPage = false
  let pending = readPage(1)

  for (let page = 1; page <= lastPageToRead(matchedOn) && !lastPage; page++) {
    const runs = await pending // NOSONAR
    lastPage = runs.length < RUNS_PAGE_SIZE

    // The next page is read while this page's reports are, not after: it is
    // read next whatever they hold (a report found here still reads one more
    // page), so no read is added, only overlapped. A failure of it is raised
    // where the page is used, not as an unhandled rejection.
    pending =
      !lastPage && page < lastPageToRead(matchedOn) ? readPage(page + 1) : null
    pending?.catch(() => {})

    const known = { runs, latest, repository, environment }

    latest = await latestReportOf(access, known) // NOSONAR
    matchedOn ??= latest ? page : null
  }

  return latest && toApply(latest)
}

// Every page up to the cap while nothing is found, then only the few after the
// page of the first report.
function lastPageToRead (matchedOn) {
  return matchedOn === null
    ? MAX_RUN_PAGES
    : Math.min(MAX_RUN_PAGES, matchedOn + PAGES_AFTER_MATCH)
}

// The run report is uploaded unzipped (`archive: false`), so the download is
// the JSON file itself, whatever content type the storage host labels it.
function parseReport (data) {
  if (typeof data === 'string') {
    return JSON.parse(data)
  }

  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    return JSON.parse(Buffer.from(data).toString('utf8'))
  }

  return data
}

function toRun (run) {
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
function createTargetResolver (createClient) {
  const clients = new Map()

  return function target (repository) {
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
async function readOr (
  { target, reader },
  fallback,
  repository,
  route,
  params
) {
  const { client, repo } = target(repository)

  try {
    return await reader.read(
      client,
      route,
      { ...repo, ...params },
      { isExpectedStatus: isNotFound }
    )
  } catch (error) {
    if (error.status === statusCodes.notFound) {
      return fallback
    }

    throw error
  }
}

async function readRunReport (access, { repository, runId, environment }) {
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

  // An artifact is never changed once uploaded (a rerun uploads a new one, with
  // a new id), so its report is downloaded once, the listing above being the
  // read that finds a new one. Each caller gets its own copy.
  const report = await access.reports.get(`${repository}#${artifact.id}`, () =>
    downloadReport(access, repository, artifact.id)
  )

  return structuredClone(report)
}

async function downloadReport (access, repository, artifactId) {
  const { client, repo } = access.target(repository)
  const data = await access.reader.read(client, ARTIFACT_DOWNLOAD_ROUTE, {
    ...repo,
    artifact_id: artifactId,
    archive_format: 'zip'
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
function createGithubRunReader ({
  createClient = createGithubAppClient,
  reader = createConditionalReader()
} = {}) {
  const access = {
    target: createTargetResolver(createClient),
    reader,
    reports: createTtlCache({
      ttlMs: Infinity,
      maxEntries: MAX_CACHED_REPORTS,
      observed: { system: 'github', operation: 'report.read' }
    })
  }

  return {
    /**
     * A workflow run, or null when it does not exist.
     * @param {{repository: string, runId: number}} params
     */
    async getRun ({ repository, runId }) {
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
    async getRunReport (params) {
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
     * reports later. So after the first is found, one more page of runs
     * (`PAGES_AFTER_MATCH`) is listed, and a run's report is read only when
     * the run was updated after the best report found (a run cannot report
     * after its last update, give or take clock skew); a rerun of a run
     * further back is not seen. It stops when the runs are exhausted or
     * `MAX_RUN_PAGES` pages have been read (then what was found, or null).
     * @param {{repository: string, workflow: string, environment: string}}
     *   params
     * @returns {Promise<
     *   {
     *     release: string,
     *     settings: string|null,
     *     settingsSha: string|null,
     *     appliedSha: string,
     *     deployedAt: string,
     *     runUrl: string
     *   }|null
     * >}
     */
    async getLatestPlatformApply (params) {
      return latestPlatformApply(access, params)
    },

    /**
     * Whether a commit is on `main`: an ancestor of it, or its tip.
     * @param {{repository: string, sha: string}} params
     * @returns {Promise<boolean>}
     */
    async isOnMain ({ repository, sha }) {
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
    async getActorPermission ({ repository, username }) {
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

export { RUN_READ_PERMISSIONS, createGithubRunReader }
