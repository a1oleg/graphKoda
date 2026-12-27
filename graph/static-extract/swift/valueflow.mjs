/**
 * Syntax-level Swift value/callback flow overlay.
 *
 * Resolves simple local identifiers against lexically-scoped Parameter and
 * LocalBinding declarations, emits READS_FROM from the nearest executable
 * anchor, and records closure captures as CAPTURES_VALUE. Unqualified and
 * self-qualified property names are resolved against the enclosing type's
 * syntactic member map (READS_PROPERTY); arbitrary receiver/member resolution
 * still belongs to a compiler semantic backend.
 */

import { bindingNames, lambdaParameterNames, parseParameterNode, stableIdFor } from './syntax.mjs';

class Scope {
  constructor(parent = null) { this.parent = parent; this.values = new Map(); }
  set(name, value) { if (name) this.values.set(name, value); }
  lookup(name) {
    for (let current = this; current; current = current.parent) {
      if (current.values.has(name)) return current.values.get(name);
    }
    return null;
  }
  child() { return new Scope(this); }
}

function direct(node, type) {
  return node.namedChildren.find(child => child.type === type) || null;
}

const FUNCTION_TYPES = new Set([
  'function_declaration', 'init_declaration', 'deinit_declaration', 'subscript_declaration',
  'protocol_function_declaration',
]);
const TYPE_DECLARATIONS = new Set([
  'class_declaration', 'struct_declaration', 'enum_declaration', 'actor_declaration',
  'protocol_declaration', 'extension_declaration',
]);

function typeDeclarationName(node) {
  const match = /(?:^|\s)(?:actor|class|struct|enum|extension|protocol)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(node.text);
  return match?.[1] || null;
}

function simpleTypeName(text) {
  const cleaned = String(text || '')
    .replace(/:\s*/, '')
    .replace(/@\w+(?:\([^)]*\))?\s*/g, '')
    .replace(/\b(?:inout|borrowing|consuming|sendable)\b/g, '')
    .trim();
  const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:<.*>)?[?!]?$/.exec(cleaned);
  return match?.[1] || null;
}

function propertyAnnotationText(node) {
  const annotation = node.namedChildren.find(child => child.type === 'type_annotation');
  return annotation ? annotation.text.replace(/^[:\s]*/, '') : '';
}

