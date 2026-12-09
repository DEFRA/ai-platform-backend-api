# Project Guidelines

**ai-platform-backend-api** — Core Delivery Platform (CDP) Node.js backend. Hapi JSON API with MongoDB persistence, AWS/Azure integration, and enterprise-grade observability.

## Architecture

- **Layered structure**:
  - `src/routes/` — HTTP route definitions and thin request/response handling (validation via Joi, then delegate to services)
  - `src/services/` — Business logic, transactions, orchestration (no direct DB access)
  - `src/plugins/` — Hapi plugin initialization (logger, MongoDB connection, pulse/health, request tracing, routing)
  - `src/common/` — Shared utilities (logging helpers, MongoDB locks, validation, startup helpers)
- **Plugin-based initialization**: Database, logging, metrics, and middleware are registered as Hapi plugins at startup via `src/plugins/`.
- **Dependency injection**: Services and handlers access injected dependencies through `server.app` container for easier testing and decoupling.
- **No business logic in routes**: Route handlers validate input (Joi, reject unknown keys), call one service, and map the result.

## Build and Test

- **Install**: `npm install` (Node.js ≥24 required)
- **Dev server**: `npm run dev` (watches for changes, runs on port defined in config)
  - Debug mode: `npm run dev:debug` (Node inspector on `0.0.0.0:9229`)
- **Tests**: `npm test` (Vitest with coverage reporting, `vitest-mongodb` for MongoDB-backed tests; see `vitest.config.js`)
  - Watch mode: `npm test:watch`
  - Coverage thresholds are enforced in CI
- **Linting**:
  - ESLint with the full neostandard style rules (no `noStyle`): `npm run lint` (--fix available via `npm run lint:fix`). There is no Prettier; neostandard is the only formatter for JavaScript. Lines are at most 80 characters (`@stylistic/max-len`, URLs excepted); wrap long code, strings and comments rather than disabling the rule.
  - Pre-commit hook: `npm run git:pre-commit-hook` runs security audit, lint, and tests
- **Production**: `npm start` (NODE_ENV=production, loads `.env` if available)
- **Security**: `npm run security-audit` — blocks on critical-level vulnerabilities

## Conventions

- **JSDoc**: Every exported function has JSDoc comments.
- **Exports at the bottom**: Declare without `export`, then list every name in one `export { ... }` block after all other code, one name per line.
- **Routes are thin**: Validate input with Joi, reject unknown keys for payload/query/path schemas (`.unknown(false)`), allow unrelated transport headers where required (`.unknown(true)`), then call exactly one service method, then map and return the result.
- **Services own business logic**: Services orchestrate data access, validation, and external integrations. They do not perform HTTP request/response handling.
- **Dependency injection via server.app**: Services access MongoDB, config, and other dependencies through the injected `server.app` container, not via direct imports or global state.
- **Azure/APIM integration** (if applicable): Calls to Azure APIM go through dedicated adapter functions (e.g. `adapters/azure/apim-management-client.js`) behind a port interface (e.g. `CredentialIssuer` with `issue()`, `renew()`, `revoke()`, `suspend()`). Services never call Azure directly.
- **Sensitive data handling**:
  - Never log or persist full subscription keys or tokens. Return the full credential secret only at the approved one-time-reveal points the API contract requires — a research credential's creation, credential rotation (rotation deliberately mints a new secret and invalidates the old one, so revealing it once at that point is equivalent to creation, not a repeat exposure), and a team admin's audited reveal with a reason. A team's secret is never returned at creation (it goes to the vault when its first model activates); use `keyHint` (last 4 characters) everywhere else, including subsequent reads/lists of the same credential.
  - Use `Idempotency-Key` headers on endpoints that create resources to prevent duplicates on retries.
