/**
 * A value read from a file or a report that may hold anything: the text when
 * it is text, else null (never a guess at what it meant).
 * @param {unknown} value
 * @returns {string|null}
 */
function textOrNull (value) {
  return typeof value === 'string' ? value : null
}

export {
  textOrNull
}
