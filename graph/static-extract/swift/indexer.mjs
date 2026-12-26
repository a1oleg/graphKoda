/**
 * Lightweight Swift declaration index.
 *
 * This is a syntax-level symbol table, not a Swift compiler symbol graph. It
 * stores enough information to resolve direct/static/member calls by receiver
 * type, argument labels and arity, and to expose declarations to the emitter.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  SKIP_DIRS, toPosix, positionAt, stableIdFor, truncate, normalizeType,
  extractTypeAnnotation, extractModifiers, extractInheritance, extractTypeParameterNames,
  parseParameterNode, bindingNames, declarationKeyword, functionKeywordInfo, accessLevel,
  directChild,
} from './syntax.mjs';

const require = createRequire(import.meta.url);
const Parser = require('tree-sitter');
const Swift = require('tree-sitter-swift');

/**
 * Create the native tree-sitter Swift parser (grammar 0.7.1).
 *
 * The native binding frees trees through N-API finalizers. A tight synchronous
 * loop never runs those finalizers, so both passes periodically `await
 * setImmediate` after global.gc(); without that yield native RSS grows by
 * several GB on a full repository. With the yield, a parse-only diagnostic over
 * 1200 files stayed around 90 MB RSS.
 */
export async function createSwiftParser(options = {}) {
  const parser = new Parser();
  parser.setLanguage(Swift);
  return parser;
}

export function inferModule(relFile) {
  const rel = toPosix(relFile);
  let match = /\/Sources\/([^/]+)\//.exec(`/${rel}`);
  if (match) return match[1];
  match = /^packages\/([^/]+)\//.exec(rel);
  if (match) return match[1];
  match = /\/submodules\/([^/]+)\//.exec(`/${rel}`);
  if (match) return match[1];
  if (rel.startsWith('Telegram-Mac/')) return 'Telegram';
  if (rel.startsWith('TelegramShare/')) return 'TelegramShare';
  return rel.split('/')[0] || 'Unknown';
}

function isTestPath(rel) {
  const parts = toPosix(rel).split('/');
  return parts.some(part => part === 'Tests' || part === 'tests')
    || /Tests?\.swift$/.test(rel);
}

function isGeneratedPath(rel) {
  const parts = toPosix(rel).split('/');
  return parts.some(part => part === 'Generated' || part === 'generated')
    || /\.generated\.swift$/i.test(rel)
    || /Generated\.swift$/.test(rel);
}

export function listSwiftFiles(sourceRoot, options = {}) {
  const result = [];
  const visit = dir => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name === 'Tests' && !options.includeTests) continue;
        visit(full);
      } else if (entry.isFile() && entry.name.endsWith('.swift')) {
        const rel = toPosix(path.relative(sourceRoot, full));
        if (!options.includeTests && isTestPath(rel)) continue;
        if (!options.includeGenerated && isGeneratedPath(rel)) continue;
        if (options.subpaths?.length && !options.subpaths.some(prefix => rel === prefix || rel.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))) continue;
        result.push(rel);
      }
    }
  };
  visit(sourceRoot);
  result.sort();
  if (options.limitFiles) return result.slice(0, options.limitFiles);
  return result;
}

function addToNestedMap(map, key, value) {
  let bucket = map.get(key);
  if (!bucket) { bucket = []; map.set(key, bucket); }
  bucket.push(value);
}

function parseImports(rootNode) {
  const imports = new Set();
  for (let i = 0; i < rootNode.namedChildCount; i += 1) {
    const child = rootNode.namedChild(i);
    if (child.type !== 'import_declaration') continue;
    const match = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(child.text.trim());
    if (match) imports.add(match[1]);
  }
  return [...imports];
}

function normalizeDeclarationName(text) {
  return String(text ?? '').replace(/<[^>]*>/g, '').replace(/[?!].*$/, '').trim();
}

