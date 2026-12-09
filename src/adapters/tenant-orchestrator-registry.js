import { config } from '#/config.js'
import { mockTeamFileReader } from '#/adapters/mock-team-file-reader.js'
import {
  fixtureEnvironmentRegistry,
  fixtureReleaseSource,
  fixtureSettingsSource
} from '#/adapters/fixture-platform-sources.js'
import {
  createMockTransport,
  mockOutcomeOfName,
  mockOutcomeOfPurpose
} from '#/adapters/mock-gitops-worker.js'
import { createGithubTeamFileReader } from '#/adapters/github/github-team-file-reader.js'
import { createGithubReleaseSource } from '#/adapters/github/github-release-source.js'
import { createGithubSettingsSource } from '#/adapters/github/github-settings-source.js'
import { createGithubEnvironmentRegistry } from '#/adapters/github/github-environment-registry.js'
import { createSqsTransport } from '#/adapters/sqs/sqs-transport.js'

export const MOCK_ORCHESTRATOR = 'mock'
export const SQS_ORCHESTRATOR = 'sqs'

function noOutcome () {
  return null
}

/**
 * @typedef {object} TenantOrchestratorRegistry
 * @property {string} key - the orchestrator mode, `mock` or `sqs`
 * @property {import('#/adapters/team-file-reader.js').TeamFileReader} reader - how the team files are read
 * @property {import('#/adapters/release-source.js').ReleaseSource} [releaseSource] - where the platform releases come from (B24 P7a): the fixture in the mock, GitHub Releases otherwise
 * @property {import('#/adapters/release-source.js').SettingsSource} [settingsSource] - where the settings releases come from (B24 P7b): the fixture in the mock, the published releases of `ai-platform-environments` otherwise
 * @property {import('#/adapters/environment-registry.js').EnvironmentRegistry} [environmentRegistry] - where each environment's `promotesFrom` comes from: the fixture in the mock, `registry.json` otherwise
 * @property {(deps: {db: import('mongodb').Db, handle: (event: object) => Promise<unknown>, logger?: import('pino').Logger}) => {publisher: import('#/adapters/command-publisher.js').CommandPublisher, runReader: object, start: () => void, stop: () => Promise<void>}} createTransport - how commands go out and events come back
 * @property {(purpose: string|undefined) => 'checks-failed'|'deploy-failed'|null} mockOutcomeOf - the outcome a request's purpose forces; always null outside the mock
 * @property {(name: string|undefined) => 'checks-failed'|'deploy-failed'|null} mockOutcomeOfName - the outcome a federated application's name forces; always null outside the mock
 */

/**
 * Creates the registry that picks how team changes reach the GitOps state
 * repositories, from `TENANT_ORCHESTRATOR`: `mock` stages the events itself
 * on a timer; `sqs` publishes commands to the GitOps commands topic and reads
 * its events. Each mode also names how the team files are read. Refuses to
 * start with the mock in the prod environment.
 * @param {Record<string, {reader: object, createTransport: Function, mockOutcomeOf?: Function, releaseSource?: object, settingsSource?: object, environmentRegistry?: object}>} adaptersByMode
 * @param {string} mode
 * @param {string} cdpEnvironment
 * @returns {TenantOrchestratorRegistry}
 */
export function createTenantOrchestratorRegistry (
  adaptersByMode,
  mode,
  cdpEnvironment
) {
  if (cdpEnvironment === 'prod' && mode === MOCK_ORCHESTRATOR) {
    throw new Error(
      'TENANT_ORCHESTRATOR must not be "mock" in the prod environment'
    )
  }

  const adapters = adaptersByMode[mode]

  if (!adapters) {
    throw new Error(`No tenant orchestrator registered for "${mode}"`)
  }

  return {
    key: mode,
    reader: adapters.reader,
    releaseSource: adapters.releaseSource,
    settingsSource: adapters.settingsSource,
    environmentRegistry: adapters.environmentRegistry,
    createTransport: adapters.createTransport,
    mockOutcomeOf: adapters.mockOutcomeOf ?? noOutcome,
    mockOutcomeOfName: adapters.mockOutcomeOfName ?? noOutcome
  }
}

/**
 * The live registry, built from config at startup. The GitHub reader and the
 * SQS transport build their clients lazily, so this is safe in mock mode.
 * @type {TenantOrchestratorRegistry}
 */
export const tenantOrchestratorRegistry = createTenantOrchestratorRegistry(
  {
    [MOCK_ORCHESTRATOR]: {
      reader: mockTeamFileReader,
      releaseSource: fixtureReleaseSource,
      settingsSource: fixtureSettingsSource,
      environmentRegistry: fixtureEnvironmentRegistry,
      createTransport: createMockTransport,
      mockOutcomeOf: mockOutcomeOfPurpose,
      mockOutcomeOfName
    },
    [SQS_ORCHESTRATOR]: {
      reader: createGithubTeamFileReader({
        tenantsRepo: config.get('gitops.tenantsRepo'),
        deploymentsRepo: config.get('gitops.deploymentsRepo')
      }),
      releaseSource: createGithubReleaseSource(),
      settingsSource: createGithubSettingsSource(),
      environmentRegistry: createGithubEnvironmentRegistry(),
      createTransport: createSqsTransport
    }
  },
  config.get('tenantOrchestrator'),
  config.get('cdpEnvironment')
)
