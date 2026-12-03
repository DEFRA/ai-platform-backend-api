const SHA = /^[0-9a-f]{40}$/
const ENVIRONMENT = 'infradev'
const FIRST_PAGE = 6
// What `arrange` makes the backing store hold, at least: more than one page
// of 6 for the environment.
const MIN_COMMITS = FIRST_PAGE + 2
const ALL = 600
const UNKNOWN_SHA = 'f'.repeat(40)

/**
 * Shared `SettingsSource` contract suite, run against every implementation
 * (the nocked GitHub source, the fixture source) so each is a drop-in for the
 * other: a commit has exactly the port's keys and no author, the list is the
 * newest first with no repeats and pages as asked, and a commit outside the
 * page is still read by its SHA.
 * @param {string} name
 * @param {() => import('./settings-source.js').SettingsSource} createSource
 * @param {{arrange?: () => void}} [options] - `arrange` makes the backing store hold at least eight commits for the environment `infradev`, and answer for each of them
 */
export function describeSettingsSourceContract(
  name,
  createSource,
  { arrange = () => {} } = {}
) {
  describe(`SettingsSource contract: ${name}`, () => {
    async function everyCommit(source) {
      const { commits, hasMore } = await source.listSettings(ENVIRONMENT, ALL)

      expect(hasMore).toBe(false)

      return commits
    }

    test('lists commits with exactly a sha, a committedAt and a title, and never an author', async () => {
      arrange()

      const { commits } = await createSource().listSettings(ENVIRONMENT, ALL)

      expect(commits.length).toBeGreaterThanOrEqual(MIN_COMMITS)

      for (const commit of commits) {
        expect(Object.keys(commit).sort((a, b) => a.localeCompare(b))).toEqual([
          'committedAt',
          'sha',
          'title'
        ])
        expect(commit.sha).toMatch(SHA)
        expect(new Date(commit.committedAt).toISOString()).toBe(
          commit.committedAt
        )
        expect(commit.title).not.toBe('')
        expect(commit.title).not.toContain('\n')
      }
    })

    test('lists the newest commit first, each commit once', async () => {
      arrange()

      const commits = await everyCommit(createSource())
      const times = commits.map(({ committedAt }) => Date.parse(committedAt))

      expect(times).toEqual([...times].sort((a, b) => b - a))
      expect(new Set(commits.map(({ sha }) => sha)).size).toBe(commits.length)
    })

    test('pages: the newest limit commits, and hasMore says whether others follow', async () => {
      arrange()

      const source = createSource()
      const all = await everyCommit(source)
      const page = await source.listSettings(ENVIRONMENT, FIRST_PAGE)
      const wider = await source.listSettings(ENVIRONMENT, FIRST_PAGE * 2)

      expect(page.commits).toEqual(all.slice(0, FIRST_PAGE))
      expect(page.hasMore).toBe(true)
      expect(wider.commits).toEqual(all.slice(0, FIRST_PAGE * 2))
      expect(wider.hasMore).toBe(all.length > FIRST_PAGE * 2)
    })

    test('reads a commit outside the page by its SHA, as the list shows it', async () => {
      arrange()

      const source = createSource()
      const all = await everyCommit(source)
      const { commits: page } = await source.listSettings(
        ENVIRONMENT,
        FIRST_PAGE
      )
      const outside = all.find(({ sha }) => !page.some((c) => c.sha === sha))

      await expect(source.getCommit(outside.sha)).resolves.toEqual(outside)
    })

    test('says null, not an error, for a commit that does not exist', async () => {
      arrange()

      await expect(createSource().getCommit(UNKNOWN_SHA)).resolves.toBeNull()
    })

    test('says whether a commit is on main: a listed one is, one that does not exist is not', async () => {
      arrange()

      const source = createSource()
      const [newest] = await everyCommit(source)

      await expect(source.isOnMain(newest.sha)).resolves.toBe(true)
      await expect(source.isOnMain(UNKNOWN_SHA)).resolves.toBe(false)
    })
  })
}
