import { randomUUID } from 'node:crypto'

import { readLogFields } from './read-log-fields.js'

/**
 * Times a named platform stage without logging its inputs, results or errors.
 * The logger's tracing mixin supplies the current CDP trace ID.
 * @template T
 * @param {Pick<import('pino').Logger, 'info'|'warn'>} logger
 * @param {string} platformStage - A fixed label, never request data.
 * @param {() => Promise<T>} read
 * @returns {Promise<T>}
 */
async function timedPlatformRead (logger, platformStage, read) {
  const started = { action: platformStage, reference: randomUUID() }
  const startedAt = Date.now()
  logger.info(readLogFields(started), 'Platform read started')

  try {
    const result = await read()
    logger.info(
      readLogFields(started, {
        durationMs: Date.now() - startedAt,
        outcome: 'success'
      }),
      'Platform read completed'
    )
    return result
  } catch (error) {
    const statusCode = error?.output?.statusCode ?? error?.statusCode
    logger.warn(
      readLogFields(started, {
        durationMs: Date.now() - startedAt,
        outcome: 'failure',
        ...(Number.isInteger(statusCode) && { statusCode })
      }),
      'Platform read failed'
    )
    throw error
  }
}

export { timedPlatformRead }
