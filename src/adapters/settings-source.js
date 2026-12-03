/**
 * Port for the settings of `ai-platform-environments`: the commits on `main`
 * that changed what an environment is built from, which a Platform Admin may
 * pin (B24 P7b). Services depend on this shape only, so the GitHub adapter
 * can be swapped for the fixture adapter used in local development and tests
 * with no service change.
 *
 * A commit never names who made it: the portal shows what changed and when,
 * not the author (design F, Settings offered).
 *
 * @typedef {object} SettingsCommit
 * @property {string} sha - the commit (40 lowercase hex characters)
 * @property {string} committedAt - when it was committed (ISO time)
 * @property {string} title - the first line of its message
 *
 * @typedef {object} SettingsSource
 * @property {(environment: string, limit: number) => Promise<{commits: SettingsCommit[], hasMore: boolean}>} listSettings - the newest `limit` commits on `main` that changed `global.tfvars.json`, `registry.json` or `environments/{environment}/`, merged from the three, each once, newest first; `hasMore` says whether more exist beyond them (also true when a path was read to its page cap, D15); throws `502 upstream-unavailable` when the source cannot be read
 * @property {(sha: string) => Promise<SettingsCommit|null>} getCommit - one commit by its SHA, whatever it changed; null when there is no such commit; throws `502 upstream-unavailable` when the source cannot be read
 * @property {(sha: string) => Promise<boolean>} isOnMain - whether the commit is on `main` (an ancestor of its tip, or the tip, D8); false for no such commit; throws `502 upstream-unavailable` when the source cannot be read
 */

export {}
