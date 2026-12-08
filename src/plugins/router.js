import { health } from '#/routes/health.js'
import { models } from '#/routes/models.js'
import { users } from '#/routes/users.js'
import { credentials } from '#/routes/credentials.js'
import { limits } from '#/routes/limits.js'
import { teams } from '#/routes/teams.js'
import { teamDeployments } from '#/routes/team-deployments.js'
import { teamOperations } from '#/routes/team-operations.js'
import { teamEnvironments } from '#/routes/team-environments.js'
import { teamLimits } from '#/routes/team-limits.js'
import { teamFederations } from '#/routes/team-federations.js'
import { teamClientSecrets } from '#/routes/team-client-secrets.js'
import { teamStatusChanges } from '#/routes/team-status-changes.js'
import { adminTeamDeployments } from '#/routes/admin-team-deployments.js'
import { adminOperations } from '#/routes/admin-operations.js'
import { adminPlatform } from '#/routes/admin-platform.js'
import { adminTeams } from '#/routes/admin-teams.js'
import { adminAudit } from '#/routes/admin-audit.js'
import { maintenance } from '#/routes/maintenance.js'
import { usage } from '#/routes/usage.js'

export const router = {
  plugin: {
    name: 'router',
    register: (server, _options) => {
      server.route(
        [health, maintenance].concat(
          models,
          users,
          credentials,
          limits,
          teams,
          teamDeployments,
          teamOperations,
          teamEnvironments,
          teamLimits,
          teamFederations,
          teamClientSecrets,
          teamStatusChanges,
          usage,
          adminTeamDeployments,
          adminOperations,
          adminPlatform,
          adminTeams,
          adminAudit
        )
      )
    }
  }
}
