import { isReleaseTag } from '../../src/common/helpers/release-tag.js'

const SHA = /^[0-9a-f]{40}$/
// What `arrange` makes the backing store hold, at least.
const MIN_RELEASES = 3
const SHA_LENGTH = 40
const UNKNOWN_SHA = 'f'.repeat(SHA_LENGTH)

/**
 * Shared `ReleaseSource` contract suite, run against every implementation
 * (the nocked GitHub source, the fixture source) so each is a drop-in for the
 * other: a release has exactly the port's keys, a `vX.Y.Z` tag, a commit SHA
 * and a publication time, and the list is newest first with no repeats.
 * It also serves the settings source (the releases of
 * `ai-platform-environments`, D23): a source with no pin schema to read is run
 * with `withPinSchema` false, and one that says whether a release's commit is
 * on `main` with `withOnMain` true.
 * @param {string} name
 * @param {(
 * ) => import(
 *   '../../src/adapters/release-source.js'
 * ).ReleaseSource & Partial<
 *   import('../../src/adapters/release-source.js').SettingsSource
 * >} createSource
 * @param {{
 *   arrange?: () => void,
 *   withPinSchema?: boolean,
 *   withOnMain?: boolean
 * }} [options] - `arrange` makes the backing store hold at least three
 *   published releases
 */
function describeReleaseSourceContract (
  name,
  createSource,
  { arrange = () => {}, withPinSchema = true, withOnMain = false } = {}
) {
  describe(`ReleaseSource contract: ${name}`, () => {
    test(
      'lists releases with exactly a tag, a sha and a publishedAt',
      async () => {
        arrange()

        const releases = await createSource().listReleases()

        expect(releases.length).toBeGreaterThanOrEqual(MIN_RELEASES)

        for (const release of releases) {
          expect(
            Object.keys(release).sort((a, b) => a.localeCompare(b))
          ).toEqual(['publishedAt', 'sha', 'tag'])
          expect(isReleaseTag(release.tag)).toBe(true)
          expect(release.sha).toMatch(SHA)
          expect(new Date(release.publishedAt).toISOString()).toBe(
            release.publishedAt
          )
        }
      }
    )

    test('lists the newest release first, each release once', async () => {
      arrange()

      const releases = await createSource().listReleases()
      const times = releases.map(({ publishedAt }) => Date.parse(publishedAt))

      expect(times).toEqual([...times].sort((a, b) => b - a))
      expect(new Set(releases.map(({ tag }) => tag)).size).toBe(releases.length)
    })

    if (withPinSchema) {
      test(
        'says for each listed release whether its pin schema accepts a ' +
          'schemaVersion: always yes for 1, a boolean for 2',
        async () => {
          arrange()

          const source = createSource()
          const releases = await source.listReleases()
          const accepted = await Promise.all(
            releases.map(async ({ tag }) => ({
              one: await source.acceptsPinSchema(tag, 1),
              two: await source.acceptsPinSchema(tag, 2)
            }))
          )

          for (const { one, two } of accepted) {
            expect(one).toBe(true)
            expect(typeof two).toBe('boolean')
          }
        }
      )
    }

    if (withOnMain) {
      test(
        'says whether a commit is on main: a listed release’s is, one ' +
          'that does not exist is not',
        async () => {
          arrange()

          const source = createSource()
          const [newest] = await source.listReleases()

          await expect(source.isOnMain(newest.sha)).resolves.toBe(true)
          await expect(source.isOnMain(UNKNOWN_SHA)).resolves.toBe(false)
        }
      )
    }
  })
}

export {
  describeReleaseSourceContract
}
