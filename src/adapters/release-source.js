/**
 * Port for the published releases of `ai-platform-infra`: the releases a
 * Platform Admin may deploy to an environment. Services depend on this shape
 * only, so the GitHub adapter can be swapped for the fixture adapter used in
 * local development and tests with no service change.
 *
 * @typedef {object} Release
 * @property {string} tag - `vX.Y.Z`
 * @property {string} sha - the commit the tag points at (40 hex characters)
 * @property {string} publishedAt - when the release was published (ISO time)
 *
 * @typedef {object} ReleaseSource
 * @property {() => Promise<Release[]>} listReleases - every published release (no drafts, no pre-releases, no cap), newest first; throws `502 upstream-unavailable` when the source cannot be read
 * @property {(tag: string, schemaVersion: number) => Promise<boolean>} acceptsPinSchema - whether the release's own `schemas/pin.schema.json` accepts a pin `schemaVersion` (the release floor, Q6 A, D6); false for a release with no readable pin schema; throws `502 upstream-unavailable` when the source cannot be read. Called for every environment, whatever its pin's schema, one release at a time
 */

export {}
