/**
 * Small, dependency-free Swift syntax helpers shared by the full extractor.
 * Positions follow tree-sitter: zero-based rows/columns; canonical IDs are
 * serialized with one-based lines and zero-based columns like graphKoda's TS ids.
 */

export const SKIP_DIRS = new Set([
  '.git', '.build', '.swiftpm', 'node_modules', 'DerivedData', '.derivedData',
  '.cache', 'build', '__pycache__', 'Carthage',
]);

export function toPosix(value) {
  return value.split('\\').join('/');
}

export function truncate(text, limit = 4000) {
  const value = String(text ?? '');
  return value.length <= limit ? value : `${value.slice(0, limit - 3)}...`;
}

export function positionAt(node, end = false) {
  const pos = end ? node.endPosition : node.startPosition;
  return { line: pos.row + 1, column: pos.column };
}

export function stableIdFor(file, node, suffix = '') {
  const start = positionAt(node);
  const end = positionAt(node, true);
  return `${file}:${start.line}:${start.column}:${end.line}:${end.column}${suffix}`;
}

export function locationProps(file, node) {
  const start = positionAt(node);
  const end = positionAt(node, true);
  return {
    repoRelativePath: file,
    repo_relative_path: file,
    startLine: start.line,
    startColumn: start.column,
    endLine: end.line,
    endColumn: end.column,
    start_line: start.line,
    start_column: start.column,
    end_line: end.line,
    end_column: end.column,
  };
}

export function headerText(node) {
  const text = node.text;
  const brace = text.indexOf('{');
  return truncate((brace >= 0 ? text.slice(0, brace) : text).trim(), 2400);
}

/**
 * Normalize a Swift type spelling to a nominal base useful for heuristic member
 * lookup. This is intentionally not a Swift type system; it extracts the base
 * name, optional element type and drops optionality/attributes/generics.
 */
export function normalizeType(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { text, base: null, element: null, key: null };
  let s = text
    .replace(/@\w+(?:\([^)]*\))?\s*/g, '')
    .trim()
    .replace(/^(?:any|some|inout|borrowing|consuming|sending|isolated|nonisolated|_)\s+/, '')
    .trim();
  while (/[?!]$/.test(s)) s = s.slice(0, -1).trim();
  if (s.includes('->')) return { text, base: 'Function', element: null, key: null };
  if (s.startsWith('(')) return { text, base: 'Tuple', element: null, key: null };
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1);
    let depth = 0;
    let colon = -1;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if ('<([{'.includes(ch)) depth += 1;
      else if ('>)]}'.includes(ch)) depth -= 1;
      else if (ch === ':' && depth === 0) { colon = i; break; }
    }
    if (colon >= 0) {
      const key = normalizeType(inner.slice(0, colon));
      const value = normalizeType(inner.slice(colon + 1));
      return { text, base: 'Dictionary', element: value.base, key: key.base };
    }
    return { text, base: 'Array', element: normalizeType(inner).base, key: null };
  }
  let base = s;
  let generic = null;
  const lt = s.indexOf('<');
  if (lt > 0) {
    base = s.slice(0, lt).trim();
    generic = s.slice(lt + 1, s.lastIndexOf('>')).trim() || null;
  }
  base = base.replace(/^Swift\./, '');
  const parts = base.split('.').map(part => part.trim()).filter(Boolean);
  let last = parts[parts.length - 1] || base;
  last = last.split('&')[0].trim();
  return { text, base: last || null, element: null, key: null, generic };
}

export function directChild(node, type) {
  for (let i = 0; i < node.namedChildCount; i += 1) {
    const child = node.namedChild(i);
    if (child.type === type) return child;
  }
  return null;
}

export function directChildren(node, type) {
  const result = [];
  for (let i = 0; i < node.namedChildCount; i += 1) {
    const child = node.namedChild(i);
    if (child.type === type) result.push(child);
  }
  return result;
}

export function extractTypeAnnotation(node) {
  const annotation = directChild(node, 'type_annotation');
  if (!annotation) return { node: null, text: null };
  let text = annotation.childForFieldName('name')?.text;
  if (!text) {
    const inner = annotation.namedChildren.find(child => child.type !== 'type_modifiers');
    text = inner ? inner.text : annotation.text.replace(/^:\s*/, '');
  }
  return { node: annotation, text: String(text ?? '').trim() || null };
}

export function extractModifiers(node) {
  const chunks = [];
  for (const type of ['modifiers', 'ownership_modifier', 'property_behavior_modifier']) {
    for (const child of directChildren(node, type)) chunks.push(child.text);
  }
  return chunks.join(' ').trim();
}

export function accessLevel(modifiers) {
  for (const level of ['open', 'public', 'package', 'internal', 'fileprivate', 'private']) {
    if (new RegExp(`\\b${level}\\b`).test(modifiers)) return level;
  }
  return 'internal';
}

