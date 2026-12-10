---
description: 'Use when writing or updating Vitest test files (*.test.js) in this repo — routes, services, adapters or plugins. Covers where tests live, naming, and MongoDB-backed integration test setup conventions.'
applyTo: '**/*.test.js'
---

# Testing Conventions

- Placement, naming, restoring state and Vitest globals follow the AICE `javascript-testing-standards` skill in ai-platform-agents; this file adds only this repo's setup below. Fixtures the application itself loads at runtime (mock adapters) stay in `src/`; shared helpers, fakes and the adapter contract suites go in `tests/fixtures/`.
- Divergence from AICE testing standard 2.4.1 (intercept HTTP with `nock`): some tests still replace `globalThis.fetch` with `vi.stubGlobal`. Migrating them to `nock` is tracked in DEFRA/ai-platform-discovery-docs#117 item 8; do not add new `fetch` stubs.
- Route tests are integration tests using `server.inject` against a real (in-memory) Mongo via `vitest-mongodb` — see any `tests/integration/routes/*.test.js` for the `beforeAll`/`afterAll` server setup pattern.
- The `npm test` script's env vars use Unix syntax and fail in PowerShell — on Windows run `$env:TZ='UTC'; npx vitest run --coverage` instead.
- Comparing two Mongo `_id`s returned from separate finds/inserts: use `.toString()` equality, not `toBe` (reference equality fails even when the ids are equal).
- `server.inject()`'s `result` is the raw handler return value, not re-parsed JSON — Mongo `ObjectId` fields stay real `ObjectId` instances in `result`. Always call `.toString()` on an `_id` pulled from `result` before using it in a same-test `.toBe()`/equality comparison.
- Run the full suite with `npm test`; use `npm run test:watch` while iterating.
