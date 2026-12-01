import { compareReleases, isReleaseTag } from '#/common/helpers/release-tag.js'

/** How a release relates to what an environment runs (D7). */
export const ORDER = Object.freeze({
  IN_ORDER: 'in-order',
  ROLLBACK: 'rollback',
  OUT_OF_ORDER: 'out-of-order'
})

/**
 * Whether the environment `release` is chosen for has not had it applied
 * before (D7, `outOfOrder`): it has a `promotesFrom` and that environment does
 * not run this release or a later one. A source that runs nothing known, or a
 * commit, has applied no release; with no `promotesFrom` it is always false.
 * It is independent of a rollback, so a rollback can also be out of order
 * (screen 12b); `orderOf` reuses it, so the two cannot disagree.
 * @param {object} input
 * @param {string} input.release - a `vX.Y.Z` tag
 * @param {string|null} input.promotesFrom - the environment this one promotes from, or null
 * @param {string|null} input.sourceRunning - the release `promotesFrom` runs now, or null when unknown
 * @returns {boolean}
 */
export function isOutOfOrder({ release, promotesFrom, sourceRunning }) {
  if (!promotesFrom) {
    return false
  }

  return !(
    isReleaseTag(sourceRunning) && compareReleases(release, sourceRunning) <= 0
  )
}

/**
 * The order of deploying `release` to an environment (design F Rules,
 * Rollback and Out of order), pure:
 * - `rollback`: earlier than the release the environment runs now. It wins
 *   over `out-of-order`, as screen 12b has it;
 * - `out-of-order`: the environment has a `promotesFrom` and that
 *   environment does not run this release or a later one, so it has not
 *   applied it. A source that runs nothing known, or a commit, has not
 *   applied a release;
 * - `in-order` otherwise, the release that runs now included.
 * A rollback can only be told against a release tag, so an environment
 * running a commit is never rolled back by a tag.
 * @param {object} input
 * @param {string} input.release - a `vX.Y.Z` tag
 * @param {string|null} input.running - the release the environment runs now, or null when unknown
 * @param {string|null} input.promotesFrom - the environment this one promotes from, or null
 * @param {string|null} input.sourceRunning - the release `promotesFrom` runs now, or null when unknown
 * @returns {'in-order'|'rollback'|'out-of-order'}
 */
export function orderOf({ release, running, promotesFrom, sourceRunning }) {
  if (isReleaseTag(running) && compareReleases(release, running) < 0) {
    return ORDER.ROLLBACK
  }

  return isOutOfOrder({ release, promotesFrom, sourceRunning })
    ? ORDER.OUT_OF_ORDER
    : ORDER.IN_ORDER
}
