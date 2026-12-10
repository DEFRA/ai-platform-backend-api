const NANOSECONDS_PER_MILLISECOND = 1_000_000

/**
 * Builds the log fields for a timed read using only keys CDP keeps in
 * OpenSearch: `event.*`, `url.*` and `http.response.status_code`. Any other
 * key is dropped before it is stored. `event.duration` is in nanoseconds.
 * @param {{action: string, reference: string,
 *   url?: {path?: string, query?: string}}} read
 * @param {{durationMs?: number, outcome?: string, reason?: string,
 *   statusCode?: number}} [result]
 * @returns {object}
 */
function readLogFields ({ action, reference, url }, result = {}) {
  const { durationMs, outcome, reason, statusCode } = result

  return {
    event: {
      action,
      reference,
      ...(durationMs !== undefined && {
        duration: Math.round(durationMs * NANOSECONDS_PER_MILLISECOND)
      }),
      ...(outcome && { outcome }),
      ...(reason && { reason })
    },
    ...(url && { url }),
    ...(statusCode !== undefined && {
      http: { response: { status_code: statusCode } }
    })
  }
}

export { readLogFields }
