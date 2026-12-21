import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  ORCHESTRATOR_API_OPERATIONS,
  buildApiContractAudit,
  buildApiRouteCatalog,
  buildOpenApiDocument,
  renderSwaggerUi,
} from './apiContract.js';

const orchestratorSource = fs.readFileSync(
  path.resolve('graph', 'packages', 'orchestrator', 'src', 'orchestrator.js'),
  'utf8',
);

function literalRoutes(source, handlerName, nextHandlerName) {
  const start = source.indexOf(`async function ${handlerName}`);
  const end = nextHandlerName ? source.indexOf(`async function ${nextHandlerName}`, start) : source.length;
  assert.ok(start >= 0 && end > start, `cannot locate ${handlerName}`);
  const staticAssets = new Set([
    '/api/docs/assets/swagger-ui.css',
    '/api/docs/assets/swagger-ui-bundle.js',
  ]);
  return [...source.slice(start, end).matchAll(/pathname === '([^']+)'/g)]
    .map((match) => match[1])
    .filter((pathname) => !staticAssets.has(pathname));
}

test('the descriptive API contract covers every concrete router branch', () => {
  const routed = new Set([
    ...literalRoutes(orchestratorSource, 'handleGet', 'handlePost').map((route) => `GET ${route}`),
    ...literalRoutes(orchestratorSource, 'handlePost', null).map((route) => `POST ${route}`),
    'GET /api/annotation-jobs/{jobId}',
    'POST /api/annotation-jobs/{jobId}/lease-next',
    'POST /api/annotation-tasks/{taskId}/complete',
  ]);
  const documented = new Set(ORCHESTRATOR_API_OPERATIONS.map(({ method, path: pathname }) => `${method} ${pathname}`));
  assert.deepEqual([...documented].sort(), [...routed].sort());
});

test('OpenAPI and the gateway catalog are complete projections of one contract', () => {
  const document = buildOpenApiDocument('http://127.0.0.1:8791/');
  const openApiOperations = Object.values(document.paths)
    .flatMap((pathItem) => Object.keys(pathItem).filter((method) => ['get', 'post'].includes(method))).length;
  assert.equal(document.openapi, '3.1.0');
  assert.equal(openApiOperations, ORCHESTRATOR_API_OPERATIONS.length);
  assert.equal(buildApiRouteCatalog().length, ORCHESTRATOR_API_OPERATIONS.length);
  assert.equal(new Set(ORCHESTRATOR_API_OPERATIONS.map(({ operationId }) => operationId)).size, ORCHESTRATOR_API_OPERATIONS.length);
  for (const operation of ORCHESTRATOR_API_OPERATIONS) {
    assert.ok(operation.summary);
    assert.ok(operation.description);
    assert.ok(document.paths[operation.path]?.[operation.method.toLowerCase()]);
  }
});

test('the audit and Swagger page expose aliases and destructive operations explicitly', () => {
  const audit = buildApiContractAudit();
  assert.ok(audit.aliases.some(({ path: pathname }) => pathname === '/api/status/processes'));
  assert.ok(audit.destructiveOperations.some(({ path: pathname }) => pathname === '/api/actions/reset-graph-database'));
  const html = renderSwaggerUi('http://127.0.0.1:8791/');
  assert.match(html, /SwaggerUIBundle/);
  assert.match(html, /\/api\/openapi\.json/);
});

test('stage extraction operations are documented with their measured isolation result', () => {
  const document = buildOpenApiDocument();
  const expected = [
    ['get', '/api/extract/stage/status'],
    ['post', '/api/actions/run-extract-stage'],
    ['post', '/api/actions/finalize-extract-stage'],
  ];
  for (const [method, pathname] of expected) {
    const operation = document.paths[pathname]?.[method];
    assert.ok(operation, `${method.toUpperCase()} ${pathname} is missing from OpenAPI`);
    assert.match(operation.description, /dev\/rustExtractorPilot\.md/);
  }
  const extract = document.paths['/api/actions/run-extract-stage'].post;
  assert.equal(extract.requestBody.content['application/json'].schema.$ref, '#/components/schemas/ExtractStageRequest');
  assert.match(extract.description, /841\.99/);
  assert.ok(extract.responses[409]);
  const finalize = document.paths['/api/actions/finalize-extract-stage'].post;
  assert.equal(finalize.requestBody.content['application/json'].schema.$ref, '#/components/schemas/FinalizeExtractStageRequest');
  assert.match(finalize.description, /596\.3/);
  assert.match(finalize.description, /81\.57/);
  assert.ok(finalize.responses[409]);
  const status = document.paths['/api/extract/stage/status'].get;
  assert.match(status.description, /937\.899/);
  assert.match(status.description, /1,807,907/);
  assert.equal(status.parameters.some(parameter => parameter.name === 'tailLog' && parameter.in === 'query'), true);
});

test('every operation declares exactly one API area', () => {
  const audit = buildApiContractAudit();
  assert.deepEqual(audit.areas.map((area) => area.id), ['infrastructure', 'graph', 'meta']);
  assert.equal(audit.operationCount, ORCHESTRATOR_API_OPERATIONS.length);
  assert.equal(
    Object.values(audit.byArea).reduce((sum, count) => sum + count, 0),
    ORCHESTRATOR_API_OPERATIONS.length,
  );
  assert.ok(audit.byArea.infrastructure > 0);
  assert.ok(audit.byArea.graph > 0);

  const document = buildOpenApiDocument();
  assert.deepEqual(document['x-tagGroups'].map((group) => group.name), audit.areas.map((area) => area.title));
  assert.deepEqual(document['x-api-areas'].map((area) => area.id), ['infrastructure', 'graph', 'meta']);
  for (const operation of ORCHESTRATOR_API_OPERATIONS) {
    assert.ok(operation.area, `${operation.method} ${operation.path} has no area`);
    assert.equal(
      document.paths[operation.path][operation.method.toLowerCase()]['x-api-area'],
      operation.area,
    );
    assert.equal(document.tags.find((tag) => tag.name === operation.tag)['x-api-area'], operation.area);
  }
});

test('the published Pages spec matches the live contract', () => {
  const published = JSON.parse(fs.readFileSync(path.resolve('docs', 'openapi.json'), 'utf8'));
  const live = JSON.parse(JSON.stringify(buildOpenApiDocument()));
  assert.deepEqual(published, live);
});
