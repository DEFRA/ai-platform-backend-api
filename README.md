# ai-platform-backend-api

Core delivery platform Node.js Backend Template.

- [Documentation](#documentation)
- [Requirements](#requirements)
  - [Node.js](#nodejs)
- [How to set up local development](#how-to-set-up-local-development)
  - [1. Local MongoDB in Docker](#1-local-mongodb-in-docker)
  - [2. Install and run](#2-install-and-run)
  - [Mock vs live at a glance](#mock-vs-live-at-a-glance)
  - [.env: mock vs live](#env-mock-vs-live)
- [Local development](#local-development)
  - [Testing](#testing)
  - [Production](#production)
  - [Npm scripts](#npm-scripts)
  - [Update dependencies](#update-dependencies)
  - [Formatting](#formatting)
    - [Windows line breaks](#windows-line-breaks)
- [API endpoints](#api-endpoints)
  - [People and identity](#people-and-identity)
- [Development helpers](#development-helpers)
  - [MongoDB Locks](#mongodb-locks)
  - [Schema backfills](#schema-backfills)
  - [Proxy](#proxy)
  - [GitOps operations](#gitops-operations)
  - [Testing against live Azure resources (sandbox)](#testing-against-live-azure-resources-sandbox)
- [Docker](#docker)
  - [Development image](#development-image)
  - [Production image](#production-image)
  - [Docker Compose](#docker-compose)
  - [Test a deploy over SQS locally](#test-a-deploy-over-sqs-locally)
  - [Dependabot](#dependabot)
  - [SonarCloud](#sonarcloud)
- [Licence](#licence)
  - [About the licence](#about-the-licence)

## Documentation

- [Implemented features](../ai-platform-frontend/docs/plans/implemented/implemented-features.md) — what's been built
  so far across this repo and `ai-platform-frontend`, for new joiners.

## Requirements

### Node.js

Please install [Node.js](http://nodejs.org/) `>= v24` and [npm](https://nodejs.org/) `>= v11`. You will find it
easier to use the Node Version Manager [nvm](https://github.com/creationix/nvm)

To use the correct version of Node.js for this application, via nvm:

```bash
cd ai-platform-backend-api
nvm use
```

## How to set up local development

The same guide, with each repo's own `.env`, is in the
[frontend](https://github.com/DEFRA/ai-platform-frontend#how-to-set-up-local-development),
[backend](https://github.com/DEFRA/ai-platform-backend-api#how-to-set-up-local-development) and
[worker](https://github.com/DEFRA/ai-platform-worker#how-to-set-up-local-development) READMEs. The stack is
MongoDB `:27017` ← backend `:3001` ← frontend `:3000`, plus the frontend's mock sign-in provider `:3100` and, only to
test real GitOps, Floci (local AWS) `:4566` and the worker `:3002`. Prerequisites: Node.js 24 (`nvm use`) and Docker.

### 1. Local MongoDB in Docker

Either use this repo's compose file (MongoDB 7, data in the `mongodb-data` volume):

```bash
docker compose up mongodb -d
```

or a standalone container (same image and port):

```bash
docker run -d --name aip-mongo -p 27017:27017 -v aip-mongo-data:/data/db mongo:7.0.28
docker exec aip-mongo mongosh --quiet --eval "db.hello().ok"   # prints 1 when ready
```

No authentication and no replica set are needed. Only one container can hold port 27017 (`docker ps` to check). Then
`MONGO_URI=mongodb://localhost:27017` (the default). To reset the data: `docker rm -f aip-mongo` and
`docker volume rm aip-mongo-data`. Atlas also works through `MONGO_URI`, but never commit its credentials.

### 2. Install and run

```bash
npm install
npm run dev          # restarts on change, which clears the in-memory mock vault; use npm run dev:nowatch to keep it
```

Create `.env` in the repo root first (gitignored; `npm run dev` loads it, restart after any change) from the table
below. The backend refuses to start without the three `PORTAL_AUTH_*` ids and fetches the token signing keys at
startup, so in the mock mode start the frontend's `npm run dev:mock-oidc` **before** the backend. Check with
`curl http://localhost:3001/health`.

### Mock vs live at a glance

|                      | All mock (no Azure, GitHub or AWS access)                                                                 | Live (real Azure and GitHub)                                                                                                       |
| :------------------- | :-------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------- |
| Start, in order      | MongoDB, the frontend's `npm run dev:mock-oidc`, `npm run dev` here, then the frontend                    | MongoDB, `npm run dev` here, then the frontend (no mock provider)                                                                  |
| Frontend `.env`      | its [mock `.env`](https://github.com/DEFRA/ai-platform-frontend#mock-vs-live-at-a-glance), same three ids | its [live `.env`](https://github.com/DEFRA/ai-platform-frontend#mock-vs-live-at-a-glance)                                          |
| Credentials          | in-memory issuer and vault                                                                                | real APIM subscriptions and Key Vault secrets through ARM (`MOCK_TIERS=team` keeps the team tier mocked: no real team gateway yet) |
| Model catalogue      | local seed fixture                                                                                        | read from `ai-platform-infra` at a release tag, through a GitHub App                                                               |
| Team deployments     | staged mock GitOps events; no worker                                                                      | still mock by default; real GitOps needs the [extra settings below](#real-gitops-optional) and the worker                          |
| People search, usage | invented                                                                                                  | still mock (`graph` is not wired; `log-analytics` needs a workspace)                                                               |
| You need             | nothing external                                                                                          | an ARM app registration, an `AIP_ENVIRONMENTS` entry, a GitHub App                                                                 |

### .env: mock vs live

Set these (leave unset or blank any that show a dash):

| Variable                      | All mock                               | Live                                  | Notes                                                                                   |
| :---------------------------- | :------------------------------------- | :------------------------------------ | :-------------------------------------------------------------------------------------- |
| `PORTAL_AUTH_MOCK_ISSUER_URL` | `http://localhost:3100`                | -                                     | Local only; refused in production; must be unset for live                               |
| `PORTAL_AUTH_TENANT_ID`       | `22222222-2222-4222-8222-222222222222` | Defra Entra tenant ID                 | Required lowercase GUID; the backend refuses to start without it                        |
| `PORTAL_AUTH_AUDIENCE`        | `44444444-4444-4444-8444-444444444444` | `api-aip-portal` client ID            | Required; the frontend's `AZURE_API_CLIENT_ID`                                          |
| `PORTAL_AUTH_CLIENT_ID`       | `33333333-3333-4333-8333-333333333333` | `app-aip-portal` client ID (frontend) | Required; the frontend's `AZURE_CLIENT_ID`                                              |
| `MONGO_URI`                   | `mongodb://localhost:27017`            | `mongodb://localhost:27017`           | Default `mongodb://127.0.0.1:27017/`                                                    |
| `MONGO_DATABASE`              | `ai-platform-backend-api`              | `ai-platform-backend-api`             | Default                                                                                 |
| `PROVISIONING_MODE`           | `mock`                                 | `live`                                | Default `mock`; refused in prod                                                         |
| `CATALOGUE_SOURCE`            | `file`                                 | `github`                              | Default `file`                                                                          |
| `TENANT_ORCHESTRATOR`         | `mock`                                 | `mock`                                | `sqs` for real GitOps (below); refused in prod when `mock`                              |
| `DIRECTORY_MODE`              | `mock`                                 | `mock`                                | Default; `graph` is not wired yet                                                       |
| `USAGE_MODE`                  | `mock`                                 | `mock`                                | Default; `log-analytics` needs `logAnalyticsWorkspace` in `AIP_ENVIRONMENTS`            |
| `MOCK_TIERS`                  | -                                      | `team`                                | Tiers kept on the mock issuer in live mode                                              |
| `ENABLED_GATEWAYS`            | -                                      | `azure-apim`                          | Default                                                                                 |
| `AZURE_ARM_AUTH_METHOD`       | -                                      | `client-secret`                       | Default and the only local option; deployed instances use `federated`                   |
| `AZURE_ARM_TENANT_ID`         | -                                      | ARM app registration tenant ID        | Required in live                                                                        |
| `AZURE_ARM_CLIENT_ID`         | -                                      | ARM app registration client ID        | Required in live                                                                        |
| `AZURE_ARM_CLIENT_SECRET`     | -                                      | ARM app registration secret           | Required in live with `client-secret`                                                   |
| `RESEARCH_ENVIRONMENT`        | -                                      | `infradev`                            | Default; must be a key of `AIP_ENVIRONMENTS`                                            |
| `AIP_ENVIRONMENTS`            | -                                      | one-line JSON (below)                 | Required in live; the entry needs `apimName` and `tenantsVault`                         |
| `CATALOGUE_REPO`              | -                                      | `DEFRA/ai-platform-infra`             | Default                                                                                 |
| `CATALOGUE_REF`               | -                                      | a release tag, for example `v0.14.0`  | Required with `github`                                                                  |
| `GITHUB_APP_ID`               | -                                      | GitHub App ID                         | Required for the `github` catalogue and for `sqs`, with this or `GITHUB_CLIENT_ID`      |
| `GITHUB_CLIENT_ID`            | -                                      | GitHub App client ID                  | The alternative to `GITHUB_APP_ID` (GitHub's current guidance); it wins if both are set |
| `GITHUB_APP_INSTALLATION_ID`  | -                                      | installation ID                       | Required with either; a separate value that picks which installation to get a token for |
| `GITHUB_APP_PRIVATE_KEY`      | -                                      | the `.pem`, base64 on one line        | Required with the App                                                                   |
| `GITHUB_TOKEN`                | -                                      | a PAT with Contents:Read              | The alternative for the catalogue only (not `sqs`)                                      |

`AIP_ENVIRONMENTS` on one line, keyed by environment name (`subscriptionId`, `resourceGroup`, `foundryAccounts` and,
for usage, `logAnalyticsWorkspace` are also read). Keep a `sandbox` entry while any credential issued before
`environment` was stored is still live, because those count as `sandbox`:

```json
{
  "sandbox": {
    "subscriptionId": "<id>",
    "resourceGroup": "<rg>",
    "apimName": "<apim>",
    "foundryAccounts": ["<aif>"],
    "tenantsVault": "<kv>"
  },
  "infradev": {
    "subscriptionId": "<id>",
    "resourceGroup": "<rg>",
    "apimName": "<apim>",
    "foundryAccounts": ["<aif>"],
    "tenantsVault": "<kv>",
    "logAnalyticsWorkspace": "<law>"
  }
}
```

#### Real GitOps (optional)

Add these to the live `.env` (the GitHub App settings above are required too), start Floci
(`docker compose up floci -d`, which creates the topics and queues), and run the
[worker](https://github.com/DEFRA/ai-platform-worker#mock-vs-live-at-a-glance):

| Variable                    | Value                                                         |
| :-------------------------- | :------------------------------------------------------------ |
| `TENANT_ORCHESTRATOR`       | `sqs` (replaces `mock`)                                       |
| `AWS_SQS_ENDPOINT`          | `http://localhost:4566`                                       |
| `AWS_SNS_ENDPOINT`          | `http://localhost:4566`                                       |
| `GITOPS_COMMANDS_TOPIC_ARN` | `arn:aws:sns:eu-west-2:000000000000:aip_gitops_commands.fifo` |
| `GITOPS_EVENTS_QUEUE_URL`   | `http://localhost:4566/000000000000/aip_gitops_events.fifo`   |
| `AWS_REGION`                | `eu-west-2` (the default)                                     |
| `AWS_ACCESS_KEY_ID`         | `test` (the default is a dummy; Floci accepts any)            |
| `AWS_SECRET_ACCESS_KEY`     | `test` (the default is a dummy; Floci accepts any)            |

Optional, the same in both modes. The values shown are the defaults or local values, so you can leave them all out:

| Variable                            | Local value                          | Notes                                                                                                       |
| :---------------------------------- | :----------------------------------- | :---------------------------------------------------------------------------------------------------------- |
| `HOST`, `PORT`                      | `0.0.0.0`, `3001`                    |                                                                                                             |
| `ENVIRONMENT`                       | `local`                              | The CDP environment name                                                                                    |
| `LOG_ENABLED`, `LOG_LEVEL`          | `true`, `info`                       |                                                                                                             |
| `LOG_FORMAT`                        | `pino-pretty`                        | `ecs` in production                                                                                         |
| `LOG_SLOW_CALL_MS`                  | `1000`                               | A call at or over this is logged at `info`, a faster success at `debug`; `0` logs every call at `info`      |
| `ENABLE_METRICS`                    | `false`                              | `true` in production: records `callDuration` and `callCount`; set `AWS_EMF_ENVIRONMENT=Local` to see them   |
| `HTTP_PROXY`, `NO_PROXY`            | unset, `localhost,127.0.0.1`         | Leave `HTTP_PROXY` unset locally                                                                            |
| `TRACING_HEADER`                    | `x-cdp-request-id`                   |                                                                                                             |
| `MONGO_RETRY_WRITES`                | unset                                | `true` or `false` overrides the connection string                                                           |
| `MONGO_READ_PREFERENCE`             | unset                                | For example `primary`; overrides the connection string                                                      |
| `APIM_RESEARCH_API_ID`              | `research`                           | The API the research subscription is scoped to; the platform's `research` API                               |
| `DIRECTORY_ALLOWED_DOMAINS`         | `defra.gov.uk,defra.onmicrosoft.com` | To sign in with a test account on another domain, add it here and to the frontend's `ALLOWED_EMAIL_DOMAINS` |
| `USAGE_CARBON_ENABLED`              | `false`                              | Adds estimated carbon to usage; off until the factors are agreed                                            |
| `MAINTENANCE_SCHEDULER_ENABLED`     | `true`                               | The in-process credential expiry sweep, so it does not depend on an external caller                         |
| `MAINTENANCE_SCHEDULER_INTERVAL_MS` | `300000`                             | Five minutes; lower it (for example `5000`) to see an expiry quickly                                        |

The backend has no `ALLOWED_EMAIL_DOMAINS` setting, so a line with that name in your `.env` has no effect.

## Local development

### Git hooks

Install git hooks (optional)

```bash
npm run git:hooks
```

### Testing

To test the application run:

```bash
npm run test
```

All tests live under `tests/`, never beside the source: `tests/unit/` mirrors `src/` and covers a module that is imported and called, `tests/integration/` mirrors `src/` and covers an entry point (route, plugin or handler, anything using `server.inject`), and `tests/fixtures/` holds the shared helpers, fakes and adapter contract suites.

### Production

To mimic the application running in `production` mode locally run:

```bash
npm start
```

### Npm scripts

All available Npm scripts can be seen in [package.json](./package.json).
To view them in your command line run:

```bash
npm run
```

### Update dependencies

To update dependencies use [npm-check-updates](https://github.com/raineorshine/npm-check-updates):

> The following script is a good start. Check out all the options on
> the [npm-check-updates](https://github.com/raineorshine/npm-check-updates)

```bash
ncu --interactive --format group
```

### Formatting

neostandard enforces the code style: run `npm run lint:fix` to fix it. There is no separate formatter. Lines are at most 80 characters (`@stylistic/max-len`, URLs excepted), so wrap long code, strings and comments, and put long URLs or queries in named constants.

#### Windows line breaks

If you are having issues with line breaks on Windows update your global git config by running:

```bash
git config --global core.autocrlf false
```

## API endpoints

| Endpoint       | Description |
| :------------- | :---------- |
| `GET: /health` | Health      |

### Authentication

Every route except `GET /health` and `POST /maintenance/expire-credentials` (which keeps its own
`x-maintenance-token`) needs `Authorization: Bearer {Entra access token}` and answers `401`
`{ "code": "invalid-token" }` with a `WWW-Authenticate` header otherwise. An `x-user-id` header is
ignored. The token is the one the portal's frontend obtained for the signed-in person (or, for the
two catalogue reads `GET /v1/models` and `GET /v1/models/{slug}`, and `GET /v1/limits/research`, only, for the frontend itself). It is
validated before any handler runs (design E `#portal` in `ai-platform-discovery-docs`): an `RS256` signature from the tenant's published keys (fetched when the server starts, which
refuses to start if it cannot), then issuer, `tid`, audience, `ver` 2.0, `azp` (the frontend's client ID),
`azpacr` not 0, times with 60 seconds' skew and at most 2 hours between `iat` and `exp`, and the token
type from `idtyp` with `scp` (`user` with `Portal.Access`, or `app` with no `scp`). A person's token also
needs `acct` 0 (not a guest), an `oid` and a `users` record (created by `PUT /v1/users/me`).

| Variable                      | Value                                                                                                                  |
| :---------------------------- | :--------------------------------------------------------------------------------------------------------------------- |
| `PORTAL_AUTH_TENANT_ID`       | The Defra Entra tenant ID (required)                                                                                   |
| `PORTAL_AUTH_AUDIENCE`        | The client ID of this instance's `api-aip-portal-{instance}` registration, the `aud` of every token (required)         |
| `PORTAL_AUTH_CLIENT_ID`       | The client ID of this instance's frontend registration, the `azp` of every token (required)                            |
| `PORTAL_AUTH_MOCK_ISSUER_URL` | Local development only, refused in production: the frontend's mock OpenID provider, whose `/jwks` serves the keys used |

Each route declares what it needs in `options.app.access` (`src/common/helpers/auth/access.js`); a route
that declares none refuses every token, and `tests/integration/routes/route-access.test.js` lists every route with its
access. Team and Platform Admin rights are checked only in `access.js`, which answers `404` to a non-member,
`403 admin-required` or `403 platform-admin-required`, and audits each refusal. Audit records carry `oid`,
`tid`, `azp`, `uti` and the role used, never a token. Background work with no request (the expiry sweep, a
lazy expiry, an operation's own steps) acts as the system actor (`src/common/helpers/auth/system-actor.js`):
`actorUserId` `app:ai-platform-backend`, role `system`, no `oid` or tenant, no team role and not a Platform
Admin. Expiry audit records written before this change name the credential's owner as `actorUserId`; from
this change they name `app:ai-platform-backend`, so query them by `resourceId`, not by actor (4 November 2026).
In tests, `tests/fixtures/portal-token.js` signs tokens with a throwaway key and serves its JWKS
through `nock`.

### Business limits

The backend owns every business limit the portal shows or checks (`src/common/limits.js`); the routes enforce them and the
portal validates client-side from the same values. `GET /v1/limits` (any signed-in person) returns them, and
`GET /v1/limits/research` returns only `{ credentialDays }` and also takes the frontend's app-only token, so pages shown
before sign-in can say how long a personal key lasts. `GET /v1/credentials` returns `{ items, renewalCap }`. A team named
`new` is given the slug `new-2`, because `/teams/new` is the create page. Limits are read from configuration when the
server starts, so a change needs a restart; nothing is stored in MongoDB. The service code shape (three letters or
numbers, in any case) is fixed rather than configurable, because the team file's schema requires it.

| Variable                       | Default | Limit                                            |
| :----------------------------- | :------ | :----------------------------------------------- |
| `LIMITS_TEAM_NAME_MAX`         | `60`    | Longest team name                                |
| `LIMITS_TEAM_DESCRIPTION_MAX`  | `500`   | Longest team description                         |
| `LIMITS_REASON_MAX`            | `500`   | Longest reason for an admin or credential action |
| `LIMITS_PURPOSE_MAX`           | `500`   | Longest purpose for a personal key               |
| `LIMITS_SEARCH_MIN`            | `2`     | Fewest characters in a search                    |
| `LIMITS_SEARCH_MAX`            | `100`   | Most characters in a search                      |
| `LIMITS_MODELS_PER_REQUEST`    | `20`    | Most models in one request                       |
| `RESEARCH_CREDENTIAL_TTL_DAYS` | `7`     | Days a personal key lasts (`credentialDays`)     |
| `RESEARCH_RENEWAL_CAP`         | `3`     | Renewals a personal key allows (`renewalCap`)    |

### People and identity

> [!IMPORTANT]
> A person is keyed on their Entra object ID and tenant ID (`oid`, `tid`), which `PUT /v1/users/me`
> takes from the validated token's claims (it reads no body) at every sign-in and answers `200 { user, team }`
> (`POST /v1/users` is removed); a unique index on both holds that key. **Email is not unique**: it is
> display only and mutable (Microsoft advises never to key data on it), so two `users` records can
> share an email, for example a leaver who returns with a new object ID. Sign-in binds nothing by
> email: no record and no membership is ever matched on it. Every GitOps change names its requester as
> `entra:{oid}`, so look people up by `oid`, never by email (direction 14 October 2026).

> [!IMPORTANT]
> Team membership is by person, from the directory (design F `#membership`); there are no invitations,
> and `teamMembers` carries no email. `POST /v1/teams/{id}/people/search` (body `{ search }`, 2 to 100
> characters, admins only) returns up to 20 eligible people, sorted by name, leaving out active members.
> `POST /v1/teams/{id}/members` takes `{ oid, role }` (both required; a key reused for another person or role is
> `409 idempotency-key-reused`, judged against the role the add asked for, stored on the membership as `requestedRole`,
> so a retry still replays after the member's role is changed): it reads the person again from the directory,
> refuses anyone not eligible (a UPN and mail on `DIRECTORY_ALLOWED_DOMAINS`, default `defra.gov.uk` and
> `defra.onmicrosoft.com`, no guests; a blank mail counts as none, and the email shown and stored is then the UPN) with `422 person-not-eligible` - also for an unknown `oid` - and
> makes the person's `users` record on `{ oid, tid }` (the Admin's own `tid`) if they have never signed
> in, which their first sign-in then finds. A unique index allows one active membership per person and
> team, and `GET /v1/teams/{id}` lists active members only. Both calls go through the `Directory` port (`src/adapters/directory.js`), chosen by
> `DIRECTORY_MODE`: `mock` (the default) searches the fictional people in
> `src/adapters/fixtures/directory-people.json`, whose `oid`s all start `5eed0000-0000-4000-8000-`, one
> being the journey person "Journey Test Member" (`journey.test.member@defra.gov.uk`); `graph` is the
> Microsoft Graph adapter, called on behalf of the signed-in Admin, which is built and tested but
> refused at start-up until B27 supplies the person's token. Prod refuses `mock`. A failed directory
> call is `503 directory-unavailable`. The backfill `2026-11-03-team-members-directory-only` removes
> invitations, keeps one active membership per person and team, unsets `email`, sets `requestedRole` from `role` on
> memberships that carry an `idempotencyKey` and deletes people with
> no `oid`; its counts, including teams left with no active Admin, are in the start-up log. A request that fails
> validation is logged by rule type only, never a path, key or value.

> [!IMPORTANT]
> Adding a person uses one address rule, `isEligible` (`src/services/directory-eligibility.js`): the address is
> trimmed and lower-cased, has exactly one `@`, no `#EXT#` anywhere, and a domain that is an exact match for one in the
> list, so a subdomain or look-alike is refused. It applies to the directory's user principal name and, when there is
> one, its mail. The backend has no email-domain rule at sign-in: `PUT /v1/users/me` is reached only with a validated
> delegated token, and the token's tenant (`tid`), audience, `azp` and account type (`acct`, which refuses a guest) decide
> who may sign in, so `ALLOWED_EMAIL_DOMAINS` and `403 domain-not-allowed` are removed (merge of main into PR 71, 5
> November 2026). A person an Admin added by their `defra.onmicrosoft.com` user principal name can sign in, and their
> first sign-in finds the record the add made. A directory search reads up to
> `DIRECTORY_SEARCH_MAX_PAGES` pages of 50 (default 5, following Graph's `@odata.nextLink`, which is only
> followed when it is the Graph users endpoint) within `DIRECTORY_SEARCH_TIMEOUT_MS` (default 10000, for the whole
> search; each call is also bound by `DIRECTORY_TIMEOUT_MS`), then leaves out members and ineligible people, so
> an addable person behind a first page of them is found; a search needing more pages answers with what it read,
> and the Admin narrows the search.

> [!IMPORTANT]
> A team carries an immutable `slug`, derived from its name on `POST /v1/teams` and made unique with a
> numbered suffix when two names derive the same one. It names the team's GitOps file
> (`environments/{env}/{slug}.json`), its gateway API path (`/{slug}`) and its model deployments
> (`{slug}-{model}`), so it is never regenerated when a team is renamed. Every `/v1/teams/{id}/...` route
> takes the team's slug or its id, and `GET /v1/teams/{id}` also lists `environments`: each environment
> the team has a tenant file in, with its gateway `limits`. A team's first request in a new environment
> copies the limits of its first environment.

> [!IMPORTANT]
> A team also carries a three-character `serviceCode` (`^[A-Z0-9]{3}$`, stored upper case), required
> on `POST /v1/teams` and changeable by an admin with `PATCH /v1/teams/{id}`, which also takes a
> `description` (trimmed, at most 500 characters, may be empty). Adding a member takes a `role`
> (`admin` or `user`, required), admins only. The service code attributes the
> team's AI use to its service for chargeback and reaches Azure as a resource tag. Every change goes
> through the `ServiceCodeVerifier` port, whose only adapter today is the mock
> (`SERVICE_CODE_KNOWN_CODES`, empty by default), so `verified` stays `false` until an authoritative
> CDP or Cloud Centre of Excellence source is agreed and a real adapter replaces it - the prod
> mock-refusal guard the other ports have belongs with that adapter.

## Development helpers

### Logs and metrics

Every call to another system goes through `observe(system, operation, fn)`
(`src/common/helpers/logging/observe.js`) and writes one line when it ends. The
field contract, which CDP's OpenSearch allow-list fixes, is design G
[Portal logs and metrics on CDP](https://github.com/DEFRA/ai-platform-discovery-docs/blob/main/src/content/design-observability.md#portal-telemetry).

- A call is `{system}.{operation}` (`github.contents.get`, `arm.put`, `graph.people.search`,
  `entra.token.obo`, `sns.publish`); a stage is `stage.{name}` (`authorisation`, `environments`,
  `releases`, `settings`, `resolve_deployment`, `change_history`). Both log at `debug` when
  faster than `LOG_SLOW_CALL_MS`, `info` at or over it and `warn` on failure. A request that
  made calls writes one `info` line, `request.summary`, when it ends.
- A call line has `event.duration` (nanoseconds), `event.outcome`, `event.reason`
  (a failure: `timeout`, `aborted`, `network`, `http_error`, `error`; a read through a cache:
  `cache_hit`, `cache_miss`, `cache_shared`), `http.response.status_code` and, on failure,
  `error.type` and `error.code`. Never an input, body, path, error message or person.
- The summary has the request's whole time in `event.duration` and, in `message`, each system's
  calls and time with the cache split, then the stages, for example
  `Request summary: github 24 calls 37012 ms (20 miss, 3 hit, 1 shared); arm 3 calls 410 ms; stages: authorisation 120 ms`.
  Stages are listed apart, so their time is not counted twice. A call outside a request (a sweep, the
  queue consumer) writes its own line and no summary.
- `callDuration` (ms) and `callCount` go through `cdp-metrics` with `operation` and `outcome` only; a
  cache hit or shared read records none. They are switched on by `ENABLE_METRICS` (default: on in
  production only; off elsewhere, so a local run sends none). The frontend and the GitOps worker wire
  metrics differently: the frontend records through its own `Metrics` object, and the worker gives its
  request scope or a call a metrics client. The line and metric names and dimensions are the same in all
  three, and only the wiring differs.
- An invalid name never stops a call: `observe` runs it and logs it as `{system}.invalid` (or
  `unknown.invalid` when the system is also invalid), and warns once per process without the name. A system
  is one word with no dot (it is the first segment of `event.action`, so `github.*` filters by system): a
  dotted system such as `a.b`, with any operation, valid or not, is logged as `unknown.invalid`. Only an
  operation may hold dots.
- `error.code` is the error's `code`, or its direct cause's (one level deep), kept as text when it is a plain
  token: `ETIMEDOUT`, or a number such as `42` logged as `"42"`. A number is not logged when it is the legacy
  code a `DOMException` carries (23 for a timeout) or when the call timed out. Frontend, worker and this
  service share this rule, and the invalid-name fallback above.
- New call site: wrap it in `observe(system, operation, fn, options)`, with a fixed `system` from the
  contract and a fixed `operation` (not `users.*`: CDP redacts that from a message); pass `isExpectedStatus` for a status you treat as an answer (a
  thrown 304 or a 404). A cached read sets `call.cache` (`hit`, `miss`, `shared`) on the `fn(call)` it
  is given. A new system goes to the contract first. `createTtlCache({ observed })` reports hits and
  shared loads.
- Searches to save in CDP's OpenSearch (`event.action.keyword`): slow calls (`event.duration` at or over
  `LOG_SLOW_CALL_MS` in ns, `NOT event.action.keyword:"request.summary"`), failed calls
  (`event.outcome:failure`), request summaries (`event.action.keyword:"request.summary"`, sorted by
  `event.duration`). In Grafana: `callDuration` p95 by `operation`.
- Not observed yet: the catalogue source's direct GitHub reads, Key Vault and Log Analytics calls
  (ARM-backed ones are covered through the ARM client), and the SQS consumer (the backend sends
  nothing to SQS; commands go through SNS).

### MongoDB Locks

If you require a write lock for Mongo you can acquire it via `server.locker` or `request.locker`:

```javascript
async function doStuff(server) {
  const lock = await server.locker.lock('unique-resource-name')

  if (!lock) {
    // Lock unavailable
    return
  }

  try {
    // do stuff
  } finally {
    await lock.free()
  }
}
```

Keep it small and atomic.

You may use **using** for the lock resource management.
Note test coverage reports do not like that syntax.

```javascript
async function doStuff(server) {
  await using lock = await server.locker.lock('unique-resource-name')

  if (!lock) {
    // Lock unavailable
    return
  }

  // do stuff

  // lock automatically released
}
```

Helper methods are also available in `/src/helpers/mongo-lock.js`.

### Schema backfills

MongoDB has no enforced schema, so a schema change is really two steps: ship code that reads/writes
the new shape (tolerating old documents), then update any already-persisted documents to match. The
second step is a **backfill** - a one-off data migration registered in
[`src/common/backfills/registry.js`](src/common/backfills/registry.js) and applied by
[`runBackfills`](src/common/backfills/run-backfills.js), which runs automatically on every server
start (alongside `createIndexes`/`seedModels` in `src/plugins/mongodb.js`).

Each registry entry is applied **at most once per environment**: `runBackfills` claims an entry by
inserting its `id` into the `schemaMigrations` collection (a unique key, so if two instances start at
the same time only one wins the race and runs it), calls `run(db)`, then records `appliedAt` and the
returned result. On every later start the entry is already claimed, so it's skipped - safe to leave
shipped entries in the registry permanently as a changelog of what has run.

**Example**: say a new `credentials` field `issuedVia` is added, and existing documents predate it and
need it backfilled to `'legacy'`. Add an entry to `registry.js`:

```javascript
const backfillRegistry = [
  {
    id: '2026-10-01-credentials-issued-via-legacy',
    description: "Sets issuedVia: 'legacy' on credentials docs missing it",
    async run(db) {
      const { modifiedCount } = await db
        .collection('credentials')
        .updateMany(
          { issuedVia: { $exists: false } },
          { $set: { issuedVia: 'legacy' } }
        )

      return { modifiedCount }
    }
  }
]

export { backfillRegistry }
```

Notes on writing a new entry:

- `id` should be unique and sortable (a date prefix works well) - it's both the claim key and the
  permanent record of what ran.
- `run` only needs to be idempotent against documents it hasn't reached yet, not against re-runs of
  the whole backfill (the `schemaMigrations` claim already prevents that) - a narrowing filter like
  `{ field: { $exists: false } }` is enough.
- Never assume every document is already in the new shape; code that reads the field should still
  fall back (e.g. `doc.issuedVia ?? 'legacy'`) until you're confident the backfill has run everywhere,
  then remove the fallback in a later change.

A template entry marked `EXAMPLE - remove as required` is included in `registry.js` showing the same
shape against the `example-data` collection.

### Proxy

We are using forward-proxy which is set up by default. Services are automatically configured with the proxy environment variables when deployed.

Node.js 24 uses these variables to route outbound HTTP(S) requests through the proxy:

NODE_USE_ENV_PROXY=1
HTTPS_PROXY=...
NO_PROXY=...

No additional proxy configuration is required in the service.

One exception: `@hapi/jwt` reads the tenant's signing keys with `@hapi/wreck`, whose own HTTPS agent
ignores `NODE_USE_ENV_PROXY`. The backend therefore fetches the keys itself
(`src/common/helpers/auth/jwks.js`) with `new https.Agent({ proxyEnv: process.env })`, which honours
`HTTPS_PROXY` and `NO_PROXY` (Node 24.5 or later). Any new outbound call that does not use the global
`fetch` or the global agents must do the same.

### Gateways

Every model is reached through Azure API Management, whichever cloud hosts it. A catalogue model's
`hosting` (`platform`: `foundry`, `bedrock` or `direct`, plus `cloud` or `provider`) says where it
runs; it is not a gateway. The offering's `gateway` (today only `azure-apim`) selects the issuer and
vault that issue and store its credentials. `PROVISIONING_MODE` is only
`mock` (fake keys, in-memory vault, whatever the model's gateway) or `live`. In `live` mode
`ENABLED_GATEWAYS` (comma-separated, default `azure-apim`; renamed from `ENABLED_ADAPTERS`) lists the
gateways this environment can
use; startup fails if an enabled gateway's config is missing, and a model whose gateway isn't
enabled is refused with `501 gateway-not-enabled`. A credential records the `issuerKey` that
minted it, and its renew/rotate/revoke/reveal use that issuer and its matching vault.
`MOCK_TIERS` (comma-separated `research`/`team`, default empty, refused in prod) keeps the named
tiers on the mock issuer and vault even in `live` mode, e.g. `MOCK_TIERS=team` to demo the team
tier without a real team gateway while the research tier uses the real gateways. Research
credentials are time-bound APIM subscription keys. The team tier is OAuth only (a client secret or
a federated credential, local development included), and no
gateway issues team OAuth credentials yet, so in `live` mode it needs `MOCK_TIERS=team` and is
otherwise refused with `501 gateway-not-enabled`.

The catalogue sync reads only the `hosting`/`gateway` offering shape (`ai-platform-infra` `v0.2.0`
onwards) and stores it nested on each model. An offering without `hosting.platform` and `gateway`,
or a duplicate offering id, skips the sync; a model whose offering is unknown is skipped.

No `bedrock` offering ships yet: how API Management authenticates to Bedrock without long-lived AWS
keys is an open design question. A Bedrock or direct-API model would still be an offering behind
APIM, not a new gateway. A genuinely new gateway needs its issuer and vault adapters added to
`issuerFactories` and `vaultFactories` in `credential-issuer-registry.js` /
`credential-vault-registry.js`, and its required config keys added to
`REQUIRED_CONFIG_BY_GATEWAY` in `config.js`. Nothing in the services changes.

### GitOps operations

A change to a team's GitOps file is an **operation**: one per request per file, stored in the `operations`
collection and shown on the team deployment entry as `operation {id, state, attempt, runUrl, commitSha, failureReason}`.
The backend never writes to GitHub. CDP lets one service operate on a queue, so each direction is a topic its producer
owns and a queue its consumer owns, subscribed by CDP with raw delivery (the queue body is the message, no SNS envelope).
The backend publishes **commands** (`submit`, `apply`, `reconcile`) to the FIFO topic `aip_gitops_commands` it owns;
the GitOps worker (`ai-platform-worker`) consumes its own queue `aip_gitops_commands_worker` subscribed to it, and
the `v2` workflows do the GitHub work. **Events** (`requested`, `committed`, `deploying`, `deployed`,
`checks-failed`, `deploy-failed`, `paused`, `resumed`) reach the backend's own queue `aip_gitops_events.fifo`,
which the backend reads: the worker's reconciler publishes to its topic `aip_gitops_events_worker` (subscribed to that
queue), and the workflows send straight to it through a federated identity (`sqs:SendMessage` only). Each queue has a
dead-letter queue (`-deadletter.fifo`, after 3 receives); the backend owns, and so can redrive, only the events queue's. The design is
[`async-operations-plan.md`](../ai-platform-discovery-docs/docs/async-operations-plan.md); the workflow interface is the
[GitOps contract](../ai-platform-infra/docs/gitops-contract.md).

| Part                                                                                                               | Role                                                                                                                                                                                                                            |
| :----------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`operation-state-machine.js`](src/operations/operation-state-machine.js)                                          | The one state table: `queued`, `requested`, `committed`, `deploying`, `deployed`, `verified`, `active` or `removed`, `checks-failed`, `deploy-failed`, `timed-out`. An event is applied only at a higher rank                   |
| [`operations-service.js`](src/operations/operations-service.js)                                                    | Takes the file's slot (one active and one waiting operation per file; later requests merge into the waiting one), builds the whole canonical document and writes the operation and its outbox entry in one document             |
| [`outbox-relay.js`](src/operations/outbox-relay.js)                                                                | Publishes outbox entries the request path did not (claimed by compare-and-set, lease 30 s), so an SNS outage never loses a command. `commandId` (UUIDv7) is the FIFO deduplication ID and is kept when an entry is republished  |
| [`events-consumer.js`](src/operations/events-consumer.js), [`events-handler.js`](src/operations/events-handler.js) | Long-poll the events queue, validate each event against the vendored schema, apply it. The handler is idempotent (`eventId` is the deduplication ID) and throws only for transient failures, which retry and then reach the DLQ |
| [`corroborator.js`](src/operations/corroborator.js)                                                                | Before acting on `checks-failed`, `deploy-failed`, `paused`, `resumed` or an unknown operation, reads the run with the read token and drops an event that does not match                                                        |
| [`deadline-sweeper.js`](src/operations/deadline-sweeper.js)                                                        | Every `GITOPS_SWEEP_INTERVAL_MS`, under a MongoDB lock, acts on overdue operations and due verification retries                                                                                                                 |

Deadlines run from entering a state: `requested` 10 minutes, `committed` 30, `deploying` 45, `deployed` 15. Past one, the sweeper
publishes `reconcile` (the worker reports what GitHub holds) and extends the deadline by 10 minutes; a second time with no
progress the operation is `timed-out`, keeping the file's slot until an event moves it on or a Platform Admin retries.
After `deployed` the backend verifies the team's resources through ARM (`PROVISIONING_MODE=live`) once in the handler,
then at 30, 60, 120 and 240 seconds, up to `GITOPS_VERIFY_MAX_ATTEMPTS`, before `deploy-failed` with
`operation-verify-failed`; verified, a team's credential is issued and the operation is `active`. A `verified` operation and
one that has ended but not yet freed its file carry a deadline and a pending `followUp`, so the sweeper or a redelivered
event completes the ending (freeing the slot, promoting the waiting request, the projection) if a restart or a lost write
interrupted it. An attributable apply
failure gets one fresh apply (attempt 2), then a revert (a child `team-file.revert` operation published after
`GITOPS_REVERT_GRACE_MS` unless the apply recovered) or an engineer alert (D14); a refusal as `stale-revision` or
`commit-conflict` is rebuilt from `main` and resubmitted up to `GITOPS_RESUBMIT_MAX` times.

An admin pauses an environment with `AIP_PAUSED` and `pause.yml`; the workflows' own read of the variable is authoritative
and the backend's `environmentControls` record only spares a dispatch that would be refused. A paused environment holds
automatic writes, retries and reverts (they keep their slot and show as Waiting), resubmitted on `resumed` or at
`GITOPS_DEADLINE_HELD_MS`.

**Local and mock mode.** `TENANT_ORCHESTRATOR=mock` (the default; prod refuses it) uses an in-memory publisher and a mock
worker that sends the events one stage at a time, `TEAM_DEPLOYMENT_MOCK_STAGE_DURATION_MS` apart, and a mock team file
reader (it serves a `research.json` with only `gpt-4o` deployed, as in infradev, and for any other file the document of the
newest operation on that path that reached `committed`, so a team's second change builds on its first as it does against
`main`; a change refused by the checks is never served). It forces a failure for a requester whose
Entra object ID starts `entra:00000000-0000-0000-0001-` (`checks-failed`, nothing committed) or
`entra:00000000-0000-0000-0002-` (`deploy-failed`, not attributable, so final; an admin retry's second attempt succeeds),
and, for journey tests that sign in as real users, a request whose `purpose` contains `[mock:checks-failed]` or
`[mock:deploy-failed]`; the markers have no effect with `sqs`. For the Platform deployments tab (B24 P7a) the mock also
serves a fresh local database a pin and a last apply for `infradev` (v0.14.0, schema 1, applied 2 Nov 2026) and `qa`
(v0.13.0), until a pin the mock committed supersedes them; offers a fixture list of ten releases (v0.16.0 to v0.8.0), so
Show more has releases to add; and takes a `[mock:checks-failed]` or `[mock:deploy-failed]` in a deployment's `reason` to
force that outcome (`checks-failed` commits nothing, `deploy-failed` leaves the environment running what it ran). The
fixture environment registry has `infradev` and `qa`, `qa` promoting from `infradev`; an environment is listed only when it
is in `TEAM_ENVIRONMENTS`, so locally `infradev` is the only card unless you set `TEAM_ENVIRONMENTS=infradev,qa`, which
adds `qa` with out-of-order releases (v0.15.0 and v0.16.0, Infradev running v0.14.0) and rollbacks (v0.12.0 and earlier).
`TENANT_ORCHESTRATOR=sqs` needs the commands topic ARN, the events queue URL and the
GitHub App, and `AWS_SQS_ENDPOINT` and `AWS_SNS_ENDPOINT` for the Floci topics and queues that `compose/floci/start.d/20-gitops-queues.sh` creates (see
[Docker Compose](#docker-compose); to watch a deploy go through them, see
[Test a deploy over SQS locally](#test-a-deploy-over-sqs-locally)).

**Message contracts.** `src/contracts/aip-gitops/` holds the command and event JSON Schemas vendored from
`ai-platform-infra` at the ref in its `VERSION` file, validated with Ajv. They are additive-only and never edited by hand:
`npm run contracts:sync -- {ref}` downloads them and `npm run contracts:check` (in CI) fails on any difference.

**GitHub identity.** One App, `ai-platform-orchestrator`. The backend only reads: `createGithubAppClient` requires explicit
`repositoryNames` and `permissions`, refuses any permission outside `contents`, `actions` and `metadata` at `read`, and
refuses any request that is not a GET or HEAD, so the backend's token can read the catalogue (`ai-platform-infra`), team
files and `research.json` (`ai-platform-tenants`), pins (`ai-platform-deployments`) and run reports, and cannot write.
Dispatch is the worker's. The change needs no schema backfill: nothing was live, so the old states and fields are deleted,
not mapped.

A team's file takes one operation at a time, so a request made while another for the same team and
environment is in progress is stored as `queued` and submitted, its document built then, once that one ends.
`POST /v1/teams/{teamId}/deployments` takes `{modelSlugs: [...], environment}` (1 to 20 models) and
returns `{deployments}` in the order asked: one entry per model, all following the request's one operation. The request is all or nothing up
front (a model a team cannot have in that environment is refused as `400 model-not-eligible`, and one the team already
has as `409 deployment-exists` with `existing`; a model the team removed may be asked for again) and
idempotent by `Idempotency-Key`: a replay returns its entries and finishes any a crashed attempt did
not reach. One rule covers every tier: **no Global SKU (`name` starting `Global`), UK or EU regions
only** (`ALLOWED_REGIONS`: UK South/West, Sweden Central, North/West Europe). A team can have a model
when it is eligible, has a `team` SKU under that rule (regions from the SKU, else the model's) and lists
the environment ([`teamSkuOf` and `isTeamEligible`](src/services/catalogue-service.js));
research (on-your-own) credentials need the same of a `research` SKU (`researchSkuOf`, `isResearchEligible`)
**and** the model deployed in the research environment: an `active` deployment in that environment's
platform-owned `environments/{RESEARCH_ENVIRONMENT}/research.json` on `ai-platform-tenants`, matched by `slug`
([`research-deployments.js`](src/services/research-deployments.js); read through the team file reader,
cached for `RESEARCH_DEPLOYMENTS_CACHE_MS`). Otherwise issuing is `403 model-not-eligible` (not offered to
research) or `403 model-not-deployed` (offered, but not deployed there); a failed read of the file is
`502 research-deployments-unavailable`, never an empty or stale answer. `GET /v1/models?tier=team` (optionally
`&environment=`) and `?tier=research` list only those; the plain list is unchanged except that each model also
carries a flat boolean `researchAvailable` (research-eligible **and** deployed), so a page need not work it out,
and it too answers `502 research-deployments-unavailable` when the file cannot be read.
Each deployment's `progressSteps` are `{label, state, at}`: the third label names the model ("Setting up
GPT-4o"), and `at` is when a done step finished or the current one started (ISO time, from
the entry's `statusTimes`), null for one not reached.
Platform Admins
(users whose `roles` include `platform-admin`; nothing assigns it yet) can
`POST /v1/admin/team-deployments/{id}/retry` or `/reconcile` (403 for anyone else): `retry` publishes `submit` before
`committed` and `apply` after it (a fresh attempt from `deploy-failed`; a `timed-out` operation resumes from the state it
left), and `reconcile` asks the worker to report what GitHub holds.

The Platform Admin Teams tab (B31) adds `isPlatformAdmin` to `PUT` and `GET /v1/users/me`, which any signed-in person
can call: it is read from the person's record on every request. The routes below are `platform-admin` only (403
`platform-admin-required`, audited): `GET /v1/admin/teams?search&status&page` (10 a page by name; 400 `invalid-query`)
and `GET /v1/admin/teams/{id}` (id or slug; each environment's team file status and `removeAfter`; 404
`team-not-found`); and the member routes `POST /v1/admin/teams/{id}/people/search` (`{ search }`), `POST .../members`
(`Idempotency-Key`, `{ oid, role }`; 403 `self-add-refused` for adding yourself) and `DELETE .../members/{memberId}`,
which work in any team status and share the team Admin routes' member core, audited with role `platform-admin`.

The Audit log tab (B31) adds `GET /v1/admin/audit?team&environment&person&action&actorType&from&to&page`
(`platform-admin` only: 403 `platform-admin-required`, audited; reading the log is not audited). It returns 10 events a
page, newest first, with the actor's type (`platform-admin`, `team-admin`, `team-member`, `person` for the owner role or
no role, `system`), display names looked up for display only, the team, the environment, the filter `options` and the
`audit.retentionDays` shown to the person. `person` matches part of an actor's display name (2 to 100 characters,
ignoring case, at most 100 people); `environment` matches an event that names that environment in `environment` or, for
Disable team and Enable team, in the `environments` it changed; `from` and `to` are inclusive ISO times; any bad or unknown query is 400
`invalid-query`. No object ID, tenant, token or request detail is returned, but a `reason` is returned exactly as
stored and is not masked: an email address or name typed into a free-text reason is shown to Platform Admins, so
reason pages should warn "Do not include names or contact details". The `person` and `search` query values are
redacted from the request log (`logger-options.js`). Indexes `auditEvents {at: -1, _id: -1}` and
`{teamId: 1, at: -1, _id: -1}` serve the list order. Team events written
here name their team (`teamId`) and, for deployments, the environment; the credential lifecycle events (B18) and
`teamLimits.change` do not yet (DF1: to be completed when the colleague's credential work is done, limits events after
the limits PR #77), so the Team and Environment filters leave those out until then. `teamDeployment.credential` already
names its team.

The Deployments tab (B31) adds these `platform-admin` only routes (403 `platform-admin-required`, audited; 401
`invalid-token` for an app-only token). `GET /v1/admin/team-deployments?environment&search&model&status&credential&page`
lists one environment (the first configured one by default), a row per team that still has a model there, 10 a page by
team name: `{teamId, teamName, environment, models: [{slug, name}], status, credential, lastChangedAt}`, with `status`
the worst model state (`needs-attention`, `waiting`, `setting-up`, `removing`, `ready`) and `credential` one of
`active`, `disabled`, `revoked`, `none`; `options` lists the configured environments and the models shown. `search` (2
to 100 characters) is compared as text against the normalised team name, never as a pattern, and any bad or unknown
query is 400 `invalid-query`. `GET /v1/admin/team-deployments/{teamId}/{environment}` returns the team, the status, the
credential (`{status, blockedAt?, held?}`; while `status` is `disabled`, `held` is `active`, `revoked` or `none`, what is under the
block, so Revoke is offered only for `active` and Revoked can be shown beside Disabled; never a secret, key hint or external ID), `environmentDisabled`
(see Disable team below), `clientSecrets` (`{allowed, used, limit, items}`: the team's secrets in that environment that are
active or expired, each `{id, keyHint, expiresAt, status, name}` with the last four characters of the key and never a value;
a revoked secret is not listed) and `federations` (the applications not removed, each `{id, name, host, service or
principalId, status, operationId, failureReason, changingTo?, retryable}`), each model with `retryable` (the built
retry rule, `isRetryable` in `operations-retry.js`), `limitsOperation` (`{id, state, failureReason, updatedAt, retryable}`, the team's
latest limits-only change while it has failed, timed out, been refused by its checks or is held; absent otherwise) and the credential in each of the team's environments; 404
`deployment-not-found` for an unknown team or an environment the team or the instance does not have. The built
`/{id}/retry` and `/{id}/reconcile` keep their paths.

`POST /v1/admin/operations/{operationId}/retry` and `/reconcile` (`platform-admin` only; 403 `platform-admin-required`, 401
`invalid-token`) recover a change that holds no model, such as a federation or limits change, by the operation's id over the
built operations service. `retry` is the built retry, accepted where `isRetryable` says yes and otherwise 409
`operation-not-retryable`; `reconcile` asks the worker what GitHub holds, in any state. 202 `{operation: {id, state}}`; 404
`operation-not-found` (also for an operation that is not a change to a team file); 502 `upstream-unavailable` when the
command cannot be dispatched. Audited as `admin.operation.retry` and `admin.operation.reconcile` with the team, the
environment and, as `reason`, the state change (`deploy-failed -> deploying`); a failed dispatch is a `failure` event.

`POST /v1/admin/team-deployments/{teamId}/{environment}/credentials/disable` and `/enable` act on the team's
non-federated credentials in **one** environment (the `credentials` records with `tier: 'team'` and `credentialType:
'oauth'`; federations, the gateway and Entra are not touched). A person who ticks several environments makes one call
for each, so each is idempotent and a failure names its environment. `disable` takes `Idempotency-Key` (a
version 4 UUID) and `{ reason }` (1 to 500 characters once trimmed; 400 `reason-required` or `reason-too-long`; any other
invalid input is 400 `invalid-request`); the same key with another reason is 409 `idempotency-key-reused`, the same key
and reason is a repeat (`200`, no second event). The reason is stored only in the audit event: it is not logged and
never shown to the team. `enable` takes no body. There is no whole-environment revoke: a Platform Admin revokes one
client secret at a time (below).

- **Disable** sets `teamDeployments.adminBlocked: true` with `adminBlockedAt` and `adminBlockedBy` on that team and
  environment's document (a flag that is absent reads "not blocked", so there is no backfill) and changes no credential
  record. While it is set no team credential is created there (`grantTeamCredential`, which model activation, retry and
  the recovery sweep all go through, takes the `credentials-block:{teamId}:{environment}` lock and reads the flag inside
  it), and the team's `POST /v1/credentials/{id}/rotate` and `/reveal` for a credential of that environment are
  `409 credentials-disabled`, audited as their own action with `outcome: 'failure'` and no reason. The team's own revoke
  still works, research credentials are never blocked, and nothing a team does clears the flag. Answers
  `{environment, credential: {status: 'disabled', blockedAt, held}}`.
- **Enable** clears the flag; a revoked credential stays revoked. Answers `{environment, credential}` with the
  credential's own status. An environment that is not disabled is a no-op.
- **Revoke one secret** (`POST /v1/admin/team-deployments/{teamId}/{environment}/credentials/{credentialId}/revoke`,
  same `Idempotency-Key` and `{ reason }`) takes the one team client secret named through the built revoke path
  (`revokeCredentialRecord` in `credential-lifecycle.js`, shared with the team's revoke: gateway subscription deleted,
  secret removed from the vault, `revoked` with `revokedReason: 'admin-revoked'`), leaving the team's other secrets and
  the environment's block as they are, and answers `{environment, credentialId, revoked}`. One `admin.credential.revoke`
  event is about the secret. A secret already revoked, or a repeat of the key and reason, is a no-op (`revoked: false`,
  no event), except a retry that records the event the failed first attempt left (`revoked: true`); 404 `credential-not-found` for an id that is not the team's secret in that environment. An issuer failure
  leaves the secret active, audits a `failure` (code `upstream-unavailable`) and answers 502 `upstream-unavailable`.
- **Remove a federated application** (`POST /v1/admin/team-deployments/{teamId}/{environment}/federations/{federationId}/remove`,
  same `Idempotency-Key` and `{ reason }`) runs the built removal (`removeUnderLock` in `team-federation-remove.js`, the
  environment's team file submitted without the entry) with the Platform Admin as actor and past the team lock, so it works on a
  disabled team and for a Platform Admin who is not a member. Answers `{federation, operationId}`: 202 while it is being removed,
  200 for an application already removed or a repeat of the key and reason; 404 `deployment-not-found`,
  `federation-not-found`; 409 `federation-in-progress` while it is being set up, `idempotency-key-reused` for the key with another
  reason. One `admin.federation.remove` event (team, environment, reason) is about the application; a refusal after the lookup is
  audited as a `failure`.

**Disable team and Enable team** (B31, design F) make a team view-only in the portal; nothing at the gateway, in Entra
or in GitOps changes, so the team's credentials and models keep working. `POST /v1/admin/teams/{id}/disable` takes
`Idempotency-Key` and `{ reason, environments? }` (reason as above; `environments` optional, may be empty, each a
configured environment else 404 `environment-not-found`), and `POST /v1/admin/teams/{id}/enable` takes `{ environments? }`
(absent: every disabled environment) and no reason. Both answer `200 {team: {id, status, disabledEnvironments}}` and are
`platform-admin` only (403 `platform-admin-required`, 404 `team-not-found`, 400 `invalid-request`). They set the team's
own `status` (`disabled`, never `adminBlocked`) and `disabledEnvironments` (absent reads as none; never queried, so no
backfill) in one update under the `team-status:{teamId}` lock, with one audit event, `admin.team.disable` (with the
reason and the environments added) or `admin.team.enable` (the environments unlocked, no reason). Disabling a team that
is already disabled with nothing to add, a repeat of the key and reason, and enabling a team that is not disabled with
nothing to unlock change and record nothing; the same key with another reason or other environments is 409
`idempotency-key-reused`, and Disable on a team waiting to be removed (`pending-removal`) is 409 `team-pending-removal`,
so Enable can never make such a team `active`. Enable
lifts the team lock at once and leaves any environment not named disabled; it never touches `adminBlocked`, and
enabling credentials never touches the team.

While the team is disabled, the team-wide changes (`PATCH /v1/teams/{id}`, adding, changing and removing members, and
setting up an environment the team has no record in) are `409 team-disabled`; while an environment is in
`disabledEnvironments`, the changes in that environment (requesting or removing models, limits, client secrets, rotating
and revealing a team credential, and changing or removing an application) are too, whatever the team's status. An
environment not disabled stays usable. `requireTeamChangeAllowed` (`team-lock.js`) is the one guard, called right after
the role check. It is best effort, not a lock: it reads the team once and the change's own write follows, so a disable
that lands between the two is not seen by that change (Disable team applies to the next change, design F). The refusal is audited as `access.denied` with the team and the environment, and says "This team is
disabled. You can view it but not change it." with no reason. A federation request in a disabled environment is `409
federation-refused` with `team-disabled` for it, and the dry run reports `team-disabled`. Not locked: every read, revoking
a team credential or client secret, research credentials, system steps and every `/v1/admin/**` route. Members read it
as `team.status` and `team.disabledEnvironments` on `GET /v1/teams/{id}`, `disabled` on each environment of `GET
/v1/teams/{teamId}/environments[/{environment}]`, and `GET /v1/teams/{teamId}/status-changes?environment&limit`
(limit 1 to 50, ten by default; 400 `invalid-query`; 404 for a non-member, audited), which returns `{items: [{change:
'disabled'|'enabled', environments, at}]}` newest first from the successful events only, never the reason or the admin.
`GET /v1/admin/teams/{id}` adds `team.disabledEnvironments` and each environment's `disabled`, and `GET
/v1/admin/team-deployments/{teamId}/{environment}` adds `environmentDisabled` (true only while this environment is in the team's disabled environments, whatever the team's status).

Disable and Enable write `admin.credentials.disable` and `admin.credentials.enable` (resource `teamDeployment`,
`resourceId` and `teamId` the team, `environment`, role `platform-admin`, and the reason for disable); Revoke one secret
writes `admin.credential.revoke` (resource `credential`, `resourceId` the secret, with the reason). Each is written only
when it changed something, then calls `credentialsAccessChanged(db, {teamId, environment, change, actor})` once, where
`actor` is the claims the event keeps (`userId`, `oid`, `tid`, `azp`, `uti`), never the email, name or token. That
hook (`services/credential-access-effects.js`) does the registration-wide effects, all under the block lock and each
idempotent, so a retry repeats them. Disable sets `adminBlocked`, then writes the client's entry in the team's access
window `suspended`, then switches the registration's service principal off and keeps the time Entra confirmed on the
`teamDeployments` record as `servicePrincipalDisabledAt`. Enable switches the principal on (only where the ordinary
window allows the client), then restores the ordinary window, and clears `adminBlocked` last. If a step fails, the
block is kept (a Disable stays disabled, an Enable stays disabled), a `failure` event with code `upstream-unavailable`
is audited and the request is `502 upstream-unavailable`; repeating it retries. The window store and the service
principal switch are mock adapters until the gateway and Entra consent are in place (`ACCESS_WINDOW_STORE`,
`SERVICE_PRINCIPAL_SWITCH`; the mock is refused in `prod`). `GET /v1/admin/team-deployments/{teamId}/{environment}`
gives `servicePrincipalDisabledAt` for the environment and on each entry of `environments[]` (an ISO time, or `null`
for one never disabled), so the Enable page can say when the old tokens have expired. While credentials are disabled
a federation request is `409 federation-refused` with `credentials-disabled` for the environment (the dry run reports
it) and a change is `409 credentials-disabled`, both checked under the same block lock as a grant, so a Disable
landing meanwhile cannot let one through; removing an application stays allowed. Indexes `teamDeployments {environment: 1, teamId: 1}`
and `credentials {teamId: 1, environment: 1, tier: 1}` serve the reads.

**A change and its audit event stay consistent.** The change and its event are two writes with no transaction between
them (MongoDB runs standalone in the tests), so `services/admin-pending-audit.js` stages the event first in
`pendingAudits` (the reason never sits on a document a team can read) and the change marks its own document
(`teamDeployments`, `teams` or the `credentials` record) with `pendingAuditId` in the same single-document update. Once
the event is recorded the marker and the staged event go. If recording fails the request fails and the marker stays;
the next Disable, Enable or Revoke in that environment (or Disable and Enable team for that team) records the event,
and calls the hook, before it does anything else, so a retry never sees a no-op that will never be audited. The event
keeps the time of the change and an id (the Idempotency-Key's, or one made when staged) so recording it twice writes it once.

**Rotate and reveal hold the block lock.** A team credential's `POST /v1/credentials/{id}/rotate` and `/reveal` take the
`credentials-block:{teamId}:{environment}` lock (before the `credential:{id}` row lock for rotate, the order a Platform
Admin's revoke takes them in), read the credential again once they hold it, and keep it from the check of the block to
the secret returned, so a Disable cannot land between them and no secret is made or read after it. Research credentials
take no block lock.

**Granting Platform Admin locally.** Nothing in the API assigns the role. Sign in once as the mock user (object ID
`11111111-1111-4111-8111-111111111111`) so `PUT /v1/users/me` creates the record, then add the role in MongoDB:

```js
db.users.updateOne(
  { oid: '11111111-1111-4111-8111-111111111111' },
  { $addToSet: { roles: 'platform-admin' } }
)
```

The role is read on every request, so it takes effect on the next call, with no new sign-in.

`teams.status` (`active`, `disabled`, `pending-removal`; absent reads active) is set by the
`2026-11-12-teams-status-default` backfill and by `createTeam`. `auditEvents` may carry `teamId` and `environment`.

The document itself is built by
[`team-desired-state.js`](src/services/team-desired-state.js) (WS6), always from the file `main`
holds now rather than from the portal's own record, since the file is written whole and an engineer
or a revert may have changed it: the model is added to `deployments[]` and
`gateway.allowedDeployments`, `revision` is the file's plus one, and the team's federations,
external clients and agreed limits are carried over untouched. A new file starts at revision 1 with
the catalogue's team SKU, that environment's default capacity and the default limits below. The
team needs a three-character `serviceCode` first, or the request is refused with
`409 service-code-required`. Its tests validate what it builds against the infra team schema, copied
under `src/common/fixtures/gitops/ai-platform-infra/`.

A team admin removes a model with `DELETE /v1/teams/{teamId}/deployments/{id}` (design C `#actions`):
the file is submitted whole without the model and its grant, as a `remove` operation tracked on the
entry like a revert, and the next apply destroys the deployment. The entry is `removing` (202) until
that apply has run, then `removed` with the grant withdrawn, or `active` again with a failure reason
if the removal failed. Only an `active` model can be removed: one still being set up, failed or timed out
is refused with `409 deployment-not-removable`, and one whose team file another operation holds with
`409 team-file-busy`.

**A team's environments, changes and limits.** Three reads and one change, for the environments section of the portal.
Every one is for a team member (a non-member is `404`, audited, and nothing is read for them), takes the team's id or
slug, and carries the team in every query.
`GET /v1/teams/{teamId}/environments` lists each environment in `TEAM_ENVIRONMENTS` order and `.../environments/{environment}`
shows one (`404 environment-not-available` for one this instance does not offer): whether the team has a file there
(`setUp`), whether the environment is paused, `credentialsDisabled` (a boolean, true while a Platform Admin has disabled the team's credentials there, with no reason), its models (`models.count` counts the ready ones, `items` every one not removed), the
limits its file holds (the same read as `GET /v1/teams/{id}`, so `502 upstream-unavailable` when GitHub cannot be read), `applications`
(`used` is 0 until federation, B18), the latest change and whether one is in progress. The one environment also returns `models` as
`GET /deployments` gives them, `limitBounds` and `pendingLimits`.
`GET /v1/teams/{teamId}/operations` (`?environment=&status=open|recent&limit=1..50`, ten by default, newest first) and
`.../operations/{operationId}` show the team's changes to its files as `{id, environment, kind, changes, state, open, steps,
requestedBy, createdAt, updatedAt, failureReason, runUrl, supportReference}`: `steps` are Request received, Checks passed, Deploying,
Deployed and Ready to use with `done`, `current`, `failed` or `todo` and the time each was reached, from the operation's history
([`operation-view.js`](src/operations/operation-view.js)); an item with no `kind` reads as a model change, so nothing is backfilled.
`PUT /v1/teams/{teamId}/environments/{environment}/limits` (team admin; `Idempotency-Key`; `{tokensPerMinute, requestsPerMinute}`)
is one `limits` operation: the builder sets `gateway.limits` and nothing else in the file. The limits must sit within the bounds of
[`team-limit-bounds.js`](src/services/team-limit-bounds.js), taken from the catalogue's `capacityPolicy` for the models the team holds
there (1,000 tokens and 6 requests a minute to a capacity unit): tokens from 1 to 1,000 for each capacity unit the models allow together, requests from 1 to
the larger of the models' default requests added up and 6 per unit. Beyond them is `400 limits-out-of-bounds` with `limitBounds`,
an environment with no file `409 environment-not-set-up`, limits equal to what the team has or is about to have
`409 limits-unchanged`; it answers `202` with the operation and its `Location` (`200` for a replayed key, `409 idempotency-key-reused`
for a key made for another request). While another change holds the file the request waits and merges into the next operation.
A limits change creates no resources, so it is not read back through ARM.

**Federated applications.** A team federates a CDP service or an Azure managed identity to its registration in each
environment, so the application calls its models with no stored secret. Each environment is one operation on that
environment's team file (the builder writes `oauth.federations[]` and `secretsAllowed`, from `CLIENT_SECRET_ENVIRONMENTS`,
and nothing else), recorded from the moment it is asked for in the team's `teamDeployments` document as `federations[]`
`{id, name, host, service | principalId, trustKey, status, statusTimes, operation, requestedBy, createdAt}`, projected from the
operation like a model entry: `setting-up`, `ready`, `failed`, `removing`, then `removed` (kept as a record, holding no place).
`POST /v1/teams/{teamId}/federations` (any member; `Idempotency-Key`; `{host: 'cdp', service, environments}` or
`{host: 'azure', principalId, name, environments}`, 1 to 5 environments) makes one operation per environment under the key
`{Idempotency-Key}:{environment}`, in `TEAM_ENVIRONMENTS` order, and answers `202 {federations: [{environment, id, status,
operationId}]}` (`200` when every environment replayed; a retry makes only the environments the key has not). It is all or
nothing up front: if any environment would refuse it, `409 federation-refused` with `environments: [{environment, code}]` for
the refused ones, and nothing is queued. The codes are `environment-not-available`, `environment-not-set-up`,
`federation-exists` (this team already has the workload or the name there), `federation-trusted-elsewhere` (another team's
registration trusts the workload; the team is never named) and `federation-limit-reached` (20 applications held, counting
those asked for and those the team file holds, not failed or removed ones). `POST .../federations/check` is the same checks
as a dry run: `{environments: [{environment, code | null}]}`, no side effects. `PATCH
/v1/teams/{teamId}/environments/{environment}/federations/{id}` (team admin; `{service}` or `{principalId, name}`) changes an
application, comparing it with every other one but itself (a full registration does not refuse a change), `409
federation-unchanged`, `federation-in-progress` and `federation-replaced` (a failed application another of the same name has replaced; only a removal clears it) besides the codes above, `400 federation-host-mismatch`; `DELETE` on the
same path (team admin) removes it, `202` while removing, `200` once removed. Every request, change, removal and refusal is
audited (`teamFederation.*`, refusals against the team with the environment and the code). Under the mock orchestrator a CDP
service or Azure application name containing `mock-checks-failed` or `mock-deploy-failed` forces that outcome of making or
changing it (`mockOutcomeOfName`; nothing outside the mock reads it). The environment page also returns `applications`
(`used`, `limit`, `items`) and `connection`: the gateway URL, token endpoint, client ID, tenant, scope and CDP audience, from
the `TeamConnectionDetails` port, whose only adapter is a fixture flagged `placeholder: true` while the team's credentials are
mocked (`null` otherwise).

**Client secrets.** Where `CLIENT_SECRET_ENVIRONMENTS` allows (default `infradev,sandbox,dev`) a team holds up to three
unexpired client secrets per environment. The team's first model there creates the first (no expiry; it counts in the three).
`POST /v1/teams/{teamId}/environments/{environment}/client-secrets` (team admin; `Idempotency-Key`; optional body `{name}`) adds one that
expires after `CLIENT_SECRET_TTL_DAYS` (90) and answers `201 {credential: {id, keyHint, expiresAt, environment, name}, secret}` with
`Cache-Control: no-store`; the value is shown once and held only in the vault. The optional `name` tells secrets apart: trimmed,
1 to 30 characters of letters, numbers, spaces, hyphens, underscores and full stops (else `400`), not unique, `null` when none, kept
by rotation and returned by `GET /v1/credentials/{id}` and the environment's `clientSecrets.items[].name`. It is stored on the
credential as `name` (a missing one reads as `null`, so no backfill) and passed to the issuer as `displayName`; for an Entra app
registration that is the Graph `passwordCredential.displayName` (the description the Azure portal shows), and the `externalId` the
issuer answers is its `keyId`, kept as `externalGatewaySubscriptionId`. The mock issuer ignores it. The name is never logged or
audited. A replay of the key answers `200 {credential}`
without the value; a key made for another environment is `409 idempotency-key-reused`. Refusals: `409 credential-limit-reached`
(three unexpired; revoked and expired ones free a place), `409 client-secrets-not-allowed` (the environment is outside
`CLIENT_SECRET_ENVIRONMENTS`: applications federate there), `409 credentials-disabled` (a Platform Admin has disabled the team's
credentials in the environment), `409 environment-not-set-up` (no team file yet), `404
environment-not-available`, `403 admin-required` for a Member and `404` for a non-member; every refusal and addition is
audited (`credential.issue`, role admin). Rotate, revoke and reveal are the existing `/v1/credentials/{id}` routes, team admin
only for team credentials; rotate now answers `no-store` as reveal does. The environment summary returns `clientSecrets`
`{allowed, used, limit}` and the detail adds `items` (active and expired secrets). The team's own secret is made, and retried,
only in allowed environments. Under mock issuance each team secret has its own `externalId`; the live Entra issuer for a team
is not enabled yet (`501 gateway-not-enabled`).

A failed entry's page quotes a support reference, `AIP-` and the last five characters of its operation id (the
frontend builds it the same way, from `operationId`). When an operation moves into `checks-failed`, `deploy-failed` or `timed-out` the backend logs one error
line, `Deployment failed, support reference AIP-XXXXX`, with the same `supportReference` field and the
operation id, type, team, environment, entries (id and model), previous and left state, attempt, error code and
message, run links, commit, requester and the trace ids (`traceparent`, `cdpRequestId`). Search the logs
for the reference to find what went wrong.

A team's credential (one per team per environment) is created when the team's first model in that
environment turns `active`, under the lock `team-credential:{teamId}:{environment}`: its secret goes
straight to the vault and is never returned, and `POST /v1/credentials` no longer issues team
credentials (only `tier: research`; `team` is refused with `400`). A later model in the same
environment reuses it, and a different environment gets its own. If creating it fails (for example
no gateway issues team credentials in `live` mode without `MOCK_TIERS=team`, or the vault write
fails) the activation stands and the failure is logged and audited against the deployment
(`teamDeployment.credential`). The maintenance sweep retries (at most once per 30 seconds, serialised with revocation under the credential's own lock)
while the team has no active credential and its latest attempt is unfinished, missing, or was revoked
before the newest activation (a revocation after it is left alone); an unfinished attempt's document
is reused, never duplicated. Any team member
can see the credential (`GET /v1/credentials`, `keyHint` only); only a team admin can reveal its
secret with a reason (`POST /v1/credentials/{id}/reveal`), rotate or revoke it. It covers
whatever the team's gateway grants there: its `allowedDeployments` is read from the team's deployments
on every response, never stored, so a removed model leaves the credential at once. A revoked
credential keeps what it covered when it was revoked; a later model activation creates a new one.

| Variable                               | Default                          | Purpose                                                                                                                                                                                                                                                                           |
| :------------------------------------- | :------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TENANT_ORCHESTRATOR`                  | `mock`                           | `mock` or `sqs`. Prod refuses `mock`; `sqs` needs the commands topic ARN, the events queue URL and the GitHub App (`GITHUB_CLIENT_ID` or `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY`)                                                                 |
| `TEAM_ENVIRONMENTS`                    | `infradev`                       | Comma-separated environments this instance may deploy a team's models to (D1): `infradev` on the CDP dev instance, `sandbox` on test; anything else is `403 environment-not-available`                                                                                            |
| `ACCESS_WINDOW_STORE`                  | `mock`                           | `mock` or `apim`. Where a team's access window is written: `apim` writes the team's `aip-{slug}-access` named value (and only that) and needs the named value write role. Prod refuses `mock`                                                                                     |
| `SERVICE_PRINCIPAL_SWITCH`             | `mock`                           | `mock` only until Entra admin consent lets the Graph adapter arrive: how a team registration's service principal is turned off and on for Disable and Enable credentials. Prod refuses `mock`                                                                                     |
| `ACCESS_WINDOW_WAIT_MS`                | `3000`                           | How long an access window write waits for API Management to finish a long-running update. Keep it under the portal's backend-call timeout (30 s): a slower write is `502 upstream-unavailable` with the block kept, and a retry finishes it           |
| `GITOPS_TENANTS_REPO`                  | `DEFRA/ai-platform-tenants`      | Team files, `environments/{env}/{slug}.json`                                                                                                                                                                                                                                      |
| `GITOPS_DEPLOYMENTS_REPO`              | `DEFRA/ai-platform-deployments`  | Platform pins, `environments/{env}/platform.json`                                                                                                                                                                                                                                 |
| `PLATFORM_RELEASES_REPO`               | `DEFRA/ai-platform-infra`        | Repository whose published GitHub Releases a Platform Admin may deploy to an environment (B24 P7); read with the read-only App client, `sqs` only                                                                                                                                 |
| `PLATFORM_ENVIRONMENTS_REPO`           | `DEFRA/ai-platform-environments` | Repository whose `registry.json` gives each environment its `promotesFrom` and whose published releases are the settings a Platform Admin deploys (B24 P7); read-only App client, `sqs` only                                                                                      |
| `PLATFORM_RELEASES_CACHE_MS`           | `30000`                          | How long each published release list is kept, so the deployment pages and a deployment do not list GitHub releases and tags again each time (`0` turns the cache off). A release's pin schema and a commit found on `main` are kept until restart                                 |
| `PLATFORM_ENVIRONMENT_CACHE_MS`        | `5000`                           | How long the environment registry and each environment's pin on `main` are kept for the deployment pages; a deployment always reads the pin again (`0` turns the cache off)                                                                                                       |
| `PLATFORM_RUNNING_CACHE_MS`            | `10000`                          | How long what an environment runs (its latest applied pin and platform apply report) is kept, so one page load reads it once (`0` turns the cache off). What runs can be this much behind after an apply. A run report is downloaded once per artifact, whatever this is |
| `GITOPS_COMMANDS_TOPIC_ARN`            | none                             | `aip_gitops_commands.fifo`, the backend-owned topic commands are published to; required for `sqs`                                                                                                                                                                                 |
| `GITOPS_EVENTS_QUEUE_URL`              | none                             | `aip_gitops_events.fifo`, the backend-owned queue events are read from; required for `sqs`                                                                                                                                                                                        |
| `AWS_SQS_ENDPOINT`, `AWS_SNS_ENDPOINT` | none                             | SQS and SNS endpoint overrides for local runs (Floci); unset on CDP. `AWS_REGION` defaults to `eu-west-2`                                                                                                                                                                         |
| `HANDLER_TIMEOUT_MS`                   | `30000`                          | How long the events handler may take for one message; the queue's visibility timeout (60 s) must stay above it                                                                                                                                                                    |
| `SQS_WAIT_TIME_SECONDS`                | `20`                             | Long-polling wait for the events queue                                                                                                                                                                                                                                            |
| `GITOPS_OUTBOX_SWEEP_MS`               | `2000`                           | How often the relay publishes outbox entries the request path did not                                                                                                                                                                                                             |
| `GITOPS_SWEEP_INTERVAL_MS`             | `15000`                          | How often the sweeper looks for overdue operations and due verification retries                                                                                                                                                                                                   |
| `GITOPS_RECONCILE_GRACE_MS`            | `600000`                         | How long an operation gets after a `reconcile` before it times out with no progress                                                                                                                                                                                               |
| `GITOPS_DEADLINE_REQUESTED_MS`         | `600000`                         | Deadline from entering `requested`                                                                                                                                                                                                                                                |
| `GITOPS_DEADLINE_COMMITTED_MS`         | `1800000`                        | Deadline from entering `committed`                                                                                                                                                                                                                                                |
| `GITOPS_DEADLINE_DEPLOYING_MS`         | `2700000`                        | Deadline from entering `deploying`                                                                                                                                                                                                                                                |
| `GITOPS_DEADLINE_DEPLOYED_MS`          | `900000`                         | Deadline from entering `deployed`, ARM verification included                                                                                                                                                                                                                      |
| `GITOPS_VERIFY_MAX_ATTEMPTS`           | `5`                              | How many times ARM may fail to confirm a deployed team before `deploy-failed` with `operation-verify-failed`; a Platform Admin retry starts the count again                                                                                                                       |
| `GITOPS_RESUBMIT_MAX`                  | `3`                              | How many times a `stale-revision` or `commit-conflict` write is rebuilt from `main` and resubmitted (after 10, 30 and 90 s) before it times out                                                                                                                                   |
| `GITOPS_REVERT_GRACE_MS`               | `300000`                         | How long a revert waits before it is published, in case the failed apply recovers                                                                                                                                                                                                 |
| `GITOPS_DEADLINE_HELD_MS`              | `1800000`                        | Deadline of an operation held while its environment is paused, doubling up to 4 hours                                                                                                                                                                                             |
| `GITOPS_HELD_ALARM_MS`                 | `3600000`                        | How long an operation may stay held or deferred before the alarm                                                                                                                                                                                                                  |
| `TEAM_DEFAULT_TOKENS_PER_MINUTE`       | `1000`                           | Gateway token limit a **new** team file starts with, until B17 agrees per-environment bounds                                                                                                                                                                                      |
| `CLIENT_SECRET_ENVIRONMENTS`           | `infradev,sandbox,dev`           | Comma-separated environments where a team may hold client secrets: the builder writes `secretsAllowed` in each team file true there and false elsewhere; the team's own secret is made, and an Admin may add more, only there (a QA secret needs a recorded exception, not built) |
| `CLIENT_SECRET_TTL_DAYS`               | `90`                             | Days until a client secret an Admin adds expires (the team's first secret has no expiry)                                                                                                                                                                                          |
| `TEAM_DEFAULT_REQUESTS_PER_MINUTE`     | `60`                             | Request limit a new team file starts with when the catalogue model states no `limitsDefault.requestsPerMinute`                                                                                                                                                                    |
| `AIP_ENVIRONMENTS`                     | `{}`                             | JSON keyed by environment name; ARM verification only accepts resources in that environment's subscription and resource group, and research keys are issued into the entry named by `RESEARCH_ENVIRONMENT`                                                                        |
| `RESEARCH_ENVIRONMENT`                 | `infradev`                       | The `AIP_ENVIRONMENTS` entry research keys are issued into; live mode refuses to start when it is missing or lacks `apimName` or `tenantsVault`                                                                                                                                   |
| `USAGE_MODE`                           | `mock`                           | Where team usage comes from: `mock` invents repeatable figures for a local run (refused in prod); `log-analytics` reads the gateway log in each environment's workspace, named by `logAnalyticsWorkspace` in its `AIP_ENVIRONMENTS` entry                                         |
| `RESEARCH_DEPLOYMENTS_CACHE_MS`        | `60000`                          | How long the models deployed in that environment's `research.json` are cached, so listing models does not read GitHub per request (`0` turns the cache off)                                                                                                                       |
| `USAGE_CARBON_ENABLED`                 | `false`                          | Adds estimated carbon to the usage answers. Off until the per-model factors (`src/services/model-carbon.js`, example values) are agreed; the Carbon page is hidden while it is off                                                                                                |

```json
{
  "infradev": {
    "subscriptionId": "00000000-0000-0000-0000-000000000000",
    "resourceGroup": "rg-placeholder",
    "apimName": "apim-placeholder",
    "foundryAccounts": ["aif-placeholder"],
    "tenantsVault": "kv-placeholder",
    "logAnalyticsWorkspace": "law-placeholder"
  }
}
```

Usage (B19): `GET /v1/teams/{teamId}/environments/{environment}/usage?days=7|30|90` for a member of the team, and
`GET /v1/admin/environments/{environment}/usage` for a Platform Admin, answer with counts and an estimated cost, never a
message, name or address. With `USAGE_MODE=log-analytics` the backend queries the environment's workspace through ARM
(`POST .../workspaces/{name}/api/query`), joining `ApiManagementGatewayLlmLog` to `ApiManagementGatewayLogs` on the
correlation ID, with the identity it already uses for ARM, which needs Log Analytics Reader on the workspace. An
environment with no `logAnalyticsWorkspace` answers `404 usage-not-available`. Prices are indicative
(`src/services/model-prices.js`), so every cost is labelled an estimate until the tariff is agreed.

The portal's Usage section reads `GET /v1/teams/{teamId}/usage` (six months and this month across every environment with
a usage source, a forecast, refused calls and `budget: null` until budgets exist), `GET /v1/users/me/usage` (the same,
summarised for each team the person belongs to, for Home) and `GET /v1/credentials/{id}/usage?days=7|30|90` (a
personal key's own use). A cost is `null`, never `0`, when any model in it has no price. Overviews are cached for 60
seconds per team.

Every GitHub request sends `X-GitHub-Api-Version: 2026-03-10`, and each client gets its own installation token scoped to
one repository with read permissions only (see GitOps operations above). Reads are conditional on ETags and back off on
rate limits.

The default per-read deadline, including registry, release and settings reads, is
30 seconds, as is the frontend's backend-call timeout. Several sequential reads
can still exceed that frontend budget; these are not end-to-end 30-second backend deadlines.
The 30 seconds is kept and revisited once the call lines above show real read times
on infradev.

### Testing against live Azure resources

By default the credential issuer and vault run in-memory (`PROVISIONING_MODE=mock`, the default) -
no Azure access needed. To run locally against **real** resources, use the
[Live `.env`](#env-mock-vs-live) (`npm run dev` loads it automatically). The Azure variables it needs:

| Variable                  | Value                                                                           |
| :------------------------ | :------------------------------------------------------------------------------ |
| `PROVISIONING_MODE`       | `live` (`azure` is a deprecated alias and still works)                          |
| `AZURE_ARM_TENANT_ID`     | The ARM app registration's tenant ID                                            |
| `AZURE_ARM_CLIENT_ID`     | The ARM app registration's client ID                                            |
| `AZURE_ARM_CLIENT_SECRET` | The ARM app registration's client secret                                        |
| `RESEARCH_ENVIRONMENT`    | The `AIP_ENVIRONMENTS` entry research keys are issued into (default `infradev`) |
| `AIP_ENVIRONMENTS`        | JSON as in the table above; the entry must carry `apimName` and `tenantsVault`  |

The subscription, resource group, API Management instance and Key Vault the research tier uses are
all read from the `AIP_ENVIRONMENTS` entry named by `RESEARCH_ENVIRONMENT` - there are no separate
variables for them, and the backend refuses to start in live mode when that entry is missing.
Each research credential records the environment it was issued in, and every later renew, rotate,
revoke, reveal and expiry acts on **that** environment's instance and vault, not the configured
one. To keep credentials issued before a move working, leave the old environment in
`AIP_ENVIRONMENTS`: credentials issued before `environment` was persisted count as `sandbox`
(the hand-built resources), so a deployment that still holds any needs a `sandbox` entry until they
have been revoked or retired (an expired key can still be renewed or revoked, which needs the entry). The scheduled sweep also logs a warning for any API Management subscription in the
research environment that is not a `research-*` key on the research API.

`armAuth.authMethod` (`AZURE_ARM_AUTH_METHOD`) defaults to `client-secret`, which is the only
method available locally - there is no AWS STS to federate a token from outside CDP. Every deployed
CDP environment instead sets `AZURE_ARM_AUTH_METHOD=federated`, which exchanges a short-lived AWS
STS web identity token (via `@defra/hapi-auth-oidc`'s `WebIdentityTokenProvider`) for an Entra
token through a `ClientAssertionCredential` - no client secret is read or needed in that mode. Both
methods authenticate as the same `armAuth.clientId` app registration and are interchangeable per
environment via config only; see `azure-credential.js` for the credential construction and
`AZURE_ARM_FEDERATED_AUDIENCE` (default `api://AzureADTokenExchange`) for the federated credential's
configured audience.

`APIM_RESEARCH_API_ID` needs no override - its `research` default matches the platform-owned
`research` API. `CATALOGUE_SOURCE` can stay on its `file` default for a smoke test of credential
issuing: the seed fixture carries the research model slugs.

**Issuing, rotating, revoking and revealing a credential only talks to ARM
(`management.azure.com`) and Key Vault (`{vault}.vault.azure.net`) - both public management-plane
endpoints reachable from any normal machine.** Calling the model itself goes through a third,
separate endpoint - the `research` API's own gateway, the API Management instance's hostname.
While the platform runs with public access (`network.mode: public-minimal`) that is reachable from
an ordinary machine too, so the full loop - issue a credential, call the model with it in
Postman/curl, reveal it again later, rotate or revoke it - is testable from a normal dev machine.
Below, `<gateway-host>` is the environment's API Management gateway hostname.

A minimal smoke test once the env vars above are set and `npm run dev` is running. Set `TOKEN` to an
access token for the person, issued for this instance's API (for example by signing in to the portal
locally against Entra, or from the frontend's mock provider with `PORTAL_AUTH_MOCK_ISSUER_URL`):

```bash
# Issue a credential - creates a real APIM subscription and a real Key Vault secret
curl -s -X POST http://localhost:3001/v1/credentials \
  -H "Authorization: Bearer $TOKEN" -H "idempotency-key: $(uuidgen)" \
  -H 'Content-Type: application/json' -d '{"modelSlug": "gpt-4o"}'
```

Take the `secret` from that response and call the model directly against the gateway (this is the
request to import into Postman - `POST`, these two headers, the body below):

```bash
# chat-completions operation - {deployment-id} is the deployment name, e.g. gpt-4o
curl -s -X POST "https://<gateway-host>/research/openai/deployments/gpt-4o/chat/completions?api-version=2024-05-01-preview" \
  -H "Ocp-Apim-Subscription-Key: <secret>" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"hello"}]}'

# responses operation - model is a body field, not a URL segment, and needs a newer api-version
curl -s -X POST "https://<gateway-host>/research/openai/responses?api-version=2025-03-01-preview" \
  -H "Ocp-Apim-Subscription-Key: <secret>" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o","input":"hello"}'
```

Allowed `{deployment-id}`/`model` values are the names in the environment's platform-owned
`research.json` (`allowedDeployments`); anything else, e.g. the excluded `text-embedding-ada-002`,
returns `403 model-not-granted`, and no key returns `401`.

```bash
# Reveal it again later (replace {id} with the credential _id from the issue response above)
curl -s -X POST http://localhost:3001/v1/credentials/{id}/reveal \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"reason": "Smoke testing the live sandbox"}'

# Revoke it - deletes the APIM subscription and soft-deletes the Key Vault secret
curl -s -X DELETE http://localhost:3001/v1/credentials/{id} -H "Authorization: Bearer $TOKEN"
```

Verify independently in the Azure portal (or `az rest`/`az keyvault secret list`) that the APIM
subscription and Key Vault secret actually appeared and disappeared, rather than trusting only the
API's own response.

## Docker

Build:

```bash
docker build --no-cache --tag ai-platform-backend-api .
```

Run:

```bash
docker run -e PORT=3001 -p 3001:3001 ai-platform-backend-api
```

### Docker Compose

A local environment with:

- Floci for AWS services (S3, SQS, SNS etc)
- Redis
- MongoDB
- This service.
- A commented out frontend example.

```bash
docker compose up --build -d
```

To debug on `localhost:9229` (the inspector is only published on the loopback interface):

```bash
docker compose -f compose.yml -f compose.debug.yaml up --build
```

Mock AWS resources can be created when Floci starts up by editing the scripts in `./compose/floci/start.d/`.
`20-gitops-queues.sh` mirrors CDP's GitOps messaging: the commands topic `aip_gitops_commands.fifo` (the backend's) with the
worker's queue `aip_gitops_commands_worker.fifo` subscribed, and the events topic `aip_gitops_events_worker.fifo` (the
worker's) with the backend's queue `aip_gitops_events.fifo` subscribed, all FIFO, content-based deduplication off, raw
delivery, and each queue with a dead-letter queue (`-deadletter.fifo`, 60 s visibility, redrive after 3 receives). The
backend runs with `TENANT_ORCHESTRATOR=mock` unless you start compose with `TENANT_ORCHESTRATOR=sqs`. Compose forwards the
messaging settings into the container with Floci defaults, so only the GitHub App credentials are needed from your shell:
`GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID` and `GITHUB_APP_PRIVATE_KEY` (never put them in `compose.yml`). The defaults
are `GITOPS_COMMANDS_TOPIC_ARN=arn:aws:sns:eu-west-2:000000000000:aip_gitops_commands.fifo`, `GITOPS_EVENTS_QUEUE_URL=http://floci:4566/000000000000/aip_gitops_events.fifo`,
`AWS_SQS_ENDPOINT=http://floci:4566` and `AWS_SNS_ENDPOINT=http://floci:4566`; set any of them in your shell to override.
With Floci up on the host, `FLOCI_ENDPOINT=http://localhost:4566 npx vitest run tests/unit/adapters/sns` also runs the opt-in
test that publishes a command with the real SNS publisher and reads it, as the same JSON, from a subscribed queue (it
is skipped when `FLOCI_ENDPOINT` is not set, and CI does not run it).
MongoDB records can also be created when Mongo starts by editing the scripts in `./compose/mongo/`.

### Test a deploy over SQS locally

To watch a platform deploy (or any GitOps change) go through the backend's real SNS publisher, outbox relay, SQS
consumer and events handler, run the backend on the host with `TENANT_ORCHESTRATOR=sqs` against Floci, and let
[`scripts/local-gitops-events.js`](scripts/local-gitops-events.js) play the worker's success events. There is no worker and nothing
is dispatched to GitHub. It needs the GitHub App (read-only), because `sqs` mode reads the real `ai-platform-infra` releases,
`registry.json` and pins.

1. Start Floci and MongoDB, and stop the compose backend so the host one can have port 3001. Compose reads the whole file,
   so the `PORTAL_AUTH_*` variables must be set as for `docker compose up`:

   ```bash
   docker compose up -d floci mongodb redis
   docker compose stop ai-platform-backend-api
   ```

2. Clear the pin operations mock mode left. They carry made-up commit SHAs that GitHub cannot read, and an `sqs` run reads
   the pin at the operation's commit. This removes only the Platform pin operations from the default database:

   ```bash
   docker compose exec mongodb mongosh --quiet --eval "db.getSiblingDB('ai-platform-backend-api').operations.deleteMany({ 'target.team': 'platform' })"
   ```

3. Run the backend on the host, with the GitHub App credentials (`GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`,
   `GITHUB_APP_PRIVATE_KEY`, from your shell or an untracked `.env`) and the `PORTAL_AUTH_*` settings as for any local run:

   ```bash
   export TENANT_ORCHESTRATOR=sqs
   export GITOPS_COMMANDS_TOPIC_ARN=arn:aws:sns:eu-west-2:000000000000:aip_gitops_commands.fifo
   export GITOPS_EVENTS_QUEUE_URL=http://localhost:4566/000000000000/aip_gitops_events.fifo
   export AWS_SQS_ENDPOINT=http://localhost:4566
   export AWS_SNS_ENDPOINT=http://localhost:4566
   npm run dev:nowatch
   ```

   In PowerShell, set each with `$env:NAME = 'value'` instead of `export`.

4. In a second terminal, start the helper (`--interval-seconds` is the gap between events, 4 by default):

   ```bash
   node scripts/local-gitops-events.js
   ```

   It reads each command from `aip_gitops_commands_worker.fifo` and publishes `requested`, `committed`, `deploying` and
   `deployed` to the worker's events topic `aip_gitops_events_worker.fifo`, as the worker does (group: the operation;
   deduplication ID: the event ID), after checking each against the vendored schemas. It logs the operation ID and
   status, never a document. It reads the same `AWS_SQS_ENDPOINT` and `AWS_SNS_ENDPOINT`, defaulting to
   `http://localhost:4566`, and **refuses to run** unless every endpoint is `localhost`, `127.0.0.1`, `[::1]` or `floci`.
   Ctrl+C stops it.

5. Deploy a release to an environment on the Platform deployments tab of the portal. The operation goes `requested`, `committed`,
   `deploying`, `deployed`, then the backend's own `verified` and `active`.

Limits:

- **Success only.** `checks-failed` and `deploy-failed` are checked against the run on GitHub before the backend acts on
  them, so a made-up one is dropped. Test the failure pages in mock mode, with `[mock:checks-failed]` or
  `[mock:deploy-failed]` in the reason.
- **Nothing is committed.** The commit SHA is made up. The Platform deployments tab reads the pin at an operation's commit from GitHub, so
  after the fake `deployed` the environment's card keeps showing the release it really runs (for Infradev, the pin on
  `ai-platform-deployments` `main`), and the change may be missing from the history.
- **Real reads.** Releases, the environment registry and pins come from GitHub, so the list is the real one and needs the
  network.
- **Mock pin operations.** Run step 2 again each time you switch between mock mode and `sqs`.
- The helper plays every command on the worker queue, including ones left from an earlier run; the backend drops an
  event for an operation it no longer has.

### Dependabot

We have added an example dependabot configuration file to the repository. You can enable it by renaming
the [.github/example.dependabot.yml](.github/example.dependabot.yml) to `.github/dependabot.yml`

### SonarCloud

Instructions for setting up SonarCloud can be found in [sonar-project.properties](./sonar-project.properties)

## Licence

THIS INFORMATION IS LICENSED UNDER THE CONDITIONS OF THE OPEN GOVERNMENT LICENCE found at:

<http://www.nationalarchives.gov.uk/doc/open-government-licence/version/3>

The following attribution statement MUST be cited in your products and applications when using this information.

> Contains public sector information licensed under the Open Government license v3

### About the licence

The Open Government Licence (OGL) was developed by the Controller of Her Majesty's Stationery Office (HMSO) to enable
information providers in the public sector to license the use and re-use of their information under a common open
licence.

It is designed to encourage use and re-use of information freely and flexibly, with only a few conditions.
