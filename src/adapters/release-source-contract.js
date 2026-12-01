import { isReleaseTag } from '#/common/helpers/release-tag.js'

const SHA = /^[0-9a-f]{40}$/

/**
 * Shared `ReleaseSource` contract suite, run against every implementation
 * (the nocked GitHub source, the fixture source) so each is a drop-in for the
 * other: a release has exactly the port's keys, a `vX.Y.Z` tag, a commit SHA
 * and a publication time, and the list is newest first with no repeats.
 * @param {string} name
 * @param {() => import('./release-source.js').ReleaseSource} createSource
 * @param {{arrange?: () => void}} [options] - `arrange` makes the backing store hold at least three published releases
 */
export function describeReleaseSourceContract(
  name,
  createSource,
  { arrange = () => {} } = {}
) {
  describe(`ReleaseSource contract: ${name}`, () => {
    test('lists releases with exactly a tag, a sha and a publishedAt', async () => {
      arrange()

      const releases = await createSource().listReleases()

      expect(releases.length).toBeGreaterThanOrEqual(3)

      for (const release of releases) {
        expect(Object.keys(release).sort((a, b) => a.localeCompare(b))).toEqual(
          ['publishedAt', 'sha', 'tag']
        )
        expect(isReleaseTag(release.tag)).toBe(true)
        expect(release.sha).toMatch(SHA)
        expect(new Date(release.publishedAt).toISOString()).toBe(
          release.publishedAt
        )
      }
    })

    test('lists the newest release first, each release once', async () => {
      arrange()

      const releases = await createSource().listReleases()
      const times = releases.map(({ publishedAt }) => Date.parse(publishedAt))

      expect(times).toEqual([...times].sort((a, b) => b - a))
      expect(new Set(releases.map(({ tag }) => tag)).size).toBe(releases.length)
    })

    test('says for each listed release whether its pin schema accepts a schemaVersion: always yes for 1, a boolean for 2', async () => {
      arrange()

      const source = createSource()

      for (const { tag } of await source.listReleases()) {
        await expect(source.acceptsPinSchema(tag, 1)).resolves.toBe(true)
        expect(typeof (await source.acceptsPinSchema(tag, 2))).toBe('boolean')
      }
    })
  })
}
