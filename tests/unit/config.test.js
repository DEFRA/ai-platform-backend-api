const infradev = {
  subscriptionId: '00000000-0000-0000-0000-000000000000',
  resourceGroup: 'rg-placeholder',
  apimName: 'apim-placeholder',
  foundryAccounts: ['aif-placeholder'],
  tenantsVault: 'kv-placeholder'
}

const armEnv = {
  AZURE_ARM_TENANT_ID: 'tenant',
  AZURE_ARM_CLIENT_ID: 'client',
  AZURE_ARM_CLIENT_SECRET: 'secret',
  AIP_ENVIRONMENTS: JSON.stringify({ infradev })
}

// Federated auth has no client secret - the AWS STS token proves identity
// instead.
const armEnvFederated = Object.fromEntries(
  Object.entries(armEnv).filter(([key]) => key !== 'AZURE_ARM_CLIENT_SECRET')
)

async function loadConfig (env) {
  vi.resetModules()

  for (const [key, value] of Object.entries(env)) {
    vi.stubEnv(key, value)
  }

  return import('../../src/config.js')
}

describe('observability config', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  test('logs a call as slow from 1000 ms by default', async () => {
    const { config } = await loadConfig({ LOG_SLOW_CALL_MS: undefined })

    expect(config.get('log.slowCallMs')).toBe(1000)
  })

  test.each([['0', 0], ['250', 250]])(
    'takes LOG_SLOW_CALL_MS=%s',
    async (value, expected) => {
      const { config } = await loadConfig({ LOG_SLOW_CALL_MS: value })

      expect(config.get('log.slowCallMs')).toBe(expected)
    }
  )

  test.each(['-1', 'slow'])('refuses LOG_SLOW_CALL_MS=%s', async (v) => {
    await expect(loadConfig({ LOG_SLOW_CALL_MS: v })).rejects.toThrow()
  })

  test('records call metrics only when asked, outside production', async () => {
    const off = await loadConfig({ ENABLE_METRICS: undefined })
    const on = await loadConfig({ ENABLE_METRICS: 'true' })

    expect(off.config.get('enableMetrics')).toBe(false)
    expect(on.config.get('enableMetrics')).toBe(true)
  })
})

describe('provisioning config', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  test('defaults to mock mode with azure-apim enabled', async () => {
    const { config } = await loadConfig({ PROVISIONING_MODE: 'mock' })

    expect(config.get('provisioning.mode')).toBe('mock')
    expect(config.get('provisioning.gateways')).toEqual(['azure-apim'])
  })

  test('treats the deprecated azure mode as live', async () => {
    const { config } = await loadConfig({
      PROVISIONING_MODE: 'azure',
      ...armEnv
    })

    expect(config.get('provisioning.mode')).toBe('live')
  })

  test('live mode requires the config of every enabled gateway', async () => {
    await expect(loadConfig({ PROVISIONING_MODE: 'live' })).rejects.toThrow(
      /Gateway azure-apim requires .*armAuth\.tenantId/
    )
  })

  test('live mode rejects a gateway the backend cannot run', async () => {
    await expect(
      loadConfig({
        PROVISIONING_MODE: 'live',
        ENABLED_GATEWAYS: 'azure-apim,aws-apigw',
        ...armEnv
      })
    ).rejects.toThrow('unknown gateway "aws-apigw"')
  })

  test('does not validate gateway config in mock mode', async () => {
    const { config } = await loadConfig({
      PROVISIONING_MODE: 'mock',
      ENABLED_GATEWAYS: 'aws-apigw'
    })

    expect(config.get('provisioning.gateways')).toEqual(['aws-apigw'])
  })

  test('reads MOCK_TIERS as a list, empty by default', async () => {
    const { config } = await loadConfig({
      PROVISIONING_MODE: 'live',
      MOCK_TIERS: 'team',
      ...armEnv
    })

    expect(config.get('provisioning.mockTiers')).toEqual(['team'])
  })

  test('rejects an unknown tier in MOCK_TIERS', async () => {
    await expect(
      loadConfig({
        PROVISIONING_MODE: 'live',
        MOCK_TIERS: 'dedicated',
        ...armEnv
      })
    ).rejects.toThrow('unknown tier "dedicated"')
  })

  test('refuses MOCK_TIERS in the prod environment', async () => {
    await expect(
      loadConfig({
        ENVIRONMENT: 'prod',
        PROVISIONING_MODE: 'live',
        MOCK_TIERS: 'team',
        ...armEnv
      })
    ).rejects.toThrow('MOCK_TIERS must be empty in the prod environment')
  })
})