export function buildSwiftValueFlow({ file, tree, typeMemberIndex = null }) {
  const edges = [];
  const edgeKeys = new Set();

  function add(fromId, toId, type, props = {}) {
    if (!fromId || !toId || fromId === toId) return;
    const key = `${type}\u0001${fromId}\u0001${toId}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ fromId, toId, type, props: { ...props, source: 'swift-syntax-valueflow' } });
  }

  function addRead(env, name, binding) {
    if (!binding?.declId) return;
    add(env.anchor, binding.declId, 'READS_FROM', {
      identifier: name, resolution: 'lexical-local', anchorKind: env.anchorKind || 'expression',
    });
    // A read is a capture only when the declaration belongs to an enclosing
    // lexical function/closure scope. Every intervening closure captures it.
    for (let index = binding.depth; index < env.closureStack.length; index += 1) {
      add(env.closureStack[index], binding.declId, 'CAPTURES_VALUE', {
        identifier: name, captureKind: 'lexical-closure-capture',
      });
    }
  }

  function addPropertyRead(env, name, propertyId, extra = {}) {
    add(env.anchor, propertyId, 'READS_PROPERTY', {
      identifier: name, resolution: 'enclosing-type-member',
      anchorKind: env.anchorKind || 'expression', ...extra,
    });
  }

  function inferredExpressionType(node, env) {
    if (!node) return null;
    if (node.type === 'call_expression') {
      const callee = node.namedChildren[0];
      if (callee?.type === 'simple_identifier' && hasType(callee.text)) return callee.text;
      if (callee?.type === 'navigation_expression') {
        const suffix = callee.namedChildren.find(child => child.type === 'navigation_suffix');
        const member = /^[.?!\s]*([A-Za-z_][A-Za-z0-9_]*)/.exec(suffix?.text || '')?.[1];
        if (member && hasType(member)) return member;
      }
      return null;
    }
    if (node.type === 'navigation_expression') {
      const target = node.namedChildren.find(child => child.type !== 'navigation_suffix');
      const suffix = node.namedChildren.find(child => child.type === 'navigation_suffix');
      const member = /^[.?!\s]*([A-Za-z_][A-Za-z0-9_]*)/.exec(suffix?.text || '')?.[1];
      if (!member) return null;
      if (target?.type === 'self_expression'
        || (target?.type === 'simple_identifier' && target.text === 'self')) {
        const propId = env.typeProperties?.get(member);
        return propId ? propertyTypeName(propId) : null;
      }
      if (target?.type === 'simple_identifier') {
        const binding = env.scope.lookup(target.text);
        if (binding?.typeName) {
          const propId = memberPropertyId(binding.typeName, member);
          if (propId) return propertyTypeName(propId);
        }
      }
      return null;
    }
    if (node.type === 'simple_identifier') {
      const binding = env.scope.lookup(node.text);
      if (binding?.typeName) return binding.typeName;
      const propId = env.typeProperties?.get(node.text);
      return propId ? propertyTypeName(propId) : null;
    }
    return null;
  }

  function visit(node, env) {
    if (!node) return;
    const type = node.type;

    if (FUNCTION_TYPES.has(type)) {
      processFunction(node);
      return;
    }
    if (type === 'lambda_literal' || type === 'closure_expression') {
      processClosure(node, env);
      return;
    }
    if (['class_declaration', 'struct_declaration', 'enum_declaration', 'actor_declaration',
      'protocol_declaration', 'extension_declaration'].includes(type)) {
      // A nested type declaration has its own scope and must not leak its
      // properties into the enclosing function's local-value flow.
      return;
    }
    if (type === 'simple_identifier') {
      const binding = env.scope.lookup(node.text);
      if (binding) addRead(env, node.text, binding);
      else if (env.typeProperties?.has(node.text)) addPropertyRead(env, node.text, env.typeProperties.get(node.text));
      return;
    }
    if (type === 'navigation_expression') {
      // Only the target is a value read; the member suffix is a field/method
      // name and must not be mistaken for a local variable.
      const target = node.namedChildren.find(child => child.type !== 'navigation_suffix');
      const suffix = node.namedChildren.find(child => child.type === 'navigation_suffix');
      if ((target?.type === 'self_expression'
        || (target?.type === 'simple_identifier' && target.text === 'self')) && suffix) {
        const member = /^[.?!\s]*([A-Za-z_][A-Za-z0-9_]*)/.exec(suffix.text)?.[1];
        if (member && env.typeProperties?.has(member)) addPropertyRead(env, member, env.typeProperties.get(member));
      } else if (target?.type === 'simple_identifier' && suffix) {
        const binding = env.scope.lookup(target.text);
        const member = /^[.?!\s]*([A-Za-z_][A-Za-z0-9_]*)/.exec(suffix.text)?.[1];
        if (binding?.typeName && member) {
          const propertyId = memberPropertyId(binding.typeName, member);
          if (propertyId) {
            addPropertyRead(env, member, propertyId, {
              resolution: 'receiver-syntactic-type', receiver: target.text, receiverType: binding.typeName,
            });
          }
        }
      }
      visit(target, env);
      return;
    }
    if (type === 'value_argument') {
      const label = node.childForFieldName('name');
      for (const child of node.namedChildren) {
        if (child === label) continue;
        visit(child, { ...env });
      }
      return;
    }
    if (type === 'property_declaration' || type === 'protocol_property_declaration') {
      const names = bindingNames(node);
      const ids = names.map(name => stableIdFor(file, node, names.length > 1 ? `#property:${name}` : ''));
      const value = node.childForFieldName('value')
        || node.namedChildren.find(child => !['value_binding_pattern', 'pattern', 'type_annotation'].includes(child.type)
          && !names.includes(child.text));
      const declaredType = simpleTypeName(propertyAnnotationText(node)) || inferredExpressionType(value, env);
      if (value) {
        visit(value, { ...env, anchor: ids[0] || env.anchor, anchorKind: 'local-binding-initializer' });
      }
      for (let index = 0; index < names.length; index += 1) {
        env.scope.set(names[index], {
          declId: ids[index], depth: env.closureStack.length, kind: 'local',
          typeName: declaredType,
          closureId: names.length === 1 && ['lambda_literal', 'closure_expression'].includes(value?.type)
            ? stableIdFor(file, value) : null,
        });
      }
      return;
    }
    if (type === 'assignment') {
      const target = node.childForFieldName('target') || node.namedChildren[0];
      const value = node.childForFieldName('result') || node.namedChildren.at(-1);
      // A plain assignment target is a write; only inspect the RHS for reads.
      visit(value, {
        ...env, anchor: stableIdFor(file, node), anchorKind: 'assignment',
      });
      return;
    }
    if (type === 'control_transfer_statement') {
      const first = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(node.text)?.[1];
      const anchor = ['return', 'throw'].includes(first) ? stableIdFor(file, node) : env.anchor;
      for (const child of node.namedChildren) {
        visit(child, { ...env, anchor, anchorKind: first || env.anchorKind });
      }
      return;
    }
    if (type === 'call_expression') {
      const callee = node.namedChildren[0];
      const callId = stableIdFor(file, node);
      if (callee?.type === 'simple_identifier') {
        const binding = env.scope.lookup(callee.text);
        if (binding?.closureId) {
          add(callId, binding.closureId, 'INVOKES_CLOSURE', {
            calleeText: callee.text, resolution: 'local-closure-binding',
          });
        } else if (binding?.callbackParameter && binding.declId) {
          add(callId, binding.declId, 'INVOKES_CALLBACK_PARAMETER', {
            calleeText: callee.text, resolution: 'callback-typed-parameter',
          });
        } else {
          const propertyId = env.typeProperties?.get(callee.text);
          if (propertyId && propertyIsCallback(propertyId)) {
            add(callId, propertyId, 'INVOKES_CALLBACK_PROPERTY', {
              calleeText: callee.text, resolution: 'enclosing-type-callback-property',
            });
          }
        }
      } else if (callee?.type === 'navigation_expression') {
        const target = callee.namedChildren.find(child => child.type !== 'navigation_suffix');
        const suffix = callee.namedChildren.find(child => child.type === 'navigation_suffix');
        const member = /^[.?!\s]*([A-Za-z_][A-Za-z0-9_]*)/.exec(suffix?.text || '')?.[1];
        let propertyId = null;
        let receiverType = null;
        if (member && (target?.type === 'self_expression'
          || (target?.type === 'simple_identifier' && target.text === 'self'))) {
          propertyId = env.typeProperties?.get(member) || null;
        } else if (member && target?.type === 'simple_identifier') {
          const binding = env.scope.lookup(target.text);
          receiverType = binding?.typeName || null;
          if (receiverType) propertyId = memberPropertyId(receiverType, member);
        }
        if (propertyId && propertyIsCallback(propertyId)) {
          add(callId, propertyId, 'INVOKES_CALLBACK_PROPERTY', {
            calleeText: member, resolution: 'property-function-type',
            ...(receiverType ? { receiverType } : {}),
          });
        }
      }
      const callEnv = {
        ...env, anchor: callId, anchorKind: 'call',
      };
      for (const child of node.namedChildren) visit(child, callEnv);
      return;
    }
    if (type === 'if_statement' || type === 'guard_statement' || type === 'switch_statement') {
      const branchEnv = {
        ...env, anchor: stableIdFor(file, node), anchorKind: 'branch',
      };
      for (const child of node.namedChildren) {
        if (child.type === 'else') continue;
        visit(child, branchEnv);
      }
      return;
    }
    if (type === 'for_statement' || type === 'while_statement' || type === 'repeat_while_statement') {
      const loopEnv = {
        ...env, anchor: stableIdFor(file, node), anchorKind: 'loop',
      };
      for (const child of node.namedChildren) visit(child, loopEnv);
      return;
    }
    if (type === 'statements') {
      const blockEnv = { ...env, scope: env.scope.child() };
      for (const child of node.namedChildren) visit(child, blockEnv);
      return;
    }
    if (type === 'switch_entry') {
      const armEnv = {
        ...env, anchor: stableIdFor(file, node), anchorKind: 'branch-arm',
      };
      for (const child of node.namedChildren) visit(child, armEnv);
      return;
    }
    if (type === 'parameter' || type === 'pattern' || type === 'value_binding_pattern'
      || type === 'type_annotation' || type === 'user_type' || type === 'type_identifier'
      || type === 'navigation_suffix' || type === 'call_suffix') {
      // Declarations/types/argument labels are not value reads.
      if (type === 'call_suffix') {
        for (const child of node.namedChildren) visit(child, env);
      }
      return;
    }
    for (const child of node.namedChildren) visit(child, env);
  }

  function processClosure(node, env) {
    const closureId = stableIdFor(file, node);
    const childScope = env.scope.child();
    const closureEnv = {
      ...env, scope: childScope, anchor: closureId, anchorKind: 'closure',
      closureStack: [...env.closureStack, closureId],
    };
    for (const name of lambdaParameterNames(node)) {
      childScope.set(name, { declId: null, depth: closureEnv.closureStack.length, kind: 'closure-param' });
    }
    for (const child of node.namedChildren) visit(child, closureEnv);
  }

  function processFunction(node) {
    const fnId = stableIdFor(file, node);
    const scope = new Scope();
    let parameterIndex = 0;
    for (const child of node.namedChildren) {
      if (child.type !== 'parameter') continue;
      const descriptor = parseParameterNode(child, parameterIndex);
      scope.set(descriptor.name, {
        declId: stableIdFor(file, child), depth: 0, kind: 'parameter',
        callbackParameter: descriptor.typeText?.includes('->') || false,
        typeName: simpleTypeName(descriptor.typeText),
      });
      parameterIndex += 1;
    }
    const body = node.namedChildren.find(child => child.type === 'function_body');
    if (!body) return;
    let owner = node.parent;
    while (owner && !TYPE_DECLARATIONS.has(owner.type)) owner = owner.parent;
    const ownerName = owner ? typeDeclarationName(owner) : null;
    visit(body, {
      scope, anchor: fnId, anchorKind: 'fn', closureStack: [],
      typeProperties: ownerName ? typeMembers.get(ownerName) || null : null,
    });
  }

  // Syntactic member map: properties declared directly on a type (methods and
  // nested functions are excluded). Extensions merge with same-file type names.
  const typeMembers = new Map();
  const typePropertyTypes = new Map();
  const typePropertyCallbacks = new Map();
  const externalTypeMembers = typeMemberIndex?.members || new Map();
  const externalPropertyInfoById = typeMemberIndex?.byPropertyId || new Map();

  function hasType(typeName) {
    return typeMembers.has(typeName) || externalTypeMembers.has(typeName);
  }

  function memberPropertyId(typeName, memberName) {
    const local = typeMembers.get(typeName);
    if (local?.has(memberName)) return local.get(memberName);
    return externalTypeMembers.get(typeName)?.get(memberName)?.id || null;
  }

  function propertyTypeName(propertyId) {
    return typePropertyTypes.get(propertyId)
      || externalPropertyInfoById.get(propertyId)?.typeName || null;
  }

  function propertyIsCallback(propertyId) {
    return Boolean(typePropertyCallbacks.get(propertyId)
      || externalPropertyInfoById.get(propertyId)?.isFunctionType);
  }
  const all = [tree.rootNode];
  for (let index = 0; index < all.length; index += 1) {
    const node = all[index];
    if (node.type === 'property_declaration' || node.type === 'protocol_property_declaration') {
      let owner = node.parent;
      let insideFunction = false;
      while (owner && !TYPE_DECLARATIONS.has(owner.type)) {
        if (FUNCTION_TYPES.has(owner.type)) { insideFunction = true; break; }
        owner = owner.parent;
      }
      const ownerName = owner ? typeDeclarationName(owner) : null;
      if (ownerName && !insideFunction) {
        if (!typeMembers.has(ownerName)) typeMembers.set(ownerName, new Map());
        const names = bindingNames(node);
        const ids = names.map(name => stableIdFor(file, node, names.length > 1 ? `#property:${name}` : ''));
        const memberType = simpleTypeName(propertyAnnotationText(node));
        const isCallbackProperty = propertyAnnotationText(node).includes('->');
        for (let nameIndex = 0; nameIndex < names.length; nameIndex += 1) {
          typeMembers.get(ownerName).set(names[nameIndex], ids[nameIndex]);
          if (memberType) typePropertyTypes.set(ids[nameIndex], memberType);
          if (isCallbackProperty) typePropertyCallbacks.set(ids[nameIndex], true);
        }
      }
    }
    for (const child of node.namedChildren) all.push(child);
  }

  // Start from declarations; value reads outside functions have no local scope
  // and are intentionally not guessed.
  const stack = [tree.rootNode];
  while (stack.length) {
    const node = stack.pop();
    if (FUNCTION_TYPES.has(node.type)) {
      processFunction(node);
      continue;
    }
    for (let index = node.namedChildCount - 1; index >= 0; index -= 1) stack.push(node.namedChild(index));
  }

  return edges;
}
