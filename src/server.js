import { metrics } from '@defra/cdp-metrics'
import { secureContext } from '@defra/hapi-secure-context'
import Hapi from '@hapi/hapi'

import { failAction } from './common/helpers/fail-action.js'
import { config } from './config.js'
import { auth } from './plugins/auth.js'
import { callSummary } from './plugins/call-summary.js'
import {
  credentialExpiryScheduler
} from './plugins/credential-expiry-scheduler.js'
import { directoryPlugin } from './plugins/directory.js'
import { mongoDb } from './plugins/mongodb.js'
import { operations } from './plugins/operations.js'
import { pulse } from './plugins/pulse.js'
import { requestLogger } from './plugins/request-logger.js'
import { requestTracing } from './plugins/request-tracing.js'
import { router } from './plugins/router.js'

async function createServer () {
  const server = Hapi.server({
    host: config.get('host'),
    port: config.get('port'),
    routes: {
      validate: {
        options: {
          abortEarly: false
        },
        failAction
      },
      security: {
        hsts: {
          maxAge: 31536000,
          includeSubDomains: true,
          preload: false
        },
        xss: 'enabled',
        noSniff: true,
        xframe: true
      }
    },
    router: {
      stripTrailingSlash: true
    }
  })

  // Hapi Plugins:
  // requestLogger             - automatically logs incoming requests
  // requestTracing            - trace header logging and propagation
  // metrics                   - cdp-metrics on `server` and `request`
  // callSummary               - times each call to another system and writes
  // one summary line per request
  // secureContext              - loads CA certificates from environment config
  // pulse                      - provides shutdown handlers
  // mongoDb                    - sets up mongo connection pool and attaches to
  // `server` and `request` objects
  // directoryPlugin            - enhances mock directory with database lookups
  // auth                       - validates an Entra access token before any
  // handler runs, denying by default
  // operations                 - the GitOps operations runtime: relay, sweeper
  // and events consumer
  // router                     - routes used in the app
  // credentialExpiryScheduler  - in-process interval sweep for credential
  // expiry/reconciliation
  await server.register([
    requestLogger,
    requestTracing,
    metrics,
    {
      plugin: callSummary,
      options: { recordMetrics: config.get('enableMetrics') }
    },
    secureContext,
    pulse,
    {
      plugin: mongoDb,
      options: config.get('mongo')
    },
    directoryPlugin,
    auth,
    operations,
    router,
    credentialExpiryScheduler
  ])

  // Enriches Boom error responses with the stable `code` (see boomWithCode),
  // any extra
  // context fields (e.g. `existingId` on a 409) and request id, matching the
  // API error
  // contract in the shared spec.
  server.ext('onPreResponse', (request, h) => {
    const { response } = request

    if (response.isBoom) {
      Object.assign(response.output.payload, response.data)
      response.output.payload.code = response.data?.code ?? 'error'
      response.output.payload.requestId =
        request.headers['x-cdp-request-id'] ?? request.info.id
    }

    return h.continue
  })

  return server
}

export { createServer }
