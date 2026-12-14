# Orchestrator API on GitHub Pages

Static Swagger UI for the orchestrator contract. The folder is self-contained:
Swagger UI assets and the OpenAPI document are served from this directory, so
the page needs no third-party CDN.

- `index.html` — Swagger UI page, reads `openapi.json`;
- `openapi.json` — generated from `graph/packages/orchestrator/src/orchestrator/apiContract.js`;
- `swagger-ui/` — local Swagger UI build (`swagger-ui-dist`, Apache-2.0).

## Regenerate the spec

```powershell
npm run graph:openapi:export
```

The contract test `apiContract.test.js` verifies that the committed
`docs/openapi.json` is a byte-for-byte projection of the live contract, so a
contract change requires re-running the export.

## Publish

Repository **Settings → Pages → Build and deployment → Source: Deploy from a
branch**, branch `main`, folder `/docs`. The page will be available at
`https://<user>.github.io/<repo>/`.

`servers` in the spec points to `http://127.0.0.1:8791`, so the published page
documents the contract and panels, but `Try it out` only works locally.
