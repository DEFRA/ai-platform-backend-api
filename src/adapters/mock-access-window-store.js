import {
  accessWindowNamedValueName,
  formatAccessWindow,
  parseAccessWindow
} from './access-window-format.js'

function keyOf (environment, teamSlug) {
  if (typeof environment !== 'string' || environment.length === 0) {
    const error = new Error('An access window needs an environment')
    error.code = 'environment-not-configured'
    throw error
  }

  accessWindowNamedValueName(teamSlug)

  return `${environment}/${teamSlug}`
}

/**
 * Creates an in-memory `AccessWindowStore` that keeps each window as the
 * text the gateway would hold, so it applies the same format rules as the
 * APIM adapter. Writes nothing outside the process.
 * @returns {import('./access-window-store.js').AccessWindowStore}
 */
function createMockAccessWindowStore () {
  const values = new Map()

  return {
    async read ({ environment, teamSlug }) {
      return parseAccessWindow(
        values.get(keyOf(environment, teamSlug)) ?? formatAccessWindow([])
      )
    },

    async write ({ environment, teamSlug, entries }) {
      const key = keyOf(environment, teamSlug)

      values.set(key, formatAccessWindow(entries))
    }
  }
}

const mockAccessWindowStore = createMockAccessWindowStore()

export {
  createMockAccessWindowStore,
  mockAccessWindowStore
}
