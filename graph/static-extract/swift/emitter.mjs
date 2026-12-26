/**
 * Full Swift syntax-to-canonical-function-flow emitter.
 *
 * The emitter streams canonical entities/relationships into a graphKoda
 * FunctionFlowDuckdbStage. It deliberately uses only source-backed syntax and
 * a heuristic name/index resolver (no Swift compiler/type checker).
 */
import {
  truncate, positionAt, stableIdFor, locationProps, headerText, normalizeType,
  extractTypeAnnotation, directChild, directChildren, bindingNames, lambdaParameterNames,
  parseParameterNode,
} from './syntax.mjs';
import { propertyDescriptorsFromNode } from './indexer.mjs';
import { classifySwiftSystemPrimitive, receiverRootOf } from './primitiveClassifier.mjs';

export const SWIFT_SOURCE = 'semantic/functionFlowGraph';
export const SWIFT_LANGUAGE = 'swift';
export const TRAILING_CLOSURE = '<trailing-closure>';

const FN_LABELS = ['Fn', 'Declaration', 'DeveloperDefined', 'ValueDeclaration', 'CallableDeclaration', 'GenericDeclaration'];
const CALL_LABELS = ['Call', 'Op', 'Start', 'ExecutionOccurrence', 'CallSite', 'Operation', 'CallResult', 'CodeEntity', 'SyntaxPart'];
const PARAMETER_LABELS = ['Value', 'ValueSlot', 'Parameter', 'Declaration', 'DeveloperDefined', 'ValueDeclaration', 'CodeEntity', 'SyntaxComposition'];
const BRANCH_LABELS = ['Branch', 'Flow', 'CodeEntity', 'SyntaxPart'];
const LOOP_LABELS = ['Loop', 'Flow', 'CodeEntity', 'SyntaxPart'];
const PROPERTY_LABELS = ['Field', 'MemberDeclaration', 'PropertyDeclaration', 'Variable', 'Declaration', 'DeveloperDefined', 'CodeEntity', 'SyntaxPart'];
const LOCAL_LABELS = ['LocalBinding', 'Variable', 'Declaration', 'ValueDeclaration', 'CodeEntity', 'SyntaxPart'];
const GLOBAL_LABELS = ['Variable', 'Declaration', 'DeveloperDefined', 'ValueDeclaration', 'CodeEntity', 'SyntaxPart'];
const RETURN_LABELS = ['Return', 'Flow', 'CodeEntity', 'SyntaxPart'];
const THROW_LABELS = ['Throw', 'Flow', 'CodeEntity', 'SyntaxPart'];
const ASSIGNMENT_LABELS = ['Assignment', 'Assign', 'Operation', 'ValueWrite', 'CodeEntity', 'SyntaxPart'];
const CLOSURE_LABELS = ['CallbackFn', 'CallbackImplementation', 'CodeEntity', 'SyntaxPart', 'Value'];
const ENUM_MEMBER_LABELS = ['EnumMember', 'EnumCase', 'MemberDeclaration', 'Declaration', 'DeveloperDefined', 'CodeEntity', 'SyntaxPart'];
const BRANCH_ARM_LABELS = ['BranchArm', 'Flow', 'CodeEntity', 'SyntaxPart'];

class Scope {
  constructor(parent = null) { this.parent = parent; this.values = new Map(); }
  set(name, binding) { if (name) this.values.set(name, binding); }
  get(name) {
    for (let current = this; current; current = current.parent) {
      if (current.values.has(name)) return current.values.get(name);
    }
    return null;
  }
  child() { return new Scope(this); }
}

function uniqBy(items, key) {
  const seen = new Set();
  const result = [];
  for (const item of items) {
    const value = key(item);
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(item);
  }
  return result;
}

function trailingLabels(node) {
  const suffix = node.namedChildren.find(child => child.type === 'call_suffix');
  if (!suffix) return [];
  const labels = [];
  for (const child of suffix.namedChildren) {
    if (child.type === 'value_arguments') {
      for (const arg of child.namedChildren) {
        if (arg.type !== 'value_argument') continue;
        const label = arg.childForFieldName('name')?.text?.trim() || null;
        labels.push(label);
      }
    } else if (child.type === 'lambda_literal') {
      labels.push(TRAILING_CLOSURE);
    }
  }
  return labels;
}

function callArgumentLabels(node) {
  const suffix = node.namedChildren.find(child => child.type === 'call_suffix');
  const labels = [];
  if (!suffix) return labels;
  for (const child of suffix.namedChildren) {
    if (child.type === 'value_arguments') {
      for (const arg of child.namedChildren) {
        if (arg.type !== 'value_argument') continue;
        const label = arg.childForFieldName('name')?.text?.trim() || null;
        labels.push(label);
      }
    } else if (child.type === 'lambda_literal') {
      labels.push(TRAILING_CLOSURE);
    }
  }
  return labels;
}

function callableAcceptsLabels(descriptor, labels) {
  const params = descriptor.params;
  if (labels.length > params.length) return false;
  for (let i = 0; i < labels.length; i += 1) {
    const actual = labels[i];
    const param = params[i];
    const expected = param.externalName === '_' ? '_' : param.externalName;
    if (actual === TRAILING_CLOSURE) {
      // Trailing closures omit the external label. Prefer closure-typed
      // parameters when both an overload and a non-closure option exist.
      if (!param.variadic && !param.hasDefault && !/->|\bFunction\b/.test(param.typeText)) {
        // Some closures are typealiased (e.g. Handler); allow those too.
      }
    } else if ((actual ?? '_') !== expected) {
      return false;
    }
  }
  for (let i = labels.length; i < params.length; i += 1) {
    if (!params[i].hasDefault && !params[i].variadic) return false;
  }
  return true;
}

function memberFromNavigation(node) {
  const suffix = node.childForFieldName('suffix') ?? node.namedChildren[node.namedChildCount - 1];
  const target = node.childForFieldName('target') ?? node.namedChildren[0];
  if (!suffix || !target || suffix === target) return { target: null, member: null };
  let member = suffix.childForFieldName('suffix')?.text;
  if (!member) {
    const named = suffix.namedChildren.find(child => child.type === 'simple_identifier' || child.type === 'type_identifier');
    member = named?.text;
  }
  if (!member) {
    const match = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(suffix.text);
    member = match ? match[1] : null;
  }
  return { target, member };
}

function firstNonSuffixChild(node) {
  for (let i = 0; i < node.namedChildCount; i += 1) {
    const child = node.namedChild(i);
    if (child.type !== 'call_suffix') return child;
  }
  return null;
}

function looksLikeBool(value) { return value === 'true' || value === 'false'; }

function unwrapAssignable(node) {
  let current = node;
  while (current && ['directly_assignable_expression', 'parenthesized_expression'].includes(current.type)
    && current.namedChildCount === 1) {
    current = current.namedChild(0);
  }
  return current;
}

export class SwiftGraphEmitter {
  constructor({ index, stage = null, sourceRoot, provenance = null }) {
    this.index = index;
    this.stage = stage;
    this.sourceRoot = sourceRoot;
    this.provenance = provenance;
    this.stats = {
      nodes: 0, relationships: 0, nodesByKind: {}, relationshipsByType: {},
      calls: 0, callResolution: { resolved: 0, constructor: 0, ambiguous: 0, unresolved: 0 },
      callResolutionReasons: {}, resolvedCallTargetsInFile: 0,
      unresolvedCallNames: {},
      systemPrimitiveCalls: 0, systemPrimitiveFamilies: {}, systemPrimitiveEvidence: {},
    };
    this._typeScoreCache = new Map();
  }

  addNode(id, labels, kind, props) {
    const cleanLabels = [...new Set(labels)];
    const fullProps = {
      source: SWIFT_SOURCE,
      language: SWIFT_LANGUAGE,
      swiftKind: kind,
      ...props,
    };
    this.stage?.addEntity('swift', { stableId: id, labels: cleanLabels, props: fullProps });
    this.stats.nodes += 1;
    this.stats.nodesByKind[kind] = (this.stats.nodesByKind[kind] ?? 0) + 1;
  }