- **Error handling**: Use `@hapi/boom` with stable `code` fields so the frontend can map errors to user-facing messages.
- **Authentication**: every route except `GET /health` and the maintenance route needs an Entra access token (`Authorization: Bearer`), validated by `src/plugins/auth.js` (`@hapi/jwt`) and `src/common/helpers/auth/identity.js` before any handler runs; `x-user-id` is ignored and must not be read or put in a schema. Each route declares `options.app.access` (`ACCESS` in `src/common/helpers/auth/access.js`), and routes take the actor from `request.auth.credentials`. Team and Platform Admin rights are checked only in `access.js` (404 non-member, 403 `admin-required` or `platform-admin-required`, every refusal audited). Maintenance routes validate `x-maintenance-token`.
- **Network isolation**: The backend has no public ingress — it is only reachable inside the CDP network.
- **MongoDB write locks**: Guard non-atomic multi-step writes with `server.locker`/`request.locker` (`mongo-locks`, see README's [MongoDB Locks](../README.md#mongodb-locks) section): acquire via `const lock = await server.locker.lock('unique-resource-name')`, bail out if `!lock`, and always release in a `finally` (or use `await using lock = ...` for automatic release — note test coverage reports don't like that syntax). Keep the locked section small and atomic.

## GitOps operations and messaging

- **One operation per request per file.** A team change is an `operations` document (`src/operations/`), one per request per team file; later requests for the same file wait as `queued` and merge. The backend never writes to GitHub: it publishes commands and reads events.
- **The state table is the single source**: `src/operations/operation-state-machine.js` holds the states, ranks and transitions. Do not restate them in services, routes or the view; read them from it.
- **Handlers are idempotent and throw only for transient failures.** An event that is invalid, duplicate, stale or uncorroborated is logged and acknowledged; a thrown error is retried and then reaches the dead-letter queue.
- **Ports are passed by factory** (`CommandPublisher`, `TeamFileReader`, the run reader, the corroborator): modules take them as arguments with a default, never import a concrete adapter, so the mock and in-memory versions swap in and contract tests run against each.
- **Backend GitHub tokens are read-only.** `createGithubAppClient` needs explicit `repositoryNames` and `permissions`, refuses any `write` permission and any request that is not a GET or HEAD. Do not add a write call or widen the allow-list; dispatch belongs to the GitOps worker.
- **The schema source is `src/contracts/aip-gitops`**, vendored from `ai-platform-infra`. Change it only with `npm run contracts:sync -- {ref}`, never by hand; `npm run contracts:check` runs in CI. See [message-contracts.instructions.md](instructions/message-contracts.instructions.md).

## Engineering standards (AICE)

