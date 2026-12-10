import { adminAudit } from '../routes/admin-audit.js'
import { adminOperations } from '../routes/admin-operations.js'
import { adminPlatform } from '../routes/admin-platform.js'
import { adminTeamDeployments } from '../routes/admin-team-deployments.js'
import { adminTeams } from '../routes/admin-teams.js'
import { credentials } from '../routes/credentials.js'
import { health } from '../routes/health.js'
import { limits } from '../routes/limits.js'
import { maintenance } from '../routes/maintenance.js'
import { models } from '../routes/models.js'
import { teamClientSecrets } from '../routes/team-client-secrets.js'
import { teamDeployments } from '../routes/team-deployments.js'
import { teamEnvironments } from '../routes/team-environments.js'
import { teamFederations } from '../routes/team-federations.js'
import { teamLimits } from '../routes/team-limits.js'
import { teamOperations } from '../routes/team-operations.js'
import { teamStatusChanges } from '../routes/team-status-changes.js'
import { teams } from '../routes/teams.js'
import { usage } from '../routes/usage.js'
import { users } from '../routes/users.js'

const router = {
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

export {
  router
}
