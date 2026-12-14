import fs from 'node:fs';
import path from 'node:path';

import { buildOpenApiDocument } from '../graph/packages/orchestrator/src/orchestrator/apiContract.js';

const outputPath = path.resolve('docs', 'openapi.json');
const document = buildOpenApiDocument();

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');

process.stdout.write(
  `Wrote ${path.relative(process.cwd(), outputPath)}: `
  + `${Object.keys(document.paths).length} paths, `
  + `${Object.values(document.paths).reduce((sum, item) => sum + Object.keys(item).length, 0)} operations\n`,
);