describe('directory config', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  test(
    'defaults to the mock directory with the Defra domains, Graph base ' +
      'URL and a 5 second timeout',
    async () => {
      const { config } = await loadConfig({})

      expect(config.get('directory')).toEqual({
        mode: 'mock',
        allowedDomains: ['defra.gov.uk', 'defra.onmicrosoft.com'],
        graphBaseUrl: 'https://graph.microsoft.com',
        timeoutMs: 5000,
        searchMaxPages: 5,
        searchTimeoutMs: 10000
      })
    }
  )

  test('reads the allowed domains as a comma-separated list', async () => {
    const { config } = await loadConfig({
      DIRECTORY_ALLOWED_DOMAINS: 'defra.gov.uk,example.gov.uk'
    })

    expect(config.get('directory.allowedDomains')).toEqual([
      'defra.gov.uk',
      'example.gov.uk'
    ])
  })

  test('refuses a mode that is neither mock nor graph', async () => {
    await expect(loadConfig({ DIRECTORY_MODE: 'ldap' })).rejects.toThrow(
      /directory\.mode/
    )
  })

  test(
    'reads the mode, base URL and timeout from the environment',
    async () => {
      const { config } = await loadConfig({
        DIRECTORY_MODE: 'graph',
        DIRECTORY_GRAPH_BASE_URL: 'https://graph.microsoft.us',
        DIRECTORY_TIMEOUT_MS: '2500'
      })

      expect(config.get('directory')).toMatchObject({
        mode: 'graph',
        graphBaseUrl: 'https://graph.microsoft.us',
        timeoutMs: 2500
      })
    }
  )

  test('reads the search bounds from the environment', async () => {
    const { config } = await loadConfig({
      DIRECTORY_SEARCH_MAX_PAGES: '3',
      DIRECTORY_SEARCH_TIMEOUT_MS: '8000'
    })

    expect(config.get('directory')).toMatchObject({
      searchMaxPages: 3,
      searchTimeoutMs: 8000
    })
  })

  test('refuses a search that may read no page', async () => {
    await expect(
      loadConfig({ DIRECTORY_SEARCH_MAX_PAGES: '0' })
    ).rejects.toThrow(/searchMaxPages/)
  })

  test('refuses a Graph base URL that is not a URL', async () => {
    await expect(
      loadConfig({ DIRECTORY_GRAPH_BASE_URL: 'not a url' })
    ).rejects.toThrow(/graphBaseUrl/)
  })
})