  addEdge(type, fromId, toId, props = {}) {
    if (!fromId || !toId) return;
    this.stage?.addRelationship('swift', { fromId, toId, type, props: { source: SWIFT_SOURCE, language: SWIFT_LANGUAGE, ...props } });
    this.stats.relationships += 1;
    this.stats.relationshipsByType[type] = (this.stats.relationshipsByType[type] ?? 0) + 1;
  }

  moduleScore(candidateModule, ctx, preferredModule = null) {
    let score = 0;
    if (candidateModule === ctx.module) score += 100;
    if (preferredModule && candidateModule === preferredModule) score += 80;
    if (ctx.imports.has(candidateModule)) score += 25;
    return score;
  }

  chooseTypeDecl(typeName, ctx, preferredModule = null) {
    const base = normalizeType(typeName).base;
    if (!base) return { info: null, ambiguous: false, candidates: [] };
    const all = this.index.typesByName.get(base) ?? [];
    if (all.length === 0) return { info: null, ambiguous: false, candidates: [] };
    const nominal = all.filter(item => !item.isExtension);
    const pool = nominal.length > 0 ? nominal : all;
    const enclosingNames = new Set();
    let currentType = ctx.enclosingType;
    const visitedTypes = new Set();
    while (currentType && !visitedTypes.has(currentType.id)) {
      visitedTypes.add(currentType.id);
      enclosingNames.add(currentType.name);
      if (currentType.parentTypeId) {
        currentType = this.index.typesById.get(currentType.parentTypeId) ?? null;
      } else if (currentType.parentTypeName) {
        currentType = (this.index.typesByName.get(currentType.parentTypeName) ?? [])
          .find(type => type.module === currentType.module && !type.isExtension) ?? null;
      } else {
        currentType = null;
      }
    }
    const scored = pool.map(info => {
      let scopeBonus = 0;
      if (info.parentTypeName) {
        if (enclosingNames.has(info.parentTypeName)) scopeBonus += 90;
        else scopeBonus -= 18;
      } else {
        scopeBonus += 18;
      }
      return {
        info,
        score: this.moduleScore(info.module, ctx, preferredModule)
          + (info.file === ctx.file ? 30 : 0)
          + scopeBonus
          + (info.isExtension ? -50 : 0),
      };
    }).sort((a, b) => b.score - a.score || a.info.id.localeCompare(b.info.id));
    const best = scored[0];
    const ambiguous = scored.length > 1 && scored[1].score === best.score && scored[1].info.id !== best.info.id;
    return { info: best.info, ambiguous, candidates: scored.map(item => item.info.id) };
  }

  typeHierarchy(typeName, ctx, preferredModule = null) {
    const start = normalizeType(typeName).base;
    if (!start) return [];
    const queue = [{ name: start, depth: 0 }];
    const seen = new Set();
    const result = [];
    while (queue.length > 0) {
      const current = queue.shift();
      if (seen.has(current.name) || seen.size >= 24) continue;
      seen.add(current.name);
      result.push(current);
      const chosen = this.chooseTypeDecl(current.name, ctx, preferredModule);
      const nominal = (this.index.typesByName.get(current.name) ?? []).filter(item => !item.isExtension);
      const sources = chosen.info && !chosen.info.isExtension ? [chosen.info]
        : (nominal.length === 1 ? nominal : []);
      for (const info of sources) {
        for (const inherited of info.inherits ?? []) {
          const base = normalizeType(inherited.base || inherited.raw).base;
          if (base && !seen.has(base)) queue.push({ name: base, depth: current.depth + 1 });
        }
      }
    }
    return result;
  }

  resolveAlias(typeName, ctx) {
    let base = normalizeType(typeName).base;
    for (let i = 0; i < 4 && base; i += 1) {
      let found = null;
      for (const owner of [ctx.enclosingType?.name, '<global>']) {
        const candidate = owner ? this.index.aliases.get(owner)?.get(base) : null;
        if (candidate?.base) { found = candidate.base; break; }
      }
      if (!found || found === base) break;
      base = found;
    }
    return base;
  }

  lookupProperty(receiverTypeName, memberName, ctx) {
    const hierarchy = this.typeHierarchy(receiverTypeName, ctx);
    const candidates = [];
    for (const entry of hierarchy) {
      const byName = this.index.propertiesByOwner.get(entry.name);
      const descriptors = byName?.get(memberName);
      if (!descriptors) continue;
      for (const descriptor of descriptors) {
        candidates.push({ descriptor, score: this.moduleScore(descriptor.module, ctx) - entry.depth * 8 + (entry.name === receiverTypeName ? 3 : 0) });
      }
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.score - a.score || a.descriptor.id.localeCompare(b.descriptor.id));
    return candidates[0].descriptor;
  }

  lookupMemberCallables(receiverTypeName, memberName, ctx, isTypeReceiver = false) {
    const hierarchy = this.typeHierarchy(receiverTypeName, ctx);
    const candidates = [];
    for (const entry of hierarchy) {
      const list = this.index.callablesByOwner.get(entry.name) ?? [];
      for (const descriptor of list) {
        if (descriptor.name !== memberName) continue;
        if (isTypeReceiver) {
          if (!descriptor.isStatic && descriptor.callableKind !== 'init') continue;
        } else if (descriptor.isStatic) {
          continue;
        }
        let score = this.moduleScore(descriptor.module, ctx) - entry.depth * 8;
        if (entry.name === receiverTypeName) score += 5;
        candidates.push({ descriptor, score });
      }
    }
    return candidates;
  }

  chooseCandidate(candidates, labels, ctx) {
    const matched = candidates.filter(item => callableAcceptsLabels(item.descriptor, labels));
    if (matched.length === 0) return { status: 'none' };
    matched.sort((a, b) => b.score - a.score || a.descriptor.id.localeCompare(b.descriptor.id));
    const topScore = matched[0].score;
    const top = matched.filter(item => item.score === topScore);
    if (top.length === 1) {
      return {
        status: 'resolved', target: top[0].descriptor,
        candidates: matched.map(item => item.descriptor.id),
      };
    }
    return {
      status: 'ambiguous', reason: 'multiple-candidates-same-score',
      candidates: top.map(item => item.descriptor.id),
    };
  }

  _unresolved(reason, labels, candidates = []) {
    return { status: 'unresolved', reason, labels, targets: [], candidates };
  }