function enumCaseNames(node) {
  let text = node.text.trim().replace(/^case\s+/, '').replace(/;$/, '');
  // Strip associated values, then split the remaining comma-separated names.
  let depth = 0;
  let cleaned = '';
  for (const ch of text) {
    if ('([{<'.includes(ch)) { depth += 1; continue; }
    if (')]}>'.includes(ch)) { depth -= 1; continue; }
    if (depth === 0) cleaned += ch;
  }
  const names = [];
  for (let part of cleaned.split(',')) {
    part = part.split('=')[0].trim();
    const match = /^`?([A-Za-z_][A-Za-z0-9_]*)`?$/.exec(part);
    if (match) names.push(match[1]);
  }
  return [...new Set(names)];
}

function callableFromNode(node, scope, file, module) {
  const info = functionKeywordInfo(node);
  const isProtocolRequirement = node.type === 'protocol_function_declaration';
  const name = normalizeDeclarationName(info.name);
  const parentCallableId = scope.callableId ?? null;
  const ownerType = parentCallableId ? null : (scope.typeInfo?.name ?? null);
  const ownerTypeId = parentCallableId ? null : (scope.typeInfo?.id ?? null);
  const params = [];
  for (let i = 0; i < node.namedChildCount; i += 1) {
    const child = node.namedChild(i);
    if (child.type === 'parameter') params.push(parseParameterNode(child, params.length));
  }
  const rawReturn = node.childForFieldName('return_type')?.text ?? (info.callableKind === 'init' ? ownerType : null);
  const modifiers = extractModifiers(node);
  const header = truncate(node.text.slice(0, Math.max(0, node.text.indexOf('{'))).trim() || node.text.trim(), 2400);
  const descriptor = {
    id: stableIdFor(file, node),
    file,
    module,
    name,
    callableKind: info.callableKind,
    syntaxKind: node.type,
    ownerType,
    ownerTypeId,
    parentCallableId,
    isLocalFunction: parentCallableId !== null,
    startLine: positionAt(node).line, startColumn: positionAt(node).column,
    endLine: positionAt(node, true).line, endColumn: positionAt(node, true).column,
    startIndex: node.startIndex, endIndex: node.endIndex,
    params,
    returnTypeText: rawReturn ? String(rawReturn).trim() : null,
    returnType: rawReturn ? normalizeType(rawReturn) : null,
    returnTypeExplicit: Boolean(rawReturn && node.childForFieldName('return_type')),
    signature: header,
    modifiers,
    accessLevel: isProtocolRequirement ? 'protocol' : accessLevel(modifiers),
    isStatic: /\b(?:static|class)\b/.test(modifiers),
    isAsync: /\basync\b/.test(header),
    isThrowing: /\b(?:throws|rethrows)\b/.test(header),
    isGeneric: /\bfunc\s+[A-Za-z_][A-Za-z0-9_]*\s*</.test(header),
    isProtocolRequirement,
    hasBody: Boolean(node.childForFieldName('body')) || node.namedChildren.some(child => child.type === 'statements'),
    typeParameterNames: extractTypeParameterNames(node),
  };
  return descriptor;
}

export function propertyDescriptorsFromNode(node, scope, file, module) {
  const names = bindingNames(node);
  if (names.length === 0) return [];
  const typeAnnotation = extractTypeAnnotation(node);
  const modifiers = extractModifiers(node);
  const isComputed = Boolean(directChild(node, 'computed_property') || directChild(node, 'willset_didset_block'));
  const ownerType = scope.callableId ? null : (scope.typeInfo?.name ?? null);
  const ownerTypeId = scope.callableId ? null : (scope.typeInfo?.id ?? null);
  return names.map((name, index) => ({
    id: stableIdFor(file, node, names.length > 1 ? `#property:${name}` : ''),
    nodeId: stableIdFor(file, node),
    file, module, name, names,
    ownerType, ownerTypeId,
    isLocal: Boolean(scope.callableId),
    parentCallableId: scope.callableId ?? null,
    isStatic: /\b(?:static|class)\b/.test(modifiers),
    isComputed,
    declarationKeyword: /^\s*let\b/.test(node.text) ? 'let' : 'var',
    typeText: typeAnnotation.text,
    type: normalizeType(typeAnnotation.text),
    modifiers,
    accessLevel: accessLevel(modifiers),
    signature: truncate(node.text.slice(0, 1400), 1400),
    startLine: positionAt(node).line, startColumn: positionAt(node).column,
    endLine: positionAt(node, true).line, endColumn: positionAt(node, true).column,
    index,
  }));
}