describe('research environment config', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  test(
    'caches the research deployments ' +
      'for a minute by default, ' +
      'configurable',
    async () => {
      const { config } = await loadConfig({})
      const { config: tuned } = await loadConfig({
        RESEARCH_DEPLOYMENTS_CACHE_MS: '5000'
      })

      expect(config.get('research.deploymentsCacheMs')).toBe(60000)
      expect(tuned.get('research.deploymentsCacheMs')).toBe(5000)
    }
  )

  test('defaults to infradev', async () => {
    const { config } = await loadConfig({})

    expect(config.get('research.environment')).toBe('infradev')
  })

  test(
    'refuses a research environment that is not an environment name',
    async () => {
      await expect(
        loadConfig({ RESEARCH_ENVIRONMENT: 'Infra Dev' })
      ).rejects.toThrow('RESEARCH_ENVIRONMENT must be a lowercase environment')
    }
  )

  test(
    'live mode refuses a research environment missing from ' +
      'AIP_ENVIRONMENTS',
    async () => {
      await expect(
        loadConfig({
          PROVISIONING_MODE: 'live',
          RESEARCH_ENVIRONMENT: 'sandbox',
          ...armEnv
        })
      ).rejects.toThrow(
        'RESEARCH_ENVIRONMENT "sandbox" must be in AIP_ENVIRONMENTS'
      )
    }
  )

  test(
    'live mode refuses to boot with no AIP_ENVIRONMENTS at all',
    async () => {
      await expect(
        loadConfig({
          PROVISIONING_MODE: 'live',
          ...armEnv,
          AIP_ENVIRONMENTS: '{}'
        })
      ).rejects.toThrow('RESEARCH_ENVIRONMENT "infradev" must be in')
    }
  )

  test(
    'live mode accepts a research environment that is configured',
    async () => {
      const { config } = await loadConfig({
        PROVISIONING_MODE: 'live',
        ...armEnv
      })

      expect(config.get('research.environment')).toBe('infradev')
    }
  )

  test(
    'does not check the environment in mock mode or when research is ' +
      'mocked',
    async () => {
      await expect(
        loadConfig({ PROVISIONING_MODE: 'mock', AIP_ENVIRONMENTS: '{}' })
      ).resolves.toBeDefined()
      await expect(
        loadConfig({
          PROVISIONING_MODE: 'live',
          MOCK_TIERS: 'research',
          ...armEnv,
          AIP_ENVIRONMENTS: '{}'
        })
      ).resolves.toBeDefined()
    }
  )
})

describe('ARM authentication method config', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  test(
    'client-secret (the default) requires armAuth.clientSecret',
    async () => {
      await expect(
        loadConfig({ PROVISIONING_MODE: 'live', ...armEnvFederated })
      ).rejects.toThrow(/Gateway azure-apim requires .*armAuth\.clientSecret/)
    }
  )

  test('federated does not require armAuth.clientSecret', async () => {
    const { config } = await loadConfig({
      PROVISIONING_MODE: 'live',
      AZURE_ARM_AUTH_METHOD: 'federated',
      ...armEnvFederated
    })

    expect(config.get('armAuth.authMethod')).toBe('federated')
  })

  test('federated requires armAuth.federatedAudience', async () => {
    await expect(
      loadConfig({
        PROVISIONING_MODE: 'live',
        AZURE_ARM_AUTH_METHOD: 'federated',
        AZURE_ARM_FEDERATED_AUDIENCE: '',
        ...armEnvFederated
      })
    ).rejects.toThrow(
      /Gateway azure-apim requires .*armAuth\.federatedAudience/
    )
  })
})