  resolveCall(node, ctx) {
    if (ctx.callCache.has(node.id)) return ctx.callCache.get(node.id);
    const labels = callArgumentLabels(node);
    const callee = firstNonSuffixChild(node);
    if (!callee) {
      const result = this._unresolved('no-callee-expression', labels);
      ctx.callCache.set(node.id, result);
      return result;
    }
    let result;
    if (callee.type === 'navigation_expression') {
      const { target, member } = memberFromNavigation(callee);
      if (!target || !member || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(member)) {
        result = this._unresolved('unsupported-member-callee', labels);
      } else {
        const receiver = this.inferExpressionType(target, ctx);
        if (!receiver?.base) {
          result = this._unresolved('receiver-type-unknown', labels);
        } else if (member === 'init' && receiver.isType) {
          const candidates = this.lookupMemberCallables(receiver.base, 'init', ctx, true);
          const chosen = this.chooseCandidate(candidates, labels, ctx);
          const typeResolution = this.chooseTypeDecl(receiver.base, ctx);
          const typeTarget = typeResolution.info;
          if (chosen.status === 'resolved') {
            result = {
              status: 'resolved', kind: 'constructor', target: chosen.target,
              typeTarget, targets: [chosen.target], candidates: chosen.candidates, labels,
            };
          } else if (typeTarget && !typeResolution.ambiguous) {
            result = {
              status: 'constructor', reason: 'constructor-type-only',
              typeTarget, targets: [], candidates: chosen.candidates ?? [], labels,
            };
          } else {
            result = this._unresolved(chosen.reason === 'multiple-candidates-same-score' ? chosen.reason : 'constructor-target-unknown', labels, chosen.candidates ?? []);
          }
        } else {
          const candidates = this.lookupMemberCallables(receiver.base, member, ctx, Boolean(receiver.isType));
          const chosen = this.chooseCandidate(candidates, labels, ctx);
          if (chosen.status === 'resolved') {
            result = {
              status: 'resolved', kind: receiver.isType ? 'static-method' : 'member-method',
              target: chosen.target, targets: [chosen.target], candidates: chosen.candidates, labels,
              receiverType: receiver.base,
            };
          } else if (chosen.status === 'ambiguous') {
            result = {
              status: 'ambiguous', reason: chosen.reason, targets: [], candidates: chosen.candidates,
              labels, receiverType: receiver.base,
            };
          } else {
            const reason = candidates.length > 0 ? 'no-overload-matched-labels-or-arity'
              : (receiver.isType ? 'static-member-not-found-in-index' : 'member-not-found-in-index');
            result = this._unresolved(reason, labels, candidates.map(item => item.descriptor.id));
          }
        }
      }
    } else if (callee.type === 'simple_identifier') {
      const name = callee.text;
      // Constructor / enum-case call spelled as a bare type name.
      if (this.index.typeNames.has(name)) {
        const typeResolution = this.chooseTypeDecl(name, ctx);
        const typeTarget = typeResolution.info;
        const candidates = this.lookupMemberCallables(name, 'init', ctx, true);
        const chosen = this.chooseCandidate(candidates, labels, ctx);
        if (typeTarget && !typeResolution.ambiguous) {
          if (chosen.status === 'resolved') {
            result = {
              status: 'resolved', kind: 'constructor', target: chosen.target,
              typeTarget, targets: [chosen.target], candidates: chosen.candidates, labels,
            };
          } else {
            result = {
              status: 'constructor', reason: 'constructor-type-only',
              typeTarget, targets: [], candidates: chosen.candidates ?? [], labels,
            };
          }
        } else if (typeResolution.ambiguous) {
          result = { status: 'ambiguous', reason: 'ambiguous-type-name', targets: [], candidates: typeResolution.candidates, labels };
        } else {
          result = this._unresolved('constructor-type-not-indexed', labels);
        }
      } else {
        const candidates = [];
        if (ctx.enclosingFnId) {
          for (const descriptor of this.index.localCallablesByParent.get(ctx.enclosingFnId) ?? []) {
            if (descriptor.name === name) candidates.push({ descriptor, score: 160 });
          }
        }
        if (ctx.enclosingType?.name) {
          for (const entry of this.typeHierarchy(ctx.enclosingType.name, ctx)) {
            for (const descriptor of this.index.callablesByOwner.get(entry.name) ?? []) {
              if (descriptor.name === name) candidates.push({ descriptor, score: 130 - entry.depth * 8 + this.moduleScore(descriptor.module, ctx) });
            }
          }
        }
        for (const descriptor of this.index.callablesByName.get(name) ?? []) {
          if (descriptor.ownerType !== null || descriptor.isLocalFunction) continue;
          candidates.push({ descriptor, score: 50 + this.moduleScore(descriptor.module, ctx) });
        }
        const chosen = this.chooseCandidate(uniqBy(candidates, item => item.descriptor.id), labels, ctx);
        if (chosen.status === 'resolved') {
          result = { status: 'resolved', kind: 'function', target: chosen.target, targets: [chosen.target], candidates: chosen.candidates, labels };
        } else if (chosen.status === 'ambiguous') {
          result = { status: 'ambiguous', reason: chosen.reason, targets: [], candidates: chosen.candidates, labels };
        } else {
          result = this._unresolved(candidates.length > 0 ? 'no-overload-matched-labels-or-arity' : 'not-in-index', labels, candidates.map(item => item.descriptor.id));
        }
      }
    } else if (callee.type === 'self_expression' || callee.type === 'super_expression') {
      result = this._unresolved('callable-value-call-not-modelled', labels);
    } else {
      result = this._unresolved('unsupported-callee-expression', labels);
    }
    ctx.callCache.set(node.id, result);
    return result;
  }

  inferExpressionType(node, ctx) {
    if (!node) return null;
    if (ctx.typeCache.has(node.id)) return ctx.typeCache.get(node.id);
    // Seed with null to cut potential recursion through malformed syntax.
    ctx.typeCache.set(node.id, null);
    let result = null;
    const type = node.type;
    if (type === 'simple_identifier') {
      const name = node.text;
      if (name === 'self' || name === 'Self') {
        if (ctx.enclosingType?.name) result = { base: ctx.enclosingType.name, isType: name === 'Self', declId: ctx.enclosingType.id, module: ctx.enclosingType.module };
      } else {
        const binding = ctx.scope.get(name);
        if (binding?.typeBase) result = { base: binding.typeBase, isType: false, declId: binding.declId ?? null, binding };
        else if (this.index.typeNames.has(name)) result = { base: name, isType: true, declId: this.chooseTypeDecl(name, ctx).info?.id ?? null, module: this.chooseTypeDecl(name, ctx).info?.module ?? null };
        else if (ctx.enclosingType?.name) {
          const prop = this.lookupProperty(ctx.enclosingType.name, name, ctx);
          if (prop?.type?.base) result = { base: prop.type.base, isType: false, declId: prop.id, module: prop.module };
        }
        if (!result) {
          const globals = this.index.propertiesByGlobalName.get(name) ?? [];
          const global = [...globals].sort((a, b) => this.moduleScore(b.module, ctx) - this.moduleScore(a.module, ctx) || a.id.localeCompare(b.id))[0];
          if (global?.type?.base) result = { base: global.type.base, isType: false, declId: global.id, module: global.module };
        }
      }
    } else if (type === 'self_expression') {
      if (ctx.enclosingType?.name) result = { base: ctx.enclosingType.name, isType: false, declId: ctx.enclosingType.id, module: ctx.enclosingType.module };
    } else if (type === 'super_expression') {
      const inherited = ctx.enclosingType?.inherits?.[0]?.base;
      if (inherited) result = { base: normalizeType(inherited).base, isType: false };
    } else if (type === 'navigation_expression') {
      const { target, member } = memberFromNavigation(node);
      const receiver = this.inferExpressionType(target, ctx);
      if (receiver?.base && member) {
        const prop = this.lookupProperty(receiver.base, member, ctx);
        if (prop?.type?.base) result = { base: prop.type.base, isType: false, declId: prop.id, module: prop.module };
        else if (receiver.isType) {
          const nested = this.chooseTypeDecl(member, ctx, receiver.module);
          if (nested.info && nested.info.parentTypeName === receiver.base) result = { base: nested.info.name, isType: true, declId: nested.info.id, module: nested.info.module };
        }
      }
    } else if (type === 'call_expression') {
      const info = this.resolveCall(node, ctx);
      if (info.typeTarget) result = { base: info.typeTarget.name, isType: false, declId: info.typeTarget.id, module: info.typeTarget.module };
      else if (info.targets?.length) {
        const bases = [...new Set(info.targets.map(target => target.returnType?.base).filter(Boolean))];
        if (bases.length === 1) result = { base: bases[0], isType: false, declId: info.targets[0].id, module: info.targets[0].module };
      }
    } else if (type === 'line_string_literal' || type === 'multi_line_string_literal' || type === 'raw_string_literal' || type === 'interpolated_expression') {
      result = { base: 'String', isType: false };
    } else if (type === 'integer_literal' || type === 'hex_literal' || type === 'bin_literal' || type === 'oct_literal') {
      result = { base: 'Int', isType: false };
    } else if (type === 'real_literal' || type === 'float_literal') {
      result = { base: 'Double', isType: false };
    } else if (type === 'boolean_literal') {
      result = { base: 'Bool', isType: false };
    } else if (type === 'array_literal') {
      result = { base: 'Array', isType: false };
    } else if (type === 'dictionary_literal') {
      result = { base: 'Dictionary', isType: false };
    } else if (type === 'lambda_literal') {
      result = { base: 'Function', isType: false };
    } else if (['try_expression', 'await_expression', 'prefix_expression'].includes(type)) {
      const inner = node.namedChildren[node.namedChildCount - 1];
      if (inner && inner.type !== node.type) result = this.inferExpressionType(inner, ctx);
    } else if (type === 'as_expression' || type === 'check_expression') {
      const candidates = node.namedChildren.filter(child => child.type !== 'as_operator' && child.type !== 'is_operator');
      const inner = candidates[0];
      if (inner) result = this.inferExpressionType(inner, ctx);
    } else if (type === 'ternary_expression') {
      const parts = node.namedChildren;
      if (parts.length >= 2) result = this.inferExpressionType(parts[1], ctx) ?? this.inferExpressionType(parts[0], ctx);
    } else if (type === 'constructor_expression') {
      const typeNode = node.childForFieldName('type') ?? node.namedChildren.find(child => /type/.test(child.type));
      if (typeNode) {
        const base = normalizeType(typeNode.text).base;
        if (base) result = { base, isType: false };
      }
    }
    ctx.typeCache.set(node.id, result);
    return result;
  }

