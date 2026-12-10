import { config } from '../config.js'
import {
  expireCredentials,
  reconcilePendingCredentials,
  flagStraySubscriptions
} from '../services/maintenance-service.js'
import { recoverTeamCredentials } from '../services/team-credential-grant.js'

/**
 * Runs the same sweep as `POST /maintenance/expire-credentials` on an
 * in-process interval, so expiry enforcement doesn't depend on an external
 * caller hitting that route, then gives any active team deployment the
 * credential it is missing. Team deployments themselves move on events and
 * the operations sweeper, not on this interval. `server.db`/`server.locker`
 * are only read inside the interval callback, so registration order relative
 * to the `mongodb` plugin doesn't matter.
 */
const credentialExpiryScheduler = {
  plugin: {
    name: 'credential-expiry-scheduler',
    version: '1.0.0',
    register: function (server) {
      if (!config.get('maintenanceScheduler.enabled')) {
        server.logger.info('Credential expiry scheduler disabled')
        return
      }

      const intervalMs = config.get('maintenanceScheduler.intervalMs')
      server.logger.info({ intervalMs }, 'Credential expiry scheduler started')

      const timer = setInterval(async () => {
        try {
          const { expired, suspended } = await expireCredentials(
            server.db,
            server.locker,
            server.logger
          )
          const { reconciled, vaultReconciled } =
            await reconcilePendingCredentials(server.db, server.locker)
          const credentials = await recoverTeamCredentials(server.db, {
            locker: server.locker,
            logger: server.logger
          })
          const straySubscriptions = await flagStraySubscriptions(server.logger)
          const result = {
            expired,
            suspended,
            reconciled,
            vaultReconciled,
            credentials,
            straySubscriptions
          }

          // Always log at debug so a sweep's absence of work is still
          // observable;
          // escalate to info only when the sweep actually changed something.
          server.logger.debug(result, 'Credential expiry sweep ran')

          const changedSomething = [
            expired,
            suspended,
            reconciled,
            vaultReconciled,
            credentials,
            straySubscriptions
          ].some(Boolean)

          if (changedSomething) {
            server.logger.info(result, 'Credential expiry sweep completed')
          }
        } catch (error) {
          server.logger.error(error, 'Credential expiry sweep failed')
        }
      }, intervalMs)

      // Don't hold the process open just for this timer, and stop
      // scheduling further sweeps once the server starts shutting down.
      timer.unref()
      server.events.on('stop', () => clearInterval(timer))
    }
  }
}

export { credentialExpiryScheduler }