describe('tenant orchestrator and GitOps config', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  test(
    'defaults to the mock orchestrator, the DEFRA state repositories and ' +
      'the GitOps timings',
    async () => {
      const { config } = await loadConfig({})

      expect(config.get('tenantOrchestrator')).toBe('mock')
      expect(config.get('gitops')).toEqual({
        tenantsRepo: 'DEFRA/ai-platform-tenants',
        deploymentsRepo: 'DEFRA/ai-platform-deployments',
        verifyMaxAttempts: 5,
        commandsTopicArn: null,
        eventsQueueUrl: null,
        awsSqsEndpoint: null,
        awsSnsEndpoint: null,
        awsRegion: 'eu-west-2',
        handlerTimeoutMs: 30000,
        sqsWaitTimeSeconds: 20,
        outboxSweepMs: 2000,
        sweepIntervalMs: 15000,
        reconcileGraceMs: 600000,
        deadlineRequestedMs: 600000,
        deadlineCommittedMs: 1800000,
        deadlineDeployingMs: 2700000,
        deadlineDeployedMs: 900000,
        resubmitMax: 3,
        revertGraceMs: 300000,
        deadlineHeldMs: 1800000,
        heldAlarmMs: 3600000
      })
      expect(config.get('aipEnvironments')).toEqual({})
    }
  )

  test(
    'reads the platform repositories from DEFRA/ai-platform-infra and ' +
      'DEFRA/ai-platform-environments, keeps what it reads for seconds, and ' +
      'takes them from the environment',
    async () => {
      // The test setup turns the caches off; these are what a deployment gets.
      const defaults = (
        await loadConfig({
          PLATFORM_RELEASES_CACHE_MS: undefined,
          PLATFORM_ENVIRONMENT_CACHE_MS: undefined,
          PLATFORM_RUNNING_CACHE_MS: undefined
        })
      ).config

      expect(defaults.get('platform')).toEqual({
        releasesRepo: 'DEFRA/ai-platform-infra',
        environmentsRepo: 'DEFRA/ai-platform-environments',
        releasesCacheMs: 30000,
        environmentCacheMs: 5000,
        runningCacheMs: 10000
      })

      const { config } = await loadConfig({
        PLATFORM_RELEASES_REPO: 'ORG/infra',
        PLATFORM_ENVIRONMENTS_REPO: 'ORG/environments',
        PLATFORM_RELEASES_CACHE_MS: '1000',
        PLATFORM_ENVIRONMENT_CACHE_MS: '2000',
        PLATFORM_RUNNING_CACHE_MS: '3000'
      })

      expect(config.get('platform.releasesRepo')).toBe('ORG/infra')
      expect(config.get('platform.environmentsRepo')).toBe('ORG/environments')
      expect(config.get('platform.releasesCacheMs')).toBe(1000)
      expect(config.get('platform.environmentCacheMs')).toBe(2000)
      expect(config.get('platform.runningCacheMs')).toBe(3000)
    }
  )

  const SQS_ENV = {
    TENANT_ORCHESTRATOR: 'sqs',
    GITOPS_COMMANDS_TOPIC_ARN:
      'arn:aws:sns:eu-west-2:000000000000:commands.fifo',
    GITOPS_EVENTS_QUEUE_URL: 'http://sqs.test/events.fifo',
    GITHUB_APP_ID: '1',
    GITHUB_APP_INSTALLATION_ID: '2',
    GITHUB_APP_PRIVATE_KEY: 'cGxhY2Vob2xkZXI='
  }

  test(
    'accepts the sqs orchestrator with the commands topic, the events ' +
      'queue and GitHub App credentials',
    async () => {
      const { config } = await loadConfig(SQS_ENV)

      expect(config.get('tenantOrchestrator')).toBe('sqs')
      expect(config.get('gitops.commandsTopicArn')).toBe(
        'arn:aws:sns:eu-west-2:000000000000:commands.fifo'
      )
    }
  )

  test('the sqs orchestrator requires GitHub App credentials', async () => {
    await expect(
      loadConfig({
        ...SQS_ENV,
        GITHUB_APP_ID: undefined,
        GITHUB_APP_INSTALLATION_ID: undefined,
        GITHUB_APP_PRIVATE_KEY: undefined
      })
    ).rejects.toThrow('TENANT_ORCHESTRATOR=sqs requires GITHUB_CLIENT_ID')
  })

  test.each([
    ['GITOPS_COMMANDS_TOPIC_ARN', 'GITOPS_COMMANDS_TOPIC_ARN to be set'],
    ['GITOPS_EVENTS_QUEUE_URL', 'GITOPS_EVENTS_QUEUE_URL to be set']
  ])('the sqs orchestrator requires %s', async (name, message) => {
    await expect(loadConfig({ ...SQS_ENV, [name]: undefined })).rejects.toThrow(
      message
    )
  })

  test('parses AIP_ENVIRONMENTS from JSON', async () => {
    const { config } = await loadConfig({
      AIP_ENVIRONMENTS: JSON.stringify({ infradev })
    })

    expect(config.get('aipEnvironments')).toEqual({ infradev })
  })

  test('rejects an AIP_ENVIRONMENTS entry missing a setting', async () => {
    await expect(
      loadConfig({ AIP_ENVIRONMENTS: JSON.stringify({ infradev: {} }) })
    ).rejects.toThrow(/subscriptionId/)
  })

  test('refuses the github orchestrator, which no longer exists', async () => {
    await expect(
      loadConfig({
        TENANT_ORCHESTRATOR: 'github',
        GITHUB_APP_ID: '1',
        GITHUB_APP_INSTALLATION_ID: '2',
        GITHUB_APP_PRIVATE_KEY: 'cGxhY2Vob2xkZXI='
      })
    ).rejects.toThrow('must be one of the possible values: ["mock","sqs"]')
  })

  test.each([
    ['GITOPS_POLL_MIN_INTERVAL_MS', 'pollMinIntervalMs'],
    ['GITOPS_CLAIM_LEASE_MS', 'claimLeaseMs'],
    ['GITOPS_STALL_WARN_AFTER_MS', 'stallWarnAfterMs']
  ])('has no %s setting any more', async (name, key) => {
    const { config } = await loadConfig({ [name]: '1' })

    expect(config.get('gitops')).not.toHaveProperty(key)
  })
})