  emitTypeDeclaration(node, ctx, nearestEmittedId) {
    const file = ctx.file;
    const id = stableIdFor(file, node);
    const info = this.index.typesById.get(id);
    if (!info) {
      this.visitChildren(node, ctx, nearestEmittedId);
      return;
    }
    const kind = info.kind;
    let labels;
    if (kind === 'extension') labels = ['ExtensionDeclaration', 'Declaration', 'DeveloperDefined', 'CodeEntity', 'SyntaxPart'];
    else if (kind === 'class') labels = ['TypeDeclaration', 'Class', 'Declaration', 'DeveloperDefined'];
    else if (kind === 'struct') labels = ['TypeDeclaration', 'Struct', 'Declaration', 'DeveloperDefined'];
    else if (kind === 'enum') labels = ['TypeDeclaration', 'EnumDeclaration', 'Enum', 'Declaration', 'DeveloperDefined'];
    else if (kind === 'protocol') labels = ['TypeDeclaration', 'InterfaceDeclaration', 'Protocol', 'Declaration', 'DeveloperDefined'];
    else labels = ['TypeDeclaration', 'ActorDeclaration', 'Actor', 'Declaration', 'DeveloperDefined'];
    if (ctx.enclosingTypeNodeId) labels.push('MemberDeclaration');
    const props = {
      ...locationProps(file, node),
      name: info.name, label: info.name, qualifiedName: info.qualifiedName,
      declarationKind: kind, syntaxKind: node.type,
      typeKind: kind,
      inherits: info.inherits?.map(item => item.raw) ?? [],
      inheritsNormalized: info.inherits?.map(item => item.base).filter(Boolean) ?? [],
      typeParameterNames: info.typeParameterNames ?? [],
      modifiers: info.modifiers, accessLevel: info.modifiers ? (/\bopen\b/.test(info.modifiers) ? 'open' : /\bpublic\b/.test(info.modifiers) ? 'public' : /\bprivate\b/.test(info.modifiers) ? 'private' : /\bfileprivate\b/.test(info.modifiers) ? 'fileprivate' : /\binternal\b/.test(info.modifiers) ? 'internal' : 'internal') : 'internal',
      syntax: info.signature,
      signature: info.signature,
      annotationKind: 'Type',
      canonical: true,
      sourceCoverage: 'syntax-extracted',
      swiftDeclarationId: info.id,
      isExtension: info.isExtension,
    };
    if (ctx.enclosingFnId) props.parentFnStableId = ctx.enclosingFnId;
    this.addNode(id, labels, kind === 'extension' ? 'Extension' : 'Type', props);
    if (nearestEmittedId) this.addEdge('AST_CHILD', nearestEmittedId, id);
    if (ctx.enclosingTypeNodeId) this.addEdge('HAS_MEMBER', ctx.enclosingTypeNodeId, id, { memberKind: kind });
    // Extension targets are the extended nominal type itself (`Foo` in
    // `extension Foo`), not entries of its conformance list.
    if (kind === 'extension') {
      const targetType = this.chooseTypeDecl(info.name, ctx);
      if (targetType.info && targetType.info.id !== id) {
        this.addEdge('EXTENDS', id, targetType.info.id, {
          relation: 'extension-target', inheritedType: info.name, resolvedBy: 'name-and-module-score',
        });
      }
    }
    // Inheritance / conformance links for nominal declarations and extension
    // conformance clauses.
    for (const inherited of info.inherits ?? []) {
      const resolved = this.chooseTypeDecl(inherited.base, ctx);
      if (resolved.info) {
        this.addEdge('EXTENDS', id, resolved.info.id, {
          relation: kind === 'extension' ? 'extension-conformance' : 'inheritance-or-conformance',
          inheritedType: inherited.raw, resolvedBy: 'name-and-module-score',
        });
      }
    }
    const childScope = new Scope(ctx.scope);
    const childCtx = {
      ...ctx,
      enclosingType: info,
      enclosingTypeNodeId: id,
      enclosingFnId: null,
      enclosingCallable: null,
      parentFnStableId: null,
      scope: childScope,
      nearestClosureId: null,
    };
    this.visitChildren(node, childCtx, id);
  }

  emitCallable(node, ctx, nearestEmittedId) {
    const file = ctx.file;
    const id = stableIdFor(file, node);
    const desc = this.index.callablesById.get(id);
    if (!desc) {
      this.visitChildren(node, ctx, nearestEmittedId);
      return;
    }
    let labels = [...FN_LABELS];
    if (desc.hasBody) labels.push('FunctionImplementation');
    else if (desc.isProtocolRequirement) labels.push('ProtocolRequirement');
    if (desc.ownerType) labels.push('Method', 'MemberDeclaration');
    if (desc.callableKind === 'init') labels.push('Constructor');
    if (desc.callableKind === 'deinit') labels.push('Deinitializer');
    if (desc.callableKind === 'subscript') labels.push('Subscript');
    const props = {
      ...locationProps(file, node),
      name: desc.name, label: desc.name,
      qualifiedName: desc.ownerType ? `${desc.ownerType}.${desc.name}` : desc.name,
      ownerType: desc.ownerType, ownerTypeStableId: desc.ownerTypeId,
      callableKind: desc.callableKind,
      declarationKind: desc.callableKind === 'function' ? 'FunctionDeclaration' : desc.syntaxKind,
      syntaxKind: desc.syntaxKind,
      modifiers: desc.modifiers,
      accessLevel: desc.accessLevel,
      isStatic: desc.isStatic, isAsync: desc.isAsync, isThrowing: desc.isThrowing,
      isGeneric: desc.isGeneric, isProtocolRequirement: desc.isProtocolRequirement,
      returnType: desc.returnTypeText, returnTypeBase: desc.returnType?.base ?? null,
      typeParameterNames: desc.typeParameterNames ?? [],
      signature: desc.signature,
      syntax: desc.signature,
      annotationKind: 'Callable', canonical: true, sourceCoverage: 'syntax-extracted',
      hasBody: desc.hasBody,
    };
    if (desc.parentCallableId) props.parentFnStableId = desc.parentCallableId;
    this.addNode(id, labels, 'Function', props);
    if (nearestEmittedId) this.addEdge('AST_CHILD', nearestEmittedId, id);
    if (ctx.enclosingTypeNodeId && !desc.isLocalFunction) {
      this.addEdge('HAS_MEMBER', ctx.enclosingTypeNodeId, id, { memberKind: desc.callableKind });
    }
    if (desc.parentCallableId) this.addEdge('ENCLOSED_BY', id, desc.parentCallableId, { relation: 'nested-function' });
    if (desc.returnType?.base) {
      const returnTypeInfo = this.chooseTypeDecl(desc.returnType.base, ctx);
      if (returnTypeInfo.info && !returnTypeInfo.ambiguous) {
        this.addEdge('TYPED_AS', id, returnTypeInfo.info.id, { role: 'return-type', typeText: desc.returnTypeText });
      }
    }
    const fnScope = new Scope(ctx.scope);
    let paramIndex = 0;
    const paramIds = [];
    for (let i = 0; i < node.namedChildCount; i += 1) {
      const child = node.namedChild(i);
      if (child.type !== 'parameter') continue;
      const paramDesc = desc.params[paramIndex] ?? parseParameterNode(child, paramIndex);
      const paramId = stableIdFor(file, child);
      paramIds.push(paramId);
      this.emitParameter(child, paramDesc, desc, id, paramId, ctx);
      fnScope.set(paramDesc.name, { typeBase: paramDesc.normalizedType.base, declId: paramId, kind: 'param' });
      paramIndex += 1;
    }
    const fnCtx = {
      ...ctx,
      enclosingFnId: id,
      enclosingCallable: desc,
      enclosingType: ctx.enclosingType,
      enclosingTypeNodeId: ctx.enclosingTypeNodeId,
      scope: fnScope,
      nearestClosureId: null,
      parentFnStableId: id,
    };
    // Visit body/body-like children; parameters were emitted above. Default
    // argument expressions inside parameter nodes are still traversed so calls
    // in default values remain visible to the graph.
    for (let i = 0; i < node.namedChildCount; i += 1) {
      const child = node.namedChild(i);
      if (child.type === 'parameter') {
        const parameterId = stableIdFor(file, child);
        this.visitChildren(child, fnCtx, parameterId);
        continue;
      }
      this.visitNode(child, fnCtx, id);
    }
  }

