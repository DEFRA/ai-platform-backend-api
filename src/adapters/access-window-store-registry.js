import { config } from '../config.js'
import {
  createApimAccessWindowStore
} from './azure/apim-access-window-store.js'
import { mockAccessWindowStore } from './mock-access-window-store.js'

const MOCK_ACCESS_WINDOW_STORE = 'mock'
const APIM_ACCESS_WINDOW_STORE = 'apim'

/**
 * Picks the `AccessWindowStore` for an access window mode. Refuses the mock in
 * the prod environment, where a Platform Admin's block would be recorded but
 * never reach the gateway.
 * @param {Record<string, import('./access-window-store.js').AccessWindowStore>}
 *   storesByMode
 * @param {string} mode - `mock` or `apim`
 * @param {string} cdpEnvironment
 * @returns {import('./access-window-store.js').AccessWindowStore}
 */
function selectAccessWindowStore (storesByMode, mode, cdpEnvironment) {
  if (cdpEnvironment === 'prod' && mode === MOCK_ACCESS_WINDOW_STORE) {
    throw new Error(
      'ACCESS_WINDOW_STORE must not be "mock" in the prod environment'
    )
  }

  const selected = storesByMode[mode]

  if (!selected) {
    throw new Error(`No access window store for mode "${mode}"`)
  }

  return selected
}

/**
 * The live store, built from config at startup. The APIM store reaches Azure
 * only when called, so it is safe to construct in mock mode.
 * @type {import('./access-window-store.js').AccessWindowStore}
 */
const accessWindowStore = selectAccessWindowStore(
  {
    [MOCK_ACCESS_WINDOW_STORE]: mockAccessWindowStore,
    [APIM_ACCESS_WINDOW_STORE]: createApimAccessWindowStore()
  },
  config.get('accessWindowStore'),
  config.get('cdpEnvironment')
)

export {
  MOCK_ACCESS_WINDOW_STORE,
  APIM_ACCESS_WINDOW_STORE,
  selectAccessWindowStore,
  accessWindowStore
}
