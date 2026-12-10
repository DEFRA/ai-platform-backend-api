import {
  fixtureEnvironmentRegistry,
  fixtureReleaseSource,
  fixtureSettingsSource
} from '../../../src/adapters/fixture-platform-sources.js'
import {
  mockOutcomeOfName,
  mockOutcomeOfPurpose
} from '../../../src/adapters/mock-gitops-worker.js'
import {
  mockTeamFileReader
} from '../../../src/adapters/mock-team-file-reader.js'
import {
  MOCK_ORCHESTRATOR,
  SQS_ORCHESTRATOR,
  createTenantOrchestratorRegistry,
  tenantOrchestratorRegistry
} from '../../../src/adapters/tenant-orchestrator-registry.js'

describe('a tenant orchestrator registry', () => {
  const mock = {
    reader: { id: 'mock-reader' },
    createTransport: vi.fn(),
    mockOutcomeOf: vi.fn().mockReturnValue('deploy-failed'),
    mockOutcomeOfName: vi.fn().mockReturnValue('checks-failed')
  }
  const sqs = {
    reader: { id: 'github-reader' },
    createTransport: vi.fn()
  }
  const adaptersByMode = { [MOCK_ORCHESTRATOR]: mock, [SQS_ORCHESTRATOR]: sqs }

  test('provides the reader and the transport of the configured mode', () => {
    const registry = createTenantOrchestratorRegistry(
      adaptersByMode,
      SQS_ORCHESTRATOR,
      'dev'
    )

    expect(registry.key).toBe('sqs')
    expect(registry.reader).toBe(sqs.reader)
    expect(registry.createTransport).toBe(sqs.createTransport)
  })

  test(
    'provides the platform sources of the configured mode: the release ' +
      'source, the settings source and the environment registry',
    () => {
      const withSources = {
        [MOCK_ORCHESTRATOR]: {
          ...mock,
          releaseSource: { id: 'fixture-releases' },
          settingsSource: { id: 'fixture-settings' },
          environmentRegistry: { id: 'fixture-registry' }
        },
        [SQS_ORCHESTRATOR]: {
          ...sqs,
          releaseSource: { id: 'github-releases' },
          settingsSource: { id: 'github-settings' },
          environmentRegistry: { id: 'github-registry' }
        }
      }
      const live = createTenantOrchestratorRegistry(
        withSources,
        SQS_ORCHESTRATOR,
        'dev'
      )
      const staged = createTenantOrchestratorRegistry(
        withSources,
        MOCK_ORCHESTRATOR,
        'dev'
      )

      expect(live.releaseSource.id).toBe('github-releases')
      expect(live.settingsSource.id).toBe('github-settings')
      expect(live.environmentRegistry.id).toBe('github-registry')
      expect(staged.releaseSource.id).toBe('fixture-releases')
      expect(staged.settingsSource.id).toBe('fixture-settings')
      expect(staged.environmentRegistry.id).toBe('fixture-registry')
    }
  )

  test('forces no outcome from a purpose unless the mode is the mock', () => {
    const live = createTenantOrchestratorRegistry(
      adaptersByMode,
      SQS_ORCHESTRATOR,
      'dev'
    )
    const staged = createTenantOrchestratorRegistry(
      adaptersByMode,
      MOCK_ORCHESTRATOR,
      'dev'
    )

    expect(live.mockOutcomeOf('[mock:deploy-failed]')).toBeNull()
    expect(staged.mockOutcomeOf('[mock:deploy-failed]')).toBe('deploy-failed')
  })

  test(
    'forces no outcome from an application name unless the mode is the ' +
      'mock',
    () => {
      const live = createTenantOrchestratorRegistry(
        adaptersByMode,
        SQS_ORCHESTRATOR,
        'dev'
      )
      const staged = createTenantOrchestratorRegistry(
        adaptersByMode,
        MOCK_ORCHESTRATOR,
        'dev'
      )

      expect(live.mockOutcomeOfName('mock-checks-failed')).toBeNull()
      expect(staged.mockOutcomeOfName('mock-checks-failed')).toBe(
        'checks-failed'
      )
    }
  )

  test('refuses to start with the mock orchestrator in prod', () => {
    expect(() =>
      createTenantOrchestratorRegistry(
        adaptersByMode,
        MOCK_ORCHESTRATOR,
        'prod'
      )
    ).toThrow('TENANT_ORCHESTRATOR must not be "mock" in the prod environment')
  })

  test('starts with the sqs orchestrator in prod', () => {
    expect(
      createTenantOrchestratorRegistry(adaptersByMode, SQS_ORCHESTRATOR, 'prod')
        .reader
    ).toBe(sqs.reader)
  })

  test.each(['github', 'unknown'])(
    'refuses a mode it has no adapter for (%s)',
    (mode) => {
      expect(() =>
        createTenantOrchestratorRegistry(adaptersByMode, mode, 'dev')
      ).toThrow(`No tenant orchestrator registered for "${mode}"`)
    }
  )
})

describe('the default tenant orchestrator registry', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  test(
    'is the mock in the tests: the mock reader, the mock transport and ' +
      'the purpose markers',
    () => {
      expect(tenantOrchestratorRegistry.key).toBe('mock')
      expect(tenantOrchestratorRegistry.reader).toBe(mockTeamFileReader)
      expect(tenantOrchestratorRegistry.releaseSource).toBe(
        fixtureReleaseSource
      )
      expect(tenantOrchestratorRegistry.settingsSource).toBe(
        fixtureSettingsSource
      )
      expect(tenantOrchestratorRegistry.environmentRegistry).toBe(
        fixtureEnvironmentRegistry
      )
      expect(tenantOrchestratorRegistry.mockOutcomeOf).toBe(
        mockOutcomeOfPurpose
      )
      expect(tenantOrchestratorRegistry.mockOutcomeOfName).toBe(
        mockOutcomeOfName
      )
      expect(
        tenantOrchestratorRegistry.mockOutcomeOfName('mock-deploy-failed')
      ).toBe('deploy-failed')
      expect(
        tenantOrchestratorRegistry.mockOutcomeOf('[mock:checks-failed]')
      ).toBe('checks-failed')
    }
  )

  test(
    'throws at registration when prod is configured with the mock ' +
      'orchestrator',
    async () => {
      vi.resetModules()
      vi.stubEnv('ENVIRONMENT', 'prod')
      vi.stubEnv('PROVISIONING_MODE', 'live')
      vi.stubEnv('AZURE_ARM_TENANT_ID', 'tenant')
      vi.stubEnv('AZURE_ARM_CLIENT_ID', 'client')
      vi.stubEnv('AZURE_ARM_CLIENT_SECRET', 'secret')
      vi.stubEnv(
        'AIP_ENVIRONMENTS',
        JSON.stringify({
          infradev: {
            subscriptionId: '00000000-0000-0000-0000-000000000000',
            resourceGroup: 'rg',
            apimName: 'apim',
            foundryAccounts: ['aif'],
            tenantsVault: 'vault'
          }
        })
      )

      await expect(
        import('../../../src/adapters/tenant-orchestrator-registry.js')
      ).rejects.toThrow(
        'TENANT_ORCHESTRATOR must not be "mock" in the prod environment'
      )
    }
  )
})
