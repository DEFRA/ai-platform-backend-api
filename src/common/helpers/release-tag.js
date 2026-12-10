/**
 * A release of `ai-platform-infra` is a tag `vX.Y.Z` (the pin schema also
 * allows a commit SHA, which the portal never offers).
 */
const RELEASE_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/**
 * @param {unknown} tag
 * @returns {boolean} whether `tag` is a `vX.Y.Z` release tag
 */
function isReleaseTag (tag) {
  return typeof tag === 'string' && RELEASE_TAG.test(tag)
}

function partsOf (tag) {
  return RELEASE_TAG.exec(tag).slice(1).map(Number)
}

/**
 * Orders two release tags by version: negative when `a` is earlier than `b`,
 * positive when later, zero when they are the same release.
 * @param {string} a - a `vX.Y.Z` tag
 * @param {string} b - a `vX.Y.Z` tag
 * @returns {number}
 */
function compareReleases (a, b) {
  const left = partsOf(a)
  const right = partsOf(b)
  const index = left.findIndex((part, position) => part !== right[position])

  return index === -1 ? 0 : left[index] - right[index]
}

export {
  RELEASE_TAG,
  isReleaseTag,
  compareReleases
}