  emitParameter(node, desc, ownerDesc, ownerId, id, ctx) {
    const file = ctx.file;
    const props = {
      ...locationProps(file, node),
      name: desc.name, label: desc.name, parameterName: desc.name,
      externalName: desc.externalName,
      typeText: desc.typeText, typeBase: desc.normalizedType.base,
      hasDefault: desc.hasDefault, variadic: desc.variadic, index: desc.index,
      ownerCallableStableId: ownerId,
      parentFnStableId: ownerId,
      syntax: desc.syntax, syntaxKind: node.type,
      annotationKind: 'Parameter', canonical: true, sourceCoverage: 'syntax-extracted',
    };
    this.addNode(id, PARAMETER_LABELS, 'Parameter', props);
    this.addEdge('HAS_PARAMETER', ownerId, id, { index: desc.index });
    // AST_CHILD is emitted by the caller loop's nearest parent (Fn).
    this.addEdge('AST_CHILD', ownerId, id, { role: 'parameter' });
    if (desc.normalizedType.base) {
      const resolved = this.chooseTypeDecl(desc.normalizedType.base, ctx);
      if (resolved.info && !resolved.ambiguous) {
        this.addEdge('TYPED_AS', id, resolved.info.id, { role: 'parameter-type', typeText: desc.typeText });
      }
    }
  }

  emitAccessor(accessorNode, accessorKind, prop, ctx, nearestEmittedId, locationNode = null) {
    const file = ctx.file;
    const id = accessorNode ? stableIdFor(file, accessorNode, accessorKind === 'implicit-get' ? '#get' : '') : `${prop.id}#get`;
    const labels = ['Fn', 'Method', 'Accessor', 'Declaration', 'DeveloperDefined', 'FunctionImplementation'];
    if (!ctx.enclosingType) labels.splice(1, 1);
    const props = {
      ...locationProps(file, accessorNode ?? locationNode),
      name: `${prop.name}.${accessorKind}`,
      label: `${prop.name}.${accessorKind}`,
      ownerType: ctx.enclosingType?.name ?? null,
      ownerTypeStableId: ctx.enclosingTypeNodeId ?? null,
      ownerPropertyStableId: prop.id,
      callableKind: 'accessor', accessorKind,
      returnType: accessorKind === 'get' || accessorKind === 'implicit-get' ? prop.typeText : null,
      returnTypeBase: prop.type?.base ?? null,
      signature: truncate((accessorNode?.text ?? '<implicit getter>').slice(0, 500), 500),
      annotationKind: 'Callable', canonical: true, sourceCoverage: 'syntax-extracted',
      synthetic: accessorKind === 'implicit-get',
    };
    this.addNode(id, labels, 'Function', props);
    this.addEdge('AST_CHILD', nearestEmittedId, id, { role: 'accessor' });
    if (ctx.enclosingTypeNodeId) this.addEdge('HAS_MEMBER', ctx.enclosingTypeNodeId, id, { memberKind: 'accessor' });
    const scope = new Scope(ctx.scope);
    if (accessorKind === 'set') {
      const nameNode = accessorNode?.namedChildren.find(child => child.type === 'simple_identifier');
      if (nameNode) scope.set(nameNode.text, { typeBase: prop.type?.base ?? null, kind: 'accessor-param', declId: null });
    }
    const nextCtx = {
      ...ctx,
      scope,
      enclosingFnId: id,
      enclosingCallable: { id, name: `${prop.name}.${accessorKind}`, ownerType: ctx.enclosingType?.name ?? null, isStatic: prop.isStatic, callableKind: 'accessor', params: [], returnType: prop.type ?? null },
      enclosingType: ctx.enclosingType,
      enclosingTypeNodeId: ctx.enclosingTypeNodeId,
      nearestClosureId: null,
      parentFnStableId: id,
    };
    if (accessorNode) {
      // For a getter/setter/clause node, visit its body children (specifier /
      // parameter identifiers are harmless to traverse).
      for (let i = 0; i < accessorNode.namedChildCount; i += 1) {
        this.visitNode(accessorNode.namedChild(i), nextCtx, id);
      }
    }
  }

  emitProperty(node, ctx, nearestEmittedId) {
    const file = ctx.file;
    const isLocal = Boolean(ctx.enclosingFnId);
    const descriptorScope = { typeInfo: ctx.enclosingType ? { name: ctx.enclosingType.name, id: ctx.enclosingTypeNodeId } : null, callableId: ctx.enclosingFnId ?? null };
    let descriptors = propertyDescriptorsFromNode(node, descriptorScope, file, ctx.module);
    if (descriptors.length === 0) {
      this.visitChildren(node, ctx, nearestEmittedId);
      return;
    }
    const primary = descriptors[0];
    const valueNode = node.childForFieldName('value');
    let inferredType = primary.type?.base || null;
    let inferredIsType = false;
    if (!inferredType && valueNode) {
      const inferred = this.inferExpressionType(valueNode, ctx);
      if (inferred?.base) { inferredType = inferred.base; inferredIsType = inferred.isType; }
    }
    for (const descriptor of descriptors) {
      let labels = isLocal ? [...LOCAL_LABELS] : (ctx.enclosingTypeNodeId ? [...PROPERTY_LABELS] : [...GLOBAL_LABELS]);
      if (node.type === 'protocol_property_declaration' || descriptor.ownerType && descriptor.isLocal === false && /protocol/.test(descriptor.modifiers)) {
        // keep generic labels; protocol requirement marker comes below
      }
      const props = {
        ...locationProps(file, node),
        name: descriptor.name, label: descriptor.name,
        qualifiedName: descriptor.ownerType ? `${descriptor.ownerType}.${descriptor.name}` : descriptor.name,
        ownerType: descriptor.ownerType ?? null,
        ownerTypeStableId: descriptor.ownerTypeId ?? null,
        typeText: descriptor.typeText,
        typeBase: descriptor.type?.base ?? null,
        declaredTypeBase: descriptor.type?.base ?? null,
        inferredTypeBase: inferredType,
        declarationKeyword: descriptor.declarationKeyword,
        modifiers: descriptor.modifiers,
        accessLevel: descriptor.accessLevel,
        isStatic: descriptor.isStatic, isComputed: descriptor.isComputed,
        isLocal,
        syntax: descriptor.signature, syntaxKind: node.type,
        canonical: true, sourceCoverage: 'syntax-extracted',
        annotationKind: 'Property',
        propertyRole: isLocal ? 'local-binding' : descriptor.ownerType ? 'member-property' : 'global-variable',
      };
      if (isLocal) props.parentFnStableId = ctx.enclosingFnId;
      this.addNode(descriptor.id, labels, isLocal ? 'LocalBinding' : 'Property', props);
      this.addEdge('AST_CHILD', nearestEmittedId, descriptor.id, { role: isLocal ? 'local-binding' : 'property' });
      if (!isLocal && ctx.enclosingTypeNodeId) this.addEdge('HAS_MEMBER', ctx.enclosingTypeNodeId, descriptor.id, { memberKind: 'property' });
      if (descriptor.type?.base) {
        const resolved = this.chooseTypeDecl(descriptor.type.base, ctx);
        if (resolved.info && !resolved.ambiguous) this.addEdge('TYPED_AS', descriptor.id, resolved.info.id, { role: 'declared-type', typeText: descriptor.typeText });
      } else if (inferredType && inferredIsType) {
        const resolved = this.chooseTypeDecl(inferredType, ctx);
        if (resolved.info && !resolved.ambiguous) this.addEdge('TYPED_AS', descriptor.id, resolved.info.id, { role: 'inferred-constructor-type' });
      }
    }
    // Bind names after inferring the initializer type (the initializer normally
    // cannot refer to the binding it introduces).
    for (const descriptor of descriptors) {
      ctx.scope.set(descriptor.name, {
        typeBase: descriptor.type?.base || (inferredType ?? null),
        declId: descriptor.id, kind: isLocal ? 'local' : 'property',
      });
    }
    const primaryId = descriptors[0].id;
    const computed = directChild(node, 'computed_property');
    const observers = directChild(node, 'willset_didset_block');
    for (let i = 0; i < node.namedChildCount; i += 1) {
      const child = node.namedChild(i);
      if (child === computed || child === observers) continue;
      if (child.type === 'value_binding_pattern' || child.type === 'pattern') continue;
      this.visitNode(child, ctx, primaryId);
    }
    const propForAccessor = { ...descriptors[0], type: { base: descriptors[0].type?.base || inferredType || null, text: descriptors[0].typeText || inferredType || '' }, typeText: descriptors[0].typeText || inferredType || '' };
    if (computed) {
      // Explicit accessors: get, set, _modify (coroutine accessor), _read.
      const explicitAccessors = computed.namedChildren.filter(child => child.type.startsWith('computed_') && child.type !== 'computed_property');
      if (explicitAccessors.length > 0) {
        const accessorNames = { computed_getter: 'get', computed_setter: 'set', computed_modify: 'modify', computed_read: 'read' };
        for (const accessor of explicitAccessors) {
          const accessorKind = accessorNames[accessor.type] || accessor.type.replace(/^computed_/, '');
          this.emitAccessor(accessor, accessorKind, propForAccessor, ctx, primaryId);
        }
      } else {
        // Implicit getter: "{ compute() }".
        const syntheticId = `${primaryId}#get`;
        this.emitAccessor(null, 'implicit-get', propForAccessor, ctx, primaryId, computed);
        const impCtx = { ...ctx, scope: new Scope(ctx.scope), enclosingFnId: syntheticId,
          enclosingCallable: { id: syntheticId, name: `${descriptors[0].name}.get`, ownerType: ctx.enclosingType?.name ?? null, isStatic: descriptors[0].isStatic, callableKind: 'accessor', params: [], returnType: propForAccessor.type },
          parentFnStableId: syntheticId };
        for (const child of computed.namedChildren) this.visitNode(child, impCtx, syntheticId);
      }
    }
    if (observers) {
      for (const child of observers.namedChildren) {
        if (child.type === 'willset_clause') this.emitAccessor(child, 'willSet', propForAccessor, ctx, primaryId);
        else if (child.type === 'didset_clause') this.emitAccessor(child, 'didSet', propForAccessor, ctx, primaryId);
      }
    }
  }

