import { SNSClient } from '@aws-sdk/client-sns'

import { awsClientOptions } from '../aws-client-options.js'

/**
 * Creates the SNS client the command publisher sends with. With an `endpoint`
 * (a local emulator) it uses static local credentials; without one it relies
 * on the default AWS provider chain.
 * @param {{endpoint?: string, region?: string}} [options]
 * @returns {SNSClient}
 */
function createSnsClient (options) {
  return new SNSClient(awsClientOptions(options))
}

export {
  createSnsClient
}
