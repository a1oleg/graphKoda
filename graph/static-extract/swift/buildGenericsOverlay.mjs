#!/usr/bin/env node
/** Syntax-only generic constraints and generic type-argument-use overlay. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSwiftParser, listSwiftFiles } from './indexer.mjs';
import { stableIdFor } from './syntax.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(HERE, '../../..');
const DEFAULT_SOURCE = path.resolve(TOOL_ROOT, '..', 'telegram-macos');
const DEFAULT_NODES = path.resolve(TOOL_ROOT, '..', 'graphKoda-data', 'telegram-macos', 'logs', 'swift-generics-nodes.jsonl');
const DEFAULT_EDGES = path.resolve(TOOL_ROOT, '..', 'graphKoda-data', 'telegram-macos', 'logs', 'swift-generics-edges.jsonl');
const DEFAULT_TYPE_INDEX = path.resolve(TOOL_ROOT, '..', 'graphKoda-data', 'telegram-macos', 'logs', 'swift-type-name-index.json');
function option(argv, name, fallback) {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}
const argv = process.argv.slice(2);
const sourceRoot = path.resolve(option(argv, '--source', DEFAULT_SOURCE));
const nodesOutput = path.resolve(option(argv, '--nodes-output', DEFAULT_NODES));
const edgesOutput = path.resolve(option(argv, '--edges-output', DEFAULT_EDGES));
const typeIndexPath = path.resolve(option(argv, '--type-index', DEFAULT_TYPE_INDEX));
const typeIndex = JSON.parse(fs.readFileSync(typeIndexPath, 'utf8')).types || {};
const files = listSwiftFiles(sourceRoot, { includeTests: false, includeGenerated: false, subpaths: [], limitFiles: null });
fs.mkdirSync(path.dirname(nodesOutput), { recursive: true });
fs.mkdirSync(path.dirname(edgesOutput), { recursive: true });
const nodesOut = fs.openSync(nodesOutput, 'w');
const edgesOut = fs.openSync(edgesOutput, 'w');
const parser = await createSwiftParser();
const FUNCTION_DECLS = new Set([
  'function_declaration', 'init_declaration', 'deinit_declaration', 'subscript_declaration',
  'protocol_function_declaration',
]);
const TYPE_DECLS = new Set([
  'class_declaration', 'struct_declaration', 'enum_declaration', 'actor_declaration',
  'protocol_declaration', 'extension_declaration', 'typealias_declaration',
]);
const stats = { files: 0, typeUses: 0, typeArgumentEdges: 0, baseTypeEdges: 0, constraints: 0 };
const edgeKeys = new Set();

function ownerForDecl(node, file) {
  if (!node) return null;
  if (node.type === 'class_declaration'
    && /^\s*(?:(?:@\w+(?:\([^)]*\))?|public|private|fileprivate|internal|open|final|nonisolated|distributed)\s+)*extension\s+/.test(node.text)) {
    return { id: stableIdFor(file, node), label: 'ExtensionDeclaration', kind: 'TypeDeclaration', node };
  }
  if (FUNCTION_DECLS.has(node.type)) return { id: stableIdFor(file, node), label: 'Fn', kind: 'Fn', node };
  if (node.type === 'extension_declaration') return { id: stableIdFor(file, node), label: 'ExtensionDeclaration', kind: 'TypeDeclaration', node };
  if (node.type === 'typealias_declaration') return { id: stableIdFor(file, node), label: 'TypeAliasDeclaration', kind: 'TypeDeclaration', node };
  if (TYPE_DECLS.has(node.type)) return { id: stableIdFor(file, node), label: 'TypeDeclaration', kind: 'TypeDeclaration', node };
  return null;
}

function enclosingOwner(node, file) {
  for (let current = node.parent; current; current = current.parent) {
    const owner = ownerForDecl(current, file);
    if (owner) return owner;
  }
  return null;
}

function directChild(node, type) {
  return node.namedChildren.find(child => child.type === type) || null;
}

function baseTypeOfUserType(node) {
  const identifier = node.namedChildren.find(child => child.type === 'type_identifier');
  return identifier ? identifier.text : (/^([A-Za-z_][A-Za-z0-9_]*)/.exec(node.text)?.[1] || null);
}

function splitTypeName(text) {
  return /^([A-Za-z_][A-Za-z0-9_]*)/.exec(String(text || '').trim())?.[1] || null;
}

function addNode(node) {
  fs.writeSync(nodesOut, `${JSON.stringify(node)}\n`);
}

function addEdge(fromId, toId, type, fromLabel, toLabel, props = {}) {
  const key = `${type}\u0001${fromId}\u0001${toId}`;
  if (edgeKeys.has(key)) return;
  edgeKeys.add(key);
  fs.writeSync(edgesOut, `${JSON.stringify({
    fromId, toId, type, fromLabel, toLabel,
    props: { ...props, source: 'swift-generics-syntax' },
  })}\n`);
}

function processOwnerGenerics(owner, file) {
  const ownerNode = owner.node;
  const parameters = directChild(ownerNode, 'type_parameters');
  if (!parameters || owner.kind !== 'TypeDeclaration' && owner.kind !== 'Fn') return;
  // Generic parameter nodes are already materialized for Fn and TypeDeclaration
  // owners by applyGenericParams.py. Extensions are intentionally skipped.
  if (owner.label === 'ExtensionDeclaration') return;
  const names = [];
  for (const parameter of parameters.namedChildren.filter(child => child.type === 'type_parameter')) {
    const nameNode = parameter.namedChildren.find(child => child.type === 'type_identifier');
    names.push(nameNode?.text || null);
    if (!nameNode) continue;
    const index = names.length - 1;
    const parameterId = `swift-generic-param:${owner.id}#${index}`;
    const inlineConstraints = parameter.namedChildren
      .filter(child => child !== nameNode && child.type !== 'type_identifier')
      .map(child => child.text.trim()).filter(Boolean);
    let constraintIndex = 0;
    for (const constraintText of inlineConstraints) {
      const constraintId = `swift-generic-constraint:${owner.id}#${index}#inline:${constraintIndex}`;
      const constraintType = splitTypeName(constraintText);
      addNode({
        id: constraintId, labels: ['SwiftGenericConstraint', 'GenericConstraint', 'CodeEntity'],
        props: {
          id: constraintId, kind: 'inheritance', constraintText, constraintType,
          parameterId, parameterName: nameNode.text, ownerStableId: owner.id,
          ownerName: ownerNode.childForFieldName('name')?.text || null,
          source: 'swift-generics-syntax',
        },
      });
      addEdge(parameterId, constraintId, 'HAS_GENERIC_CONSTRAINT', 'SwiftGenericParameter', 'SwiftGenericConstraint', {
        name: nameNode.text, kind: 'inheritance',
      });
      if (constraintType && typeIndex[constraintType]) {
        addEdge(constraintId, typeIndex[constraintType], 'CONSTRAINS_TO_TYPE', 'SwiftGenericConstraint', 'TypeDeclaration', {
          constraintType,
        });
      }
      stats.constraints += 1;
      constraintIndex += 1;
    }
  }
  const constraintsNode = directChild(ownerNode, 'type_constraints');
  if (!constraintsNode) return;
  let counter = 0;
  for (const constraint of constraintsNode.namedChildren.filter(child => child.type === 'type_constraint')) {
    const constraintInner = constraint.namedChildren.find(child =>
      child.type === 'inheritance_constraint' || child.type === 'equality_constraint');
    if (!constraintInner) continue;
    const constrained = constraintInner.namedChildren.find(child => child.type === 'identifier' || child.type === 'type_identifier');
    const parameterName = constrained?.text?.trim();
    const parameterIndex = names.indexOf(parameterName);
    if (parameterIndex < 0) continue;
    const typeNode = constraintInner.namedChildren.find(child => child.type === 'user_type' || child.type === 'type_identifier');
    if (!typeNode) continue;
    const constraintText = constraintInner.text.trim();
    const constraintType = splitTypeName(typeNode.text);
    const kind = constraintInner.type === 'equality_constraint' ? 'equality' : 'inheritance';
    const constraintId = `swift-generic-constraint:${owner.id}#${parameterIndex}#where:${counter}`;
    const parameterId = `swift-generic-param:${owner.id}#${parameterIndex}`;
    addNode({
      id: constraintId, labels: ['SwiftGenericConstraint', 'GenericConstraint', 'CodeEntity'],
      props: {
        id: constraintId, kind, constraintText, constraintType,
        parameterId, parameterName, ownerStableId: owner.id,
        ownerName: ownerNode.childForFieldName('name')?.text || null,
        source: 'swift-generics-syntax',
      },
    });
    addEdge(parameterId, constraintId, 'HAS_GENERIC_CONSTRAINT', 'SwiftGenericParameter', 'SwiftGenericConstraint', {
      name: parameterName, kind,
    });
    if (constraintType && typeIndex[constraintType]) {
      addEdge(constraintId, typeIndex[constraintType], 'CONSTRAINS_TO_TYPE', 'SwiftGenericConstraint', 'TypeDeclaration', {
        constraintType,
      });
    }
    stats.constraints += 1;
    counter += 1;
  }
}

try {
  for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
    const file = files[fileIndex];
    let tree;
    try {
      const source = fs.readFileSync(path.join(sourceRoot, file), 'utf8');
      tree = parser.parse(source);
      const root = tree.rootNode;
      for (const node of root.descendantsOfType(['function_declaration', 'init_declaration', 'deinit_declaration',
        'subscript_declaration', 'protocol_function_declaration', 'class_declaration', 'struct_declaration',
        'enum_declaration', 'actor_declaration', 'protocol_declaration', 'typealias_declaration'])) {
        const owner = ownerForDecl(node, file);
        if (owner) processOwnerGenerics(owner, file);
      }
      for (const userType of root.descendantsOfType('user_type')) {
        const typeArguments = userType.namedChildren.find(child => child.type === 'type_arguments');
        if (!typeArguments) continue;
        const owner = enclosingOwner(userType, file);
        if (!owner) continue;
        const baseType = baseTypeOfUserType(userType);
        if (!baseType) continue;
        const argumentNodes = typeArguments.namedChildren.filter(child =>
          child.type === 'user_type' || child.type === 'type_identifier');
        const typeArgumentsText = argumentNodes.map(child => child.text.trim());
        const useId = `swift-generic-use:${file}:${userType.startPosition.row}:${userType.startPosition.column}:${userType.endPosition.row}:${userType.endPosition.column}`;
        addNode({
          id: useId, labels: ['SwiftGenericTypeUse', 'TypeUse', 'CodeEntity'],
          props: {
            id: useId, baseType, typeArguments: typeArgumentsText,
            syntax: userType.text.slice(0, 600), file,
            startLine: userType.startPosition.row + 1, startColumn: userType.startPosition.column + 1,
            endLine: userType.endPosition.row + 1, endColumn: userType.endPosition.column + 1,
            enclosingOwnerStableId: owner.id, enclosingOwnerKind: owner.kind,
            source: 'swift-generics-syntax',
          },
        });
        addEdge(owner.id, useId, 'HAS_TYPE_USE', owner.label, 'SwiftGenericTypeUse', {
          baseType, typeArguments: typeArgumentsText,
        });
        if (typeIndex[baseType]) {
          addEdge(useId, typeIndex[baseType], 'USES_TYPE', 'SwiftGenericTypeUse', 'TypeDeclaration', {
            role: 'base', name: baseType,
          });
          stats.baseTypeEdges += 1;
        }
        for (let argumentIndex = 0; argumentIndex < typeArgumentsText.length; argumentIndex += 1) {
          const argumentName = splitTypeName(typeArgumentsText[argumentIndex]);
          if (!argumentName || !typeIndex[argumentName]) continue;
          addEdge(useId, typeIndex[argumentName], 'TYPE_ARGUMENT', 'SwiftGenericTypeUse', 'TypeDeclaration', {
            index: argumentIndex, name: argumentName,
          });
          stats.typeArgumentEdges += 1;
        }
        stats.typeUses += 1;
      }
      stats.files += 1;
    } finally {
      if (tree && typeof tree.delete === 'function') tree.delete();
    }
    if ((fileIndex + 1) % 500 === 0) {
      if (global.gc) global.gc();
      await new Promise(resolve => setImmediate(resolve));
      if (global.gc) global.gc();
      console.error(`[swift:generics] files=${fileIndex + 1}/${files.length} uses=${stats.typeUses} constraints=${stats.constraints}`);
    }
  }
} finally {
  fs.closeSync(nodesOut);
  fs.closeSync(edgesOut);
}
console.log(JSON.stringify({ ...stats, nodesOutput, edgesOutput }));