  emitEnumEntry(node, ctx, nearestEmittedId) {
    const file = ctx.file;
    const info = this.index.typesById.get(ctx.enclosingTypeNodeId);
    // Reuse the same text-level parser as the indexer by importing its helper
    // is intentionally avoided here; the node's field exposes the primary name.
    const rawText = node.text.trim().replace(/^case\s+/, '').replace(/;$/, '');
    let depth = 0; let cleaned = '';
    for (const ch of rawText) {
      if ('([{<'.includes(ch)) { depth += 1; continue; }
      if (')]}>'.includes(ch)) { depth -= 1; continue; }
      if (depth === 0) cleaned += ch;
    }
    const cases = [];
    for (let part of cleaned.split(',')) {
      part = part.split('=')[0].trim();
      const m = /^`?([A-Za-z_][A-Za-z0-9_]*)`?$/.exec(part);
      if (m) cases.push(m[1]);
    }
    for (const name of cases) {
      const id = stableIdFor(file, node, cases.length > 1 ? `#case:${name}` : '');
      const props = {
        ...locationProps(file, node), name, label: name, qualifiedName: `${ctx.enclosingType?.name ?? '?'}.${name}`,
        ownerType: ctx.enclosingType?.name ?? null, ownerTypeStableId: ctx.enclosingTypeNodeId,
        declarationKind: 'EnumCase', syntax: truncate(node.text, 700), syntaxKind: node.type,
        canonical: true, sourceCoverage: 'syntax-extracted',
      };
      this.addNode(id, ENUM_MEMBER_LABELS, 'EnumCase', props);
      this.addEdge('AST_CHILD', nearestEmittedId, id);
      if (ctx.enclosingTypeNodeId) this.addEdge('HAS_MEMBER', ctx.enclosingTypeNodeId, id, { memberKind: 'enum-case' });
    }
    this.visitChildren(node, ctx, nearestEmittedId);
  }

  emitTypeAlias(node, ctx, nearestEmittedId) {
    const file = ctx.file;
    const id = stableIdFor(file, node);
    const name = node.childForFieldName('name')?.text || 'typealias';
    const value = node.childForFieldName('value')?.text || '';
    const n = normalizeType(value);
    const props = {
      ...locationProps(file, node), name, label: name,
      ownerType: ctx.enclosingType?.name ?? null, ownerTypeStableId: ctx.enclosingTypeNodeId,
      aliasTargetText: value, aliasTargetBase: n.base,
      declarationKind: 'TypeAliasDeclaration', syntax: truncate(node.text, 1000), syntaxKind: node.type,
      canonical: true, sourceCoverage: 'syntax-extracted',
    };
    this.addNode(id, ['TypeDeclaration', 'TypeAliasDeclaration', 'AliasDeclaration', 'Declaration', 'DeveloperDefined'], 'TypeAlias', props);
    this.addEdge('AST_CHILD', nearestEmittedId, id);
    if (ctx.enclosingTypeNodeId) this.addEdge('HAS_MEMBER', ctx.enclosingTypeNodeId, id, { memberKind: 'typealias' });
    if (n.base) {
      const resolved = this.chooseTypeDecl(n.base, ctx);
      if (resolved.info && !resolved.ambiguous) this.addEdge('ALIASES', id, resolved.info.id, { aliasTargetText: value });
    }
    this.visitChildren(node, ctx, id);
  }