The Defra AICE JavaScript skills live in one place, the [ai-platform-agents skills folder](https://github.com/DEFRA/ai-platform-agents/tree/main/.github/skills): [javascript-style-guide](https://github.com/DEFRA/ai-platform-agents/tree/main/.github/skills/javascript-style-guide), [javascript-testing-standards](https://github.com/DEFRA/ai-platform-agents/tree/main/.github/skills/javascript-testing-standards) and [javascript-review-standards](https://github.com/DEFRA/ai-platform-agents/tree/main/.github/skills/javascript-review-standards) (no `javascript-design-language`; this is a JSON API with no UI). They come from [DEFRA/aice-team](https://github.com/DEFRA/aice-team). Read them there rather than re-deriving their rules from memory. This codebase must follow them, in addition to this repo's own conventions above. Key points: ES modules with named exports only (no default exports); function declarations over arrow functions except for callbacks; classes only when state/dependencies genuinely need encapsulating, otherwise factory or standalone functions; exact-pinned dependency versions (no `^`/`~`); `vi.mock()` only for modules this repo owns, `nock` for network calls, never a hand-rolled stand-in for a third-party type. Where this repo's existing convention differs from the AICE guide (for example JSDoc style, already aligned above), the more specific rule in this file wins; otherwise follow AICE.

**Keeping AICE skills current**: refresh them in `ai-platform-agents`, not here. This repo holds no copy.

## Code Quality and Design Principles

- Apply SOLID principles pragmatically to JS modules (not just classes):
  - **Single responsibility**: routes validate and delegate; services own one area of business logic; adapters own one external integration. Don't let a service reach into another service's collection or an adapter leak business rules.
  - **Open/closed**: extend behaviour by adding new services/adapters/routes rather than editing a shared helper to special-case a new feature.
  - **Liskov substitution**: any adapter implementing a port (e.g. `CredentialIssuer`) must be a drop-in replacement for another implementation of that port — same inputs/outputs, no extra required side effects.
  - **Interface segregation**: ports expose only the methods callers need (e.g. `CredentialIssuer.issue()`), not a large multi-purpose interface.
  - **Dependency inversion**: services depend on port interfaces (`CredentialIssuer`) injected as parameters/defaults, never on a concrete adapter (e.g. the real Azure client) directly, so a mock or alternate implementation can be substituted without changing the service.
- **API layer is a RESTful JSON API**: model routes around resources and plural nouns (`/v1/models`, `/v1/credentials`), use the correct HTTP method per operation (`GET` read, `POST` create, `PATCH`/`POST .../renew` for partial updates or actions, `DELETE` remove), return the correct status code (`200`/`201`/`204`/`4xx`/`5xx`), set a `Location` header on `201 Created` responses, and always request/respond with JSON (`application/json`) — never HTML or plain text.

## Naming conventions

- **Directories and JS files**: `kebab-case` (e.g. `src/adapters/azure/apim-management-client.js`).
- **Routes (URL paths)**: lowercase, plural resource nouns with hyphens (e.g. `/v1/models`, `/v1/credentials`).
- **Environment variables**: `UPPER_SNAKE_CASE`.
- **Config keys**: `lowerCamelCase`, accessed via the `convict`-based config module for application configuration reads; test/setup/bootstrap code may set `process.env` directly when required.
- **Test files**: `<name>.test.js` under `tests/`, never beside the source: `tests/unit/` mirrors `src/` exactly for a test that imports a module and calls it; `tests/integration/` mirrors `src/` for a test that drives an entry point (route, plugin or handler, anything using `server.inject`); shared helpers, fakes and contract suites live in `tests/fixtures/`.

## Branching and version control

- `main` is always shippable — it must build, pass all tests, and be deployable at any time.
- All work happens on branches, never directly on `main`. Follow trunk-based development with short-lived feature branches and pull requests.
- Branch naming: `<type>/<brief-description>` (`feature/`, `fix/`, `docs/`, `refactor/`, `test/`, `chore/`).
- Commit messages use conventional format: `type: short description` (`feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`).
- Open a pull request and get it reviewed before merging to `main`.

## Quality gates

CI (`.github/workflows/check-pull-request.yml`) currently runs on every PR: `npm run security-audit`, `npm ci`, `npm run lint`, `npm test` (coverage), and a Docker image build test. All of these must pass before merging.

- SonarCloud scan is active in `check-pull-request.yml`, `publish.yml` and `publish-hotfix.yml` (`GITHUB_TOKEN` and `SONAR_TOKEN` secrets configured).
- Follow the Defra tiered coverage targets as the aspiration for any code you touch: ≥90% global, ≥95% for core business logic, 100% for error handling and security-critical paths — and never let coverage decrease from the current baseline.
- At least one approving code review from another developer before merging.

## Allowed / discouraged dependencies

This repo already complies with Defra's dependency guidance — keep it that way when adding new packages:

- Hapi, not Express/Fastify/Koa.
- Standalone `joi`, not the deprecated `@hapi/joi`.
- Native `mongodb` driver, not `mongoose`.
- Native `fetch`/`undici`, not `request` or `axios`.
- `neostandard` with its style rules on, not bare `eslint`/`prettier`/`standard` configs; there is no Prettier.
- No TypeScript without an approved exception — vanilla JS with JSDoc.
- No `lodash` or `moment` — use native JS methods instead.
- New dependencies must be widely used, actively maintained, and compatible with the current Node.js LTS.

## Security

- Follow OWASP Secure Coding Practices.
- Never log PII or secrets. Only persist/return approved user fields required by the current API contract (for example `displayName` and `email` for users), and avoid unnecessary exposure. Logging is structured JSON via `hapi-pino` + `@elastic/ecs-pino-format`; the no-PII rule applies to every log line, including error/debug levels.
- Validate and sanitise route input with `joi`: reject unknown keys for payload/query/path schemas, and allow unrelated transport headers where appropriate.
- Build MongoDB queries via the native driver's query object syntax, never by concatenating user input into query strings or `$where` expressions.
- Never log or persist full subscription keys or tokens; return a full credential secret only in the one-time creation response, and return only `keyHint` (last 4 characters) in all other contexts.
- Use `Idempotency-Key` headers on endpoints that create resources.
- Authentication is Entra-token based (`PORTAL_AUTH_*` config; see the README's Authentication section): no route trusts an identity header, and audit records carry `oid`, `tid`, `azp`, `uti` and the role used, never a token. The maintenance routes use `x-maintenance-token`; the backend has no public ingress and does not implement its own sign-in flow.
- Only use approved MCP servers (see [Defra MCP guidance](https://defra.github.io/defra-ai-sdlc/pages/appendix/defra-mcp-guidance/)) — do not enable community or self-built MCP servers.

## Documentation

- Write JSDoc comments for exported functions (already an established convention above).
- Keep the README up to date with setup, run, and environment variable changes.
- Keep every `.md` file you create or edit (plans, READMEs, instructions, notes) short, accurate and consolidated: no padding, no repeated detail, no long history. Link to the authoritative source instead of copying it, and update an existing section rather than appending a new one. Explain at length in chat if useful; the documents stay concise.
- Document breaking changes in PR descriptions.

## How Copilot should respond

- Follow conventions already in the codebase — check existing patterns first.
- Prefer modifying existing files over creating new ones when the change fits naturally.
- Provide minimal diffs touching only the necessary files; do not refactor unrelated code.
- The site is not live: build to the current design only, treating the `ai-platform-discovery-docs` design as authoritative. Never add legacy support, backwards-compatible fallbacks or old-and-new code paths; remove superseded code outright. Ask if unsure.
- Always include or update tests for changed behaviour.
- Before every commit or pull request, run `npm run lint:fix`, then confirm `npm run lint` and `npm test` pass. Never skip the hook with `--no-verify`. `.gitattributes` and `core.autocrlf=input` keep Windows checkouts LF so a local lint matches CI.
- Keep solutions DRY: before adding new utilities, search `src/common/` and existing services for similar code.
- Any bug fix — from a code review comment, a deployed defect, or a failing test — must ship with a regression test (unit, integration, or journey, whichever fits) that fails without the fix and passes with it; a fix with no new/updated test is incomplete, not just unpolished.
- After implementing any plan or feature, update `ai-platform-frontend/docs/plans/implemented/implemented-features.md` and then check `ai-platform-discovery-docs` `build-stories.md#status` for built state that is missing or stale, adding it in a separate pull request there. Follow [implemented-features.instructions.md](instructions/implemented-features.instructions.md); do not wait to be asked.
- Keep the mirror: `ai-platform-frontend` `docs/plans/remaining.md` ("At a glance" table) and `ai-platform-discovery-docs` `build-stories.md#status` must agree, with a row in `remaining.md` for every story not fully built and for each unbuilt part of a built story. When your change builds or changes a story, update both, each in its own pull request; move an item to `implemented/` in the frontend repo only when it is fully built, otherwise keep its row.
- After opening a pull request, request Copilot review (`gh pr edit <n> --add-reviewer "@copilot"`), fix every comment and resolve every thread, then request a human reviewer; Copilot never replaces the required approval. Follow [pull-requests.instructions.md](instructions/pull-requests.instructions.md); do not wait to be asked.
- If a request conflicts with these instructions, or would use a discouraged library, skip tests, hardcode a secret, or break a quality gate — flag it explicitly and do not proceed silently.

## Licence

All code is published under the [Open Government Licence v3](../LICENCE) unless an exception is approved.