describe('portal authentication config', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  const tenant = '6f504113-6b64-43f2-ade9-242e05780007'
  const api = '11111111-1111-4111-8111-111111111111'
  const frontend = '22222222-2222-4222-8222-222222222222'
  const portalEnv = {
    PORTAL_AUTH_TENANT_ID: tenant,
    PORTAL_AUTH_AUDIENCE: api,
    PORTAL_AUTH_CLIENT_ID: frontend
  }

  test(
    'reads the tenant, the API audience and the frontend client ID',
    async () => {
      const { config } = await loadConfig(portalEnv)

      expect(config.get('portalAuth')).toEqual({
        tenantId: tenant,
        audience: api,
        clientId: frontend,
        mockIssuerUrl: null
      })
    }
  )

  test.each([
    ['PORTAL_AUTH_TENANT_ID'],
    ['PORTAL_AUTH_AUDIENCE'],
    ['PORTAL_AUTH_CLIENT_ID']
  ])('refuses to start without %s', async (name) => {
    await expect(
      loadConfig({ ...portalEnv, [name]: undefined })
    ).rejects.toThrow(name)
  })

  test.each([
    ['PORTAL_AUTH_TENANT_ID', 'portalAuth.tenantId'],
    ['PORTAL_AUTH_AUDIENCE', 'portalAuth.audience'],
    ['PORTAL_AUTH_CLIENT_ID', 'portalAuth.clientId']
  ])('refuses %s that is not a GUID', async (name, key) => {
    await expect(
      loadConfig({ ...portalEnv, [name]: 'not-a-guid' })
    ).rejects.toThrow(`${key}: must be a GUID`)
  })

  test('accepts a mock issuer outside production', async () => {
    const { config } = await loadConfig({
      ...portalEnv,
      PORTAL_AUTH_MOCK_ISSUER_URL: 'http://localhost:3010'
    })

    expect(config.get('portalAuth.mockIssuerUrl')).toBe('http://localhost:3010')
  })

  test('refuses a mock issuer in production', async () => {
    await expect(
      loadConfig({
        ...portalEnv,
        NODE_ENV: 'production',
        PORTAL_AUTH_MOCK_ISSUER_URL: 'http://localhost:3010'
      })
    ).rejects.toThrow(
      'PORTAL_AUTH_MOCK_ISSUER_URL must not be set in production'
    )
  })

  test('has no ALLOWED_EMAIL_DOMAINS setting any more', async () => {
    const { config } = await loadConfig({
      ...portalEnv,
      ALLOWED_EMAIL_DOMAINS: 'example.com'
    })

    expect(() => config.get('allowedEmailDomains')).toThrow()
  })
})
