import { ACCESS } from '../common/helpers/auth/access.js'

// CDP's probe: no token.
const health = {
  method: 'GET',
  path: '/health',
  options: { auth: false, app: { access: ACCESS.public } },
  handler: (_request, h) => h.response({ status: 'ok' })
}

export {
  health
}