  emitCall(node, ctx, nearestEmittedId) {
    const file = ctx.file;
    const id = stableIdFor(file, node);
    const info = this.resolveCall(node, ctx);
    const calleeNode = firstNonSuffixChild(node);
    let calleeName = '?';
    let receiverText = null;
    if (calleeNode) {
      if (calleeNode.type === 'navigation_expression') {
        const parts = memberFromNavigation(calleeNode);
        calleeName = parts.member || '?';
        receiverText = parts.target?.text ?? null;
      } else if (calleeNode.type === 'simple_identifier') {
        calleeName = calleeNode.text;
      } else {
        calleeName = truncate(calleeNode.text, 160);
      }
    }
    const labels = info.labels ?? callArgumentLabels(node);
    const primitive = classifySwiftSystemPrimitive({
      calleeName,
      receiverTypeBase: info.receiverType ?? null,
      hasResolvedTarget: Boolean(info.target),
      hasWorkspaceTypeTarget: Boolean(info.typeTarget),
      isConstructor: info.kind === 'constructor' || info.status === 'constructor',
    });
    const callLabels = primitive.isSystemPrimitive
      ? [...CALL_LABELS, 'System', 'SystemPrimitive']
      : [...CALL_LABELS];
    const props = {
      ...locationProps(file, node),
      name: calleeName, label: calleeName,
      calleeName, receiverText,
      primitiveName: calleeName === '?' ? '' : calleeName.toLowerCase(),
      receiverRoot: receiverRootOf(receiverText),
      argumentsCount: labels.length,
      // Neo4j cannot store collections containing null. Use an empty label
      // string for positional arguments and mark trailing closures separately.
      argumentLabels: labels.map(value => value === TRAILING_CLOSURE ? '<trailing-closure>' : (value ?? '')),
      trailingClosureCount: labels.filter(value => value === TRAILING_CLOSURE).length,
      resolutionStatus: info.status,
      resolutionKind: info.kind ?? null,
      ...(info.target ? { calleeStableId: info.target.id } : {}),
      ...(info.typeTarget ? { targetTypeStableId: info.typeTarget.id, targetTypeName: info.typeTarget.name } : {}),
      ...(info.receiverType ? { receiverTypeBase: info.receiverType } : {}),
      ...(info.candidates?.length ? { candidateStableIds: info.candidates.slice(0, 16) } : {}),
      ...(info.reason ? { resolutionReason: info.reason } : {}),
      syntax: truncate(node.text, 3000), syntaxKind: node.type,
      parentFnStableId: ctx.enclosingFnId,
      canonical: true, sourceCoverage: 'syntax-extracted',
      annotationKind: 'Call',
      ...(primitive.isSystemPrimitive ? {
        systemPrimitive: true,
        primitiveFamily: primitive.family,
        primitiveEvidence: primitive.evidence,
      } : {}),
    };
    if (ctx.nearestClosureId) props.enclosingClosureStableId = ctx.nearestClosureId;
    this.addNode(id, callLabels, 'Call', props);
    if (ctx.callSites) ctx.callSites.push({
      id, parentFnStableId: ctx.enclosingFnId,
      startLine: props.startLine, startColumn: props.startColumn,
      endLine: props.endLine, endColumn: props.endColumn,
    });
    this.addEdge('AST_CHILD', nearestEmittedId, id);
    if (ctx.enclosingFnId) this.addEdge('ENCLOSED_BY', id, ctx.enclosingFnId);
    if (calleeNode?.type === 'navigation_expression') {
      const { target } = memberFromNavigation(calleeNode);
      if (target?.type === 'call_expression') {
        this.addEdge('RECEIVER_CALL', id, stableIdFor(file, target), {
          basis: 'receiver-call-expression',
        });
      }
    }
    if (info.target) this.addEdge('CALLS', id, info.target.id, {
      resolutionKind: info.kind ?? null,
      calleeName,
      ...(info.typeTarget ? { targetTypeStableId: info.typeTarget.id } : {}),
    });
    if (info.typeTarget) this.addEdge('INSTANTIATES', id, info.typeTarget.id, { via: info.target ? 'init' : 'constructor-call' });
    this.stats.calls += 1;
    if (primitive.isSystemPrimitive) {
      this.stats.systemPrimitiveCalls += 1;
      this.stats.systemPrimitiveFamilies[primitive.family] =
        (this.stats.systemPrimitiveFamilies[primitive.family] ?? 0) + 1;
      this.stats.systemPrimitiveEvidence[primitive.evidence] =
        (this.stats.systemPrimitiveEvidence[primitive.evidence] ?? 0) + 1;
    }
    const status = info.status;
    this.stats.callResolution[status] = (this.stats.callResolution[status] ?? 0) + 1;
    if (status === 'unresolved' || status === 'ambiguous') {
      const reason = info.reason || status;
      this.stats.callResolutionReasons[reason] = (this.stats.callResolutionReasons[reason] ?? 0) + 1;
      this.stats.unresolvedCallNames[calleeName] = (this.stats.unresolvedCallNames[calleeName] ?? 0) + 1;
    }
    if (info.target && info.target.file === file) this.stats.resolvedCallTargetsInFile += 1;
    // Recurse to capture nested calls in receivers/arguments/trailing closures.
    this.visitChildren(node, ctx, id);
  }

  emitBranch(node, kind, ctx, nearestEmittedId) {
    const file = ctx.file;
    const id = stableIdFor(file, node);
    const labels = kind === 'switch_statement' ? [...BRANCH_LABELS, 'Switch'] : [...BRANCH_LABELS];
    const header = headerText(node);
    const props = {
      ...locationProps(file, node), name: kind.replace(/_statement$/, ''), label: kind,
      branchKind: kind, syntax: truncate(header, 1600), syntaxKind: node.type,
      parentFnStableId: ctx.enclosingFnId,
      canonical: true, sourceCoverage: 'syntax-extracted',
      hasElse: kind === 'if_statement' && node.namedChildren.some(child => child.type === 'else'),
    };
    this.addNode(id, labels, 'Branch', props);
    this.addEdge('AST_CHILD', nearestEmittedId, id);
    if (ctx.enclosingFnId) this.addEdge('ENCLOSED_BY', id, ctx.enclosingFnId);
    this.visitChildren(node, ctx, id);
  }

  emitLoop(node, ctx, nearestEmittedId) {
    const file = ctx.file;
    const id = stableIdFor(file, node);
    const kind = node.type;
    const props = {
      ...locationProps(file, node), name: kind.replace(/_statement$/, ''), label: kind,
      loopKind: kind, syntax: truncate(headerText(node), 1600), syntaxKind: node.type,
      parentFnStableId: ctx.enclosingFnId,
      canonical: true, sourceCoverage: 'syntax-extracted',
    };
    this.addNode(id, LOOP_LABELS, 'Loop', props);
    this.addEdge('AST_CHILD', nearestEmittedId, id);
    if (ctx.enclosingFnId) this.addEdge('ENCLOSED_BY', id, ctx.enclosingFnId);
    const loopScope = new Scope(ctx.scope);
    if (kind === 'for_statement') {
      const item = node.childForFieldName('item');
      if (item) {
        const names = [];
        const visit = current => {
          if (current.type === 'simple_identifier') {
            if (current.text !== '_' && !current.text.startsWith('$')) names.push(current.text);
          }
          for (let i = 0; i < current.namedChildCount; i += 1) visit(current.namedChild(i));
        };
        visit(item);
        // Element type inference: if collection has a known [T]/Array<T>
        // binding, bind the loop tuple's first name to T.
        const collection = node.childForFieldName('collection');
        let elemType = null;
        if (collection) {
          const coll = this.inferExpressionType(collection, ctx);
          if (coll?.base) {
            const rawProp = ctx.scope.get(collection.text);
            const descriptor = rawProp ? null : null;
            // The base type loses the element type; look for an explicit
            // variable annotation and read its normalized element.
            const collectionName = collection.type === 'simple_identifier' ? collection.text : null;
            const decl = collectionName ? ctx.scope.get(collectionName) : null;
            if (decl?.typeElement) elemType = decl.typeElement;
          }
        }
        for (const name of names) loopScope.set(name, { typeBase: elemType, kind: 'loop-binding', declId: null });
      }
    }
    const loopCtx = { ...ctx, scope: loopScope };
    this.visitChildren(node, loopCtx, id);
  }

  emitControlTransfer(node, ctx, nearestEmittedId) {
    const file = ctx.file;
    const id = stableIdFor(file, node);
    const firstWord = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(node.text)?.[1] ?? 'control';
    if (!['return', 'throw'].includes(firstWord)) {
      // break/continue/fallthrough still need traversal for nested expressions.
      this.visitChildren(node, ctx, nearestEmittedId);
      return;
    }
    const labels = firstWord === 'return' ? RETURN_LABELS : THROW_LABELS;
    const valueText = truncate(node.text.replace(/^\s*(?:return|throw)\s*/, '').trim(), 1400);
    const props = {
      ...locationProps(file, node), name: firstWord, label: firstWord,
      returnKind: firstWord, valueText,
      hasValue: valueText.length > 0,
      syntax: truncate(node.text, 1600), syntaxKind: node.type,
      parentFnStableId: ctx.enclosingFnId,
      canonical: true, sourceCoverage: 'syntax-extracted',
    };
    this.addNode(id, labels, firstWord === 'return' ? 'Return' : 'Throw', props);
    this.addEdge('AST_CHILD', nearestEmittedId, id);
    if (ctx.enclosingFnId) this.addEdge('ENCLOSED_BY', id, ctx.enclosingFnId);
    this.visitChildren(node, ctx, id);
  }

  emitAssignment(node, ctx, nearestEmittedId) {
    const file = ctx.file;
    const id = stableIdFor(file, node);
    const target = node.childForFieldName('target') ?? node.namedChildren[0];
    const result = node.childForFieldName('result') ?? node.namedChildren[node.namedChildCount - 1];
    const op = node.childForFieldName('operator')?.text || '=';
    const props = {
      ...locationProps(file, node), name: op, label: op,
      operator: op, assignmentKind: op === '=' ? 'assign' : 'compound-assign',
      targetText: truncate(target?.text ?? '', 500),
      valueText: truncate(result?.text ?? '', 900),
      syntax: truncate(node.text, 1600), syntaxKind: node.type,
      parentFnStableId: ctx.enclosingFnId,
      canonical: true, sourceCoverage: 'syntax-extracted',
    };
    this.addNode(id, ASSIGNMENT_LABELS, 'Assignment', props);
    this.addEdge('AST_CHILD', nearestEmittedId, id);
    if (ctx.enclosingFnId) this.addEdge('ENCLOSED_BY', id, ctx.enclosingFnId);
    // Best-effort write target resolution for local bindings, self properties
    // and global properties.
    if (target) {
      const decl = this.resolveAssignableDeclaration(target, ctx);
      if (decl) this.addEdge('WRITES_TO', id, decl.declId, { targetText: truncate(target.text, 300), resolvedBy: decl.resolvedBy });
    }
    this.visitChildren(node, ctx, id);
  }