/**
 * @returns {{typesById: Map, typesByName: Map, typeNames: Set, callablesById: Map,
 * callablesByName: Map, callablesByOwner: Map, localCallablesByParent: Map,
 * propertiesByOwner: Map, propertiesByGlobalName: Map, aliases: Map,
 * files: Map, errors: Array, metrics: object}}
 */
export async function buildSwiftIndex(sourceRoot, files, options = {}) {
  const parser = options.parser || await createSwiftParser();
  const index = {
    root: sourceRoot,
    typesById: new Map(),
    typesByName: new Map(),
    typeNames: new Set(),
    callablesById: new Map(),
    callablesByName: new Map(),
    callablesByOwner: new Map(),
    localCallablesByParent: new Map(),
    propertiesByOwner: new Map(),
    propertiesByGlobalName: new Map(),
    propertiesById: new Map(),
    aliases: new Map(),
    files: new Map(),
    errors: [],
    metrics: {
      files: files.length, indexedFiles: 0, parseErrors: 0, types: 0,
      callables: 0, localCallables: 0, properties: 0, enumCases: 0, imports: 0,
    },
  };
  const startedAt = Date.now();
  const progressEvery = options.progressEvery || 1000;

  for (let fileNumber = 0; fileNumber < files.length; fileNumber += 1) {
    const file = files[fileNumber];
    const abs = path.join(sourceRoot, file);
    let source;
    try {
      source = fs.readFileSync(abs, 'utf8');
    } catch (error) {
      index.errors.push({ file, error: String(error) });
      continue;
    }
    const module = inferModule(file);
    let tree;
    try {
      tree = parser.parse(source);
    } catch (error) {
      index.errors.push({ file, error: String(error) });
      continue;
    }
    index.metrics.indexedFiles += 1;
    if (tree.rootNode.hasError) {
      index.metrics.parseErrors += 1;
      index.errors.push({ file, error: 'tree-sitter produced ERROR nodes' });
    }
    const imports = parseImports(tree.rootNode);
    index.metrics.imports += imports.length;
    index.files.set(file, { module, imports });

    const walk = (node, scope) => {
      for (let i = 0; i < node.namedChildCount; i += 1) {
        const child = node.namedChild(i);
        if (child.type === 'class_declaration' || child.type === 'protocol_declaration') {
          const kind = declarationKeyword(child);
          const name = normalizeDeclarationName(child.childForFieldName('name')?.text);
          if (name) {
            const parentType = scope.typeInfo;
            const inherits = extractInheritance(child).map(raw => ({ raw, base: normalizeType(raw).base }));
            const typeInfo = {
              id: stableIdFor(file, child),
              file, module, name, kind,
              qualifiedName: parentType ? `${parentType.qualifiedName}.${name}` : name,
              parentTypeName: parentType?.name ?? null,
              parentTypeId: parentType?.id ?? null,
              scopeDepth: scope.typeDepth ?? 0,
              inherits,
              modifiers: extractModifiers(child),
              signature: truncate(child.text.slice(0, Math.max(0, child.text.indexOf('{'))).trim() || child.text.trim(), 2400),
              typeParameterNames: extractTypeParameterNames(child),
              startLine: positionAt(child).line, startColumn: positionAt(child).column,
              endLine: positionAt(child, true).line, endColumn: positionAt(child, true).column,
              isExtension: kind === 'extension',
            };
            index.typesById.set(typeInfo.id, typeInfo);
            addToNestedMap(index.typesByName, name, typeInfo);
            index.typeNames.add(name);
            index.metrics.types += 1;
            walk(child, { ...scope, typeInfo, typeDepth: (scope.typeDepth ?? 0) + 1 });
            continue;
          }
        }
        if (['function_declaration', 'init_declaration', 'deinit_declaration', 'subscript_declaration',
          'protocol_function_declaration'].includes(child.type)) {
          const descriptor = callableFromNode(child, scope, file, module);
          index.callablesById.set(descriptor.id, descriptor);
          addToNestedMap(index.callablesByName, descriptor.name, descriptor);
          if (descriptor.ownerType) addToNestedMap(index.callablesByOwner, descriptor.ownerType, descriptor);
          if (descriptor.parentCallableId) {
            addToNestedMap(index.localCallablesByParent, descriptor.parentCallableId, descriptor);
            index.metrics.localCallables += 1;
          }
          index.metrics.callables += 1;
          walk(child, { ...scope, callableId: descriptor.id });
          continue;
        }
        if (child.type === 'property_declaration' || child.type === 'protocol_property_declaration') {
          if (!scope.callableId) {
            const descriptors = propertyDescriptorsFromNode(child, scope, file, module);
            for (const descriptor of descriptors) {
              index.propertiesById.set(descriptor.id, descriptor);
              index.metrics.properties += 1;
              if (descriptor.ownerType) {
                let byOwner = index.propertiesByOwner.get(descriptor.ownerType);
                if (!byOwner) { byOwner = new Map(); index.propertiesByOwner.set(descriptor.ownerType, byOwner); }
                addToNestedMap(byOwner, descriptor.name, descriptor);
              } else if (!scope.callableId) {
                addToNestedMap(index.propertiesByGlobalName, descriptor.name, descriptor);
              }
            }
            // Locals inside a type/global property's get/set/_modify accessor
            // are not type members. The emitter handles them in accessor
            // scopes; do not recurse into this body in the declaration index.
            continue;
          }
          walk(child, scope);
          continue;
        }
        if (child.type === 'typealias_declaration') {
          const name = normalizeDeclarationName(child.childForFieldName('name')?.text);
          const raw = child.childForFieldName('value')?.text ?? '';
          if (name && raw) {
            const key = scope.typeInfo?.name || '<global>';
            let byOwner = index.aliases.get(key);
            if (!byOwner) { byOwner = new Map(); index.aliases.set(key, byOwner); }
            byOwner.set(name, normalizeType(raw));
          }
          walk(child, scope);
          continue;
        }
        if (child.type === 'enum_entry') {
          const cases = enumCaseNames(child);
          index.metrics.enumCases += cases.length;
          walk(child, scope);
          continue;
        }
        walk(child, scope);
      }
    };
    walk(tree.rootNode, { typeInfo: null, callableId: null, typeDepth: 0 });
    if ((fileNumber + 1) % progressEvery === 0) {
      if (global.gc) global.gc();
      // Let N-API finalizers run and release native TSTree allocations.
      await new Promise(resolve => setImmediate(resolve));
      if (global.gc) global.gc();
      console.error(`[swift:index] files=${fileNumber + 1}/${files.length} types=${index.metrics.types} callables=${index.metrics.callables} properties=${index.metrics.properties} errors=${index.metrics.parseErrors} elapsedSec=${((Date.now() - startedAt) / 1000).toFixed(1)}`);
    }
  }
  index.metrics.elapsedMs = Date.now() - startedAt;
  return index;
}

export function callableLabelKind(descriptor) {
  if (descriptor.callableKind === 'init') return 'constructor';
  if (descriptor.callableKind === 'subscript') return 'subscript';
  if (descriptor.callableKind === 'deinit') return 'deinit';
  if (descriptor.callableKind === 'protocolRequirement') return 'protocolRequirement';
  return descriptor.ownerType ? 'method' : 'function';
}

export function typeCandidatesForName(index, name) {
  return index.typesByName.get(name) ?? [];
}