export function parseParameterNode(node, index) {
  const raw = node.text.trim();
  const internalName = node.childForFieldName('name')?.text || '';
  let externalName = node.childForFieldName('external_name')?.text;
  if (externalName === undefined) externalName = internalName;
  let typeNode = node.childForFieldName('type');
  let typeText = typeNode ? typeNode.text.trim() : '';
  let remainder = raw;
  if (!typeText) {
    const colon = raw.indexOf(':');
    if (colon >= 0) {
      typeText = raw.slice(colon + 1).trim();
      remainder = raw.slice(colon + 1);
    }
  } else {
    const colon = raw.indexOf(':');
    remainder = colon >= 0 ? raw.slice(colon + 1) : raw;
  }
  const hasDefault = /(^|[^=!<>])=(?!=)/.test(remainder);
  if (hasDefault) {
    const eq = remainder.search(/(^|[^=!<>])=(?!=)/);
    typeText = remainder.slice(0, eq).trim();
  }
  return {
    name: internalName || raw,
    externalName: externalName || internalName || raw,
    typeText: typeText.trim(),
    normalizedType: normalizeType(typeText),
    hasDefault,
    variadic: raw.includes('...'),
    index,
    syntax: truncate(raw, 500),
    startLine: positionAt(node).line,
    startColumn: positionAt(node).column,
    endLine: positionAt(node, true).line,
    endColumn: positionAt(node, true).column,
  };
}

export function bindingNameText(node) {
  const nameNode = node.childForFieldName('name');
  const text = String(nameNode?.text ?? '').trim();
  if (!text) return null;
  const withoutKeyword = text.replace(/^(?:var|let)\s+/, '').trim();
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(withoutKeyword)) return withoutKeyword;
  return null;
}

export function bindingNames(node) {
  const direct = bindingNameText(node);
  if (direct) return [direct];
  const nameNode = node.childForFieldName('name');
  if (!nameNode) return [];
  const names = [];
  const visit = current => {
    if (current.type === 'simple_identifier') {
      const text = current.text;
      if (text !== '_' && !text.startsWith('$')) names.push(text);
    }
    for (let i = 0; i < current.namedChildCount; i += 1) visit(current.namedChild(i));
  };
  visit(nameNode);
  return [...new Set(names)];
}

export function declarationKeyword(node) {
  const field = node.childForFieldName('declaration_kind')?.text?.trim();
  if (field) return field;
  if (node.type === 'protocol_declaration') return 'protocol';
  const match = /\b(class|struct|enum|extension|actor|protocol)\b/.exec(node.text.slice(0, 240));
  return match ? match[1] : null;
}

export function functionKeywordInfo(node) {
  const type = node.type;
  if (type === 'init_declaration') return { callableKind: 'init', name: 'init' };
  if (type === 'deinit_declaration') return { callableKind: 'deinit', name: 'deinit' };
  if (type === 'subscript_declaration') return { callableKind: 'subscript', name: 'subscript' };
  if (type === 'protocol_function_declaration') {
    return { callableKind: 'protocolRequirement', name: node.childForFieldName('name')?.text || '?' };
  }
  return { callableKind: 'function', name: node.childForFieldName('name')?.text || '?' };
}

/** Split a comma-separated comma list at top-level delimiters. */
export function splitTopLevel(text, separator = ',') {
  const parts = [];
  let depth = 0;
  let start = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if ('([{<'.includes(ch)) depth += 1;
    else if (')]}>'.includes(ch)) depth -= 1;
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

export function extractInheritance(node) {
  const result = [];
  for (let i = 0; i < node.namedChildCount; i += 1) {
    const child = node.namedChild(i);
    if (child.type !== 'inheritance_specifier') continue;
    const text = child.text.trim();
    if (text) result.push(text);
  }
  return [...new Set(result)];
}

export function extractTypeParameterNames(node) {
  const params = directChild(node, 'type_parameters');
  if (!params) return [];
  const names = [];
  for (const child of params.namedChildren) {
    if (child.type === 'type_parameter') {
      const first = child.namedChildren.find(item => item.type === 'type_identifier' || item.type === 'simple_identifier');
      if (first) names.push(first.text);
    }
  }
  return names;
}

/** Cheap heuristic used only for closure parameter scopes. */
export function lambdaParameterNames(node) {
  const text = node.text.trim();
  const body = text.startsWith('{') ? text.slice(1) : text;
  let endBrace = body.lastIndexOf('}');
  if (endBrace < 0) endBrace = body.length;
  const inside = body.slice(0, endBrace);
  let depth = 0;
  let inIndex = -1;
  for (let i = 0; i < inside.length - 1; i += 1) {
    const ch = inside[i];
    if ('([{<'.includes(ch)) depth += 1;
    else if (')]}>'.includes(ch)) depth -= 1;
    else if (depth === 0 && ch === 'i' && inside[i + 1] === 'n'
      && /\s/.test(inside[i - 1] || ' ') && /\s/.test(inside[i + 2] || ' ')) {
      inIndex = i;
      break;
    }
  }
  if (inIndex < 0) return [];
  let head = inside.slice(0, inIndex).trim();
  head = head.replace(/^\[[^\]]*\]\s*/, '');
  const names = [];
  for (const part of splitTopLevel(head)) {
    const clean = part.replace(/\([^)]*\)/g, ' ').trim();
    const match = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(clean);
    if (match && !['in', '_'].includes(match[1])) names.push(match[1]);
  }
  return [...new Set(names)];
}

export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