  resolveAssignableDeclaration(target, ctx) {
    if (!target) return null;
    target = unwrapAssignable(target);
    if (target.type === 'simple_identifier') {
      const binding = ctx.scope.get(target.text);
      if (binding?.declId) return { declId: binding.declId, resolvedBy: 'lexical-binding' };
      return null;
    }
    if (target.type === 'navigation_expression') {
      const { target: base, member } = memberFromNavigation(target);
      if (!base || !member) return null;
      const receiver = this.inferExpressionType(base, ctx);
      if (receiver?.base) {
        const prop = this.lookupProperty(receiver.base, member, ctx);
        if (prop) return { declId: prop.id, resolvedBy: 'member-property-type' };
      }
    }
    return null;
  }

  emitClosure(node, ctx, nearestEmittedId) {
    const file = ctx.file;
    const id = stableIdFor(file, node);
    const names = lambdaParameterNames(node);
    const props = {
      ...locationProps(file, node), name: 'closure', label: 'closure',
      closureKind: 'lambda', parameterNames: names,
      syntax: truncate(node.text, 1600), syntaxKind: node.type,
      parentFnStableId: ctx.enclosingFnId,
      enclosingFnStableId: ctx.enclosingFnId,
      canonical: false, sourceCoverage: 'syntax-extracted',
    };
    this.addNode(id, CLOSURE_LABELS, 'Closure', props);
    this.addEdge('AST_CHILD', nearestEmittedId, id);
    if (ctx.enclosingFnId) this.addEdge('ENCLOSED_BY', id, ctx.enclosingFnId);
    const childScope = new Scope(ctx.scope);
    for (const name of names) childScope.set(name, { typeBase: null, kind: 'closure-param', declId: null });
    const childCtx = { ...ctx, scope: childScope, nearestClosureId: id };
    this.visitChildren(node, childCtx, id);
  }

  emitBranchArm(node, ctx, nearestEmittedId) {
    const file = ctx.file;
    const id = stableIdFor(file, node);
    const header = truncate(node.text.split('\n')[0].slice(0, 500), 500);
    const props = {
      ...locationProps(file, node), name: header, label: header,
      branchArmKind: 'switch-case', syntax: truncate(header, 500), syntaxKind: node.type,
      parentFnStableId: ctx.enclosingFnId,
      canonical: true, sourceCoverage: 'syntax-extracted',
    };
    this.addNode(id, BRANCH_ARM_LABELS, 'BranchArm', props);
    this.addEdge('AST_CHILD', nearestEmittedId, id, { role: 'switch-arm' });
    if (ctx.enclosingFnId) this.addEdge('ENCLOSED_BY', id, ctx.enclosingFnId);
    this.visitChildren(node, ctx, id);
  }

  emitImport(node, ctx, nearestEmittedId) {
    const file = ctx.file;
    const id = stableIdFor(file, node);
    const match = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(node.text.trim());
    const name = match ? match[1] : node.text.trim();
    const props = {
      ...locationProps(file, node), name, label: name,
      importKind: 'import', module: ctx.module,
      syntax: truncate(node.text, 300), syntaxKind: node.type,
      canonical: true, sourceCoverage: 'syntax-extracted',
    };
    this.addNode(id, ['ImportDeclaration', 'ModuleImport', 'Declaration', 'CodeEntity', 'SyntaxPart'], 'Import', props);
    this.addEdge('AST_CHILD', nearestEmittedId, id);
    if (ctx.enclosingFnId) this.addEdge('ENCLOSED_BY', id, ctx.enclosingFnId);
  }

  visitNode(node, ctx, nearestEmittedId) {
    if (!node) return;
    const type = node.type;
    if (type === 'class_declaration' || type === 'protocol_declaration') {
      this.emitTypeDeclaration(node, ctx, nearestEmittedId);
      return;
    }
    if (['function_declaration', 'init_declaration', 'deinit_declaration', 'subscript_declaration', 'protocol_function_declaration'].includes(type)) {
      this.emitCallable(node, ctx, nearestEmittedId);
      return;
    }
    if (type === 'property_declaration' || type === 'protocol_property_declaration') {
      this.emitProperty(node, ctx, nearestEmittedId);
      return;
    }
    if (type === 'enum_entry') { this.emitEnumEntry(node, ctx, nearestEmittedId); return; }
    if (type === 'typealias_declaration') { this.emitTypeAlias(node, ctx, nearestEmittedId); return; }
    if (type === 'call_expression') { this.emitCall(node, ctx, nearestEmittedId); return; }
    if (type === 'if_statement' || type === 'guard_statement' || type === 'switch_statement') {
      this.emitBranch(node, type, ctx, nearestEmittedId); return;
    }
    if (type === 'for_statement' || type === 'while_statement' || type === 'repeat_while_statement') {
      this.emitLoop(node, ctx, nearestEmittedId); return;
    }
    if (type === 'control_transfer_statement') { this.emitControlTransfer(node, ctx, nearestEmittedId); return; }
    if (type === 'assignment') { this.emitAssignment(node, ctx, nearestEmittedId); return; }
    if (type === 'lambda_literal') { this.emitClosure(node, ctx, nearestEmittedId); return; }
    if (type === 'switch_entry') { this.emitBranchArm(node, ctx, nearestEmittedId); return; }
    if (type === 'import_declaration') { this.emitImport(node, ctx, nearestEmittedId); return; }

    if (type === 'statements') {
      const blockCtx = { ...ctx, scope: ctx.scope.child() };
      this.visitChildren(node, blockCtx, nearestEmittedId);
      return;
    }
    // Strip transparent expression wrappers from the AST parent stack so a call
    // inside `try await foo()` is an AST child of its enclosing control node,
    // not of an uninteresting wrapper node.
    this.visitChildren(node, ctx, nearestEmittedId);
  }

  visitChildren(node, ctx, nearestEmittedId) {
    for (let i = 0; i < node.namedChildCount; i += 1) {
      this.visitNode(node.namedChild(i), ctx, nearestEmittedId);
    }
  }

  addLexicalNext(callSites) {
    const byFn = new Map();
    for (const site of callSites) {
      if (!site.parentFnStableId) continue;
      const list = byFn.get(site.parentFnStableId) ?? [];
      list.push(site);
      byFn.set(site.parentFnStableId, list);
    }
    for (const sites of byFn.values()) {
      sites.sort((a, b) =>
        a.startLine - b.startLine || a.startColumn - b.startColumn
        || a.endLine - b.endLine || a.endColumn - b.endColumn
        || a.id.localeCompare(b.id));
      for (let index = 0; index + 1 < sites.length; index += 1) {
        this.addEdge('LEXICAL_NEXT', sites[index].id, sites[index + 1].id, {
          orderBasis: 'start-position', fromIndex: index, toIndex: index + 1,
        });
      }
    }
  }

  processFile(file, source, tree) {
    const fileInfo = this.index.files.get(file) ?? { module: 'Unknown', imports: [] };
    const rootScope = new Scope();
    const ctx = {
      file, source, module: fileInfo.module, imports: new Set(fileInfo.imports ?? []),
      scope: rootScope, enclosingFnId: null, enclosingCallable: null,
      enclosingType: null, enclosingTypeNodeId: null,
      nearestClosureId: null, parentFnStableId: null,
      callCache: new Map(), typeCache: new Map(),
      callSites: [],
    };
    // Import declarations are emitted explicitly; other top-level nodes walk
    // with no nearest emitted AST parent.
    for (let i = 0; i < tree.rootNode.namedChildCount; i += 1) {
      const child = tree.rootNode.namedChild(i);
      this.visitNode(child, ctx, null);
    }
    this.addLexicalNext(ctx.callSites);
  }
}

export function createEmitter(options) {
  return new SwiftGraphEmitter(options);
}
