import { createLogger } from './logger.js'

const loggers = new WeakMap()

/**
 * The logger for a request's call lines and summary line. A request's own
 * logger (`request.logger`) carries the whole request (its URL, query string,
 * headers and address), so a line written through it would send an OAuth
 * `code`, a search term and other request data to the log. This one is the
 * server's logger (the same options, so the same format and stream) with only
 * the request's id, so the lines of one request stay together; the trace id
 * comes from the logger's own mixin, or from the summary line.
 * @param {object} [request] the Hapi request, when there is one
 * @returns {object | undefined} undefined without a request: `observe` then
 *   uses the scope's logger, then the service's
 */
function telemetryLogger (request) {
  if (!request || typeof request !== 'object') {
    return undefined
  }

  if (!loggers.has(request)) {
    const id = request.info?.id
    const base = request.server?.logger ?? createLogger()

    loggers.set(request, base.child(id ? { req: { id } } : {}))
  }

  return loggers.get(request)
}

export { telemetryLogger }
