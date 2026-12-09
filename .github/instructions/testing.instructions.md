---
description: 'Use when writing or updating Vitest test files (*.test.js) in this repo — routes, services, adapters or plugins. Covers where tests live, naming, and MongoDB-backed integration test setup conventions.'
applyTo: '**/*.test.js'
---

# Testing Conventions

- All tests live under `tests/`, never beside the source. A test that imports a module and calls it goes in `tests/unit/`, mirroring `src/` exactly (e.g. `src/services/credential-service.js` → `tests/unit/services/credential-service.test.js`). A test that drives an entry point (route, handler, plugin, anything using `server.inject`) goes in `tests/integration/`, mirroring `src/`. Shared helpers, fakes, fixtures and the adapter contract suites go in `tests/fixtures/`. Fixtures the application itself loads at runtime (mock adapters) stay in `src/`.
- Use Vitest globals directly (`describe`, `test`, `expect`, `beforeAll`, `afterAll`) — no need to import them.
- Name tests after what a caller or user can observe. The outer `describe` is a plain-English subject (`expiring credentials`), never a function name with a `#` prefix, and each `test` title is a present-tense statement of the behaviour (`expires a credential that is past due`), not "should ...".
- Put back what a test changes. Set environment variables with `vi.stubEnv` and undo them with `vi.unstubAllEnvs()` in `afterEach` (or `afterAll` when set in `beforeAll`); never assign `process.env` directly. Replace `globalThis.fetch` with `vi.stubGlobal` and undo it with `vi.unstubAllGlobals()`. After `config.set`, restore the value read with `config.get` in `afterEach`. Pair every `vi.useFakeTimers()` with `vi.useRealTimers()`.
- Route tests are integration tests using `server.inject` against a real (in-memory) Mongo via `vitest-mongodb` — see any `tests/integration/routes/*.test.js` for the `beforeAll`/`afterAll` server setup pattern.
- The `npm test` script's env vars use Unix syntax and fail in PowerShell — on Windows run `$env:TZ='UTC'; npx vitest run --coverage` instead.
- Comparing two Mongo `_id`s returned from separate finds/inserts: use `.toString()` equality, not `toBe` (reference equality fails even when the ids are equal).
- `server.inject()`'s `result` is the raw handler return value, not re-parsed JSON — Mongo `ObjectId` fields stay real `ObjectId` instances in `result`. Always call `.toString()` on an `_id` pulled from `result` before using it in a same-test `.toBe()`/equality comparison.
- Run the full suite with `npm test`; use `npm run test:watch` while iterating.
