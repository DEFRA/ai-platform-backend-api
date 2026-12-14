import { vi } from 'vitest'

import {
  createCollector,
  runInScope
} from '../../src/common/helpers/logging/call-collector.js'

/**
 * Runs `work` as one observed scope and returns what the scope saw: the
 * lines `observe` wrote (debug and warn) and the collector, whose summary says
 * whether the scope counts as failed.
 * @template T
 * @param {() => Promise<T>} work
 * @returns {Promise<{result: T, lines: object[], collector: object}>}
 */
export async function withObservedCalls (work) {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }
  const collector = createCollector({ logger })
  const result = await runInScope(collector, work)
  const lines = [...logger.debug.mock.calls, ...logger.warn.mock.calls].map(
    ([fields]) => fields
  )

  return { result, lines, collector }
}
