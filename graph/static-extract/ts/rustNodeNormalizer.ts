import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type RustNodeBatchNormalizer = (input: string) => string;

let loaded = false;
let normalizer: RustNodeBatchNormalizer | undefined;

/**
 * Optional native fast path used only for the DuckDB artifact writer.
 * The default extractor path is unchanged unless the env flag is enabled.
 */
export function loadRustNodeBatchNormalizer(): RustNodeBatchNormalizer | undefined {
  if (process.env.GRAPH_EXTRACT_RUST_NODE_NORMALIZER !== '1') return undefined;
  if (loaded) return normalizer;
  loaded = true;
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const addonPath = path.resolve(directory,
    '../../../native/graphkoda-normalizer-napi/target/release/graphkoda_normalizer_napi.node');
  const addon = createRequire(import.meta.url)(addonPath) as { normalizeNodeBatch?: RustNodeBatchNormalizer };
  if (typeof addon.normalizeNodeBatch !== 'function') {
    throw new Error(`Rust node normalizer does not export normalizeNodeBatch: ${addonPath}`);
  }
  normalizer = addon.normalizeNodeBatch;
  return normalizer;
}
