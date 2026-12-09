// The credential service's public surface. The work lives in cohesive modules:
//   credential-common.js         constants, environment and lock helpers
//   credential-vault-writer.js   writing a secret to the vault
//   credential-issuance.js       issuing and activating a credential row
//   research-credential-issue.js a person's research key
//   team-credential-ensure.js    a team's shared credential
//   credential-presenter.js      how a credential leaves the service
//   credential-access.js         listing, finding and authorising
//   credential-lifecycle.js      renew, rotate, revoke and reveal
import {
  findCredentialForUser,
  findCredentialForViewing,
  listCredentials
} from './credential-access.js'
import {
  credentialLockName,
  environmentOf,
  externalGatewaySubscriptionIdOf
} from './credential-common.js'
import {
  renewCredential,
  revealCredential,
  revokeCredential,
  rotateCredential
} from './credential-lifecycle.js'
import { writeSecretToVault } from './credential-vault-writer.js'
import { issueCredential } from './research-credential-issue.js'
import {
  ensureTeamCredential,
  teamCredentialNeedsRetry
} from './team-credential-ensure.js'

export {
  credentialLockName,
  environmentOf,
  externalGatewaySubscriptionIdOf,
  writeSecretToVault,
  issueCredential,
  ensureTeamCredential,
  teamCredentialNeedsRetry,
  findCredentialForUser,
  findCredentialForViewing,
  listCredentials,
  renewCredential,
  revealCredential,
  revokeCredential,
  rotateCredential
}
