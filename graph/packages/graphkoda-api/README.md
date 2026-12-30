# GraphKoda GraphQL API

Apollo Server 5 + Express 5 endpoint for the GraphKoda contract in
[`graphkoda.schema.graphql`](../../../graphkoda.schema.graphql).

## Run

From the repository root:

```powershell
npm run graph:graphkoda-api -- --repo C:\GitHub\graphKoda --port 4310
```

Environment defaults:

- `GRAPHKODA_REPO` — repository to serve (default: current directory)
- `GRAPHKODA_PROJECT_ID` — project id (default: repository directory name)
- `GRAPHKODA_PORT` — HTTP port (default: `4310`)
- `GRAPHKODA_HOST` — bind host (default: `127.0.0.1`)
- `GRAPHKODA_API_TOKEN` — optional bearer / `x-graphkoda-token` requirement
- `GRAPHKODA_INTENT_BRANCH` — default `graphkoda/intent`
- `GRAPHKODA_INTENT_ROOT` — default `.graphkoda/intent`

Endpoints:

- `POST /graphql` — GraphQL API
- `GET /health` — service/project health JSON

## Implemented MVP operations

- core graph: `node`, `nodes`, `edge`, `edges`, `snapshot`, `validationReport`
- tasks/intents: `task`, `tasks`, `taskResult`, `createTask`, `recordIntentEvent`,
  `setTaskState`, `addTaskRelation`, `linkTaskExternal`, `linkTaskCommit`,
  `intentStore`, `gitIntentHead`, `gitIntentJournal`, `appendGitIntentEvent`,
  `syncGitIntentJournal`
- code graph: `codeState`, `extractionRuns`, `requestExtraction`
- checks: `checkDefinitions`, `checkPolicies`, `checkRuns`, `runCheck`
- agent context: `context`, `search`, `providers`

The API reuses the Git intent journal, code-graph index and built-in checks from
`plugins/dsh-graphkoda/lib`; a later refactor should extract those into a shared
package. Endpoints for tests, observability and infrastructure return explicit
`PROVIDER_UNAVAILABLE` errors (or empty lists where the schema has no provider
state) until those providers are implemented.

## Tests

```powershell
npm --prefix graph/packages/graphkoda-api test
```

The integration test creates a temporary Git repository, starts the Apollo
server on an ephemeral port and exercises mutations/queries over HTTP.
