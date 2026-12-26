/**
 * Deterministic Swift primitive overlay.
 *
 * These are labels on Call nodes, not pattern instances. A Call is classified
 * only when the syntax/index resolver did not bind it to a workspace
 * declaration. The classifier combines inferred built-in receiver types with a
 * conservative stdlib API-name table; it is intentionally a static annotation,
 * not a Swift type checker.
 */

export const SWIFT_SYSTEM_METHODS = {
  collection: [
    'map', 'flatMap', 'compactMap', 'filter', 'reduce', 'forEach', 'contains',
    'allSatisfy', 'first', 'last', 'firstIndex', 'lastIndex', 'index',
    'startIndex', 'endIndex', 'indices', 'count', 'isEmpty', 'append', 'insert',
    'remove', 'removeAll', 'removeFirst', 'removeLast', 'removeSubrange',
    'removeValue', 'popLast', 'dropFirst', 'dropLast', 'prefix', 'suffix',
    'split', 'joined', 'sorted', 'sort', 'reverse', 'reversed', 'shuffled',
    'shuffle', 'partition', 'min', 'max', 'enumerated', 'updateValue', 'merge',
    'merging', 'mapValues', 'compactMapValues', 'union', 'formUnion',
    'intersection', 'formIntersection', 'symmetricDifference',
    'formSymmetricDifference', 'subtracting', 'subtract', 'isSubset',
    'isSuperset', 'isDisjoint', 'distance', 'advanced', 'formIndex', 'swapAt',
    'withUnsafeBufferPointer', 'withUnsafeMutableBufferPointer', 'reserveCapacity',
    'reserveCapacityForAppend', 'move', 'removeSubrange', 'removeAll',
  ],
  string: [
    'hasPrefix', 'hasSuffix', 'lowercased', 'uppercased', 'capitalized',
    'trimmingCharacters', 'components', 'replacingOccurrences', 'range',
    'unicodeScalars', 'utf8', 'data', 'append', 'insert', 'remove', 'removeAll',
    'removeFirst', 'removeLast', 'split', 'joined', 'contains', 'count',
    'isEmpty', 'prefix', 'suffix', 'dropFirst', 'dropLast', 'firstIndex',
    'lastIndex', 'index',
  ],
  numeric: [
    'abs', 'round', 'rounded', 'floor', 'ceil', 'squareRoot', 'clamped',
    'addingReportingOverflow', 'multipliedReportingOverflow', 'bitWidth',
    'nonzeroBitCount', 'leadingZeroBitCount', 'trailingZeroBitCount',
  ],
  core: [
    'print', 'debugPrint', 'assert', 'precondition', 'fatalError', 'type',
    'withUnsafePointer', 'withUnsafeBytes', 'withExtendedLifetime', 'swap',
    'zip', 'stride', 'repeatElement', 'autoreleasepool', 'min', 'max',
  ],
};

export const SWIFT_SYSTEM_RECEIVER_FAMILIES = {
  Array: 'collection', ArraySlice: 'collection', ContiguousArray: 'collection',
  Dictionary: 'collection', Set: 'collection', SetAlgebra: 'collection',
  Collection: 'collection', Sequence: 'collection', Optional: 'optional',
  String: 'string', Substring: 'string', NSString: 'string',
  Character: 'string', StaticString: 'string',
  Int: 'numeric', UInt: 'numeric', Int8: 'numeric', UInt8: 'numeric',
  Int16: 'numeric', UInt16: 'numeric', Int32: 'numeric', UInt32: 'numeric',
  Int64: 'numeric', UInt64: 'numeric', Double: 'numeric', Float: 'numeric',
  Bool: 'numeric',
  Data: 'foundation', Date: 'foundation', URL: 'foundation', UUID: 'foundation',
};

export const SWIFT_SYSTEM_TYPE_FAMILIES = {
  Array: 'collection', Dictionary: 'collection', Set: 'collection',
  String: 'string', Substring: 'string', Int: 'numeric', UInt: 'numeric',
  Int8: 'numeric', UInt8: 'numeric', Int16: 'numeric', UInt16: 'numeric',
  Int32: 'numeric', UInt32: 'numeric', Int64: 'numeric', UInt64: 'numeric',
  Double: 'numeric', Float: 'numeric', Bool: 'numeric', Character: 'string',
  Data: 'foundation', Date: 'foundation', URL: 'foundation', UUID: 'foundation',
};

const NAME_FAMILY = new Map();
for (const [family, names] of Object.entries(SWIFT_SYSTEM_METHODS)) {
  for (const name of names) if (!NAME_FAMILY.has(name)) NAME_FAMILY.set(name, family);
}

const cleanTypeBase = value => {
  if (!value) return null;
  const text = String(value).trim();
  const generic = text.indexOf('<');
  return (generic >= 0 ? text.slice(0, generic) : text).replace(/[?!]+$/, '');
};

/** Root identifier of a receiver expression, e.g. `transition.inserted.filter` -> `transition`. */
export function receiverRootOf(receiverText) {
  if (!receiverText) return null;
  const match = /^(?:try\s+|await\s+|&\s*)*([A-Za-z_][A-Za-z0-9_]*)/.exec(String(receiverText).trim());
  return match ? match[1] : null;
}

/**
 * @returns {{isSystemPrimitive:boolean, family?:string, evidence?:string}}
 * A resolved workspace target always wins over the name heuristic.
 */
export function classifySwiftSystemPrimitive({
  calleeName,
  receiverTypeBase = null,
  hasResolvedTarget = false,
  hasWorkspaceTypeTarget = false,
  isConstructor = false,
}) {
  const name = String(calleeName || '').trim().replace(/^`|`$/g, '');
  if (!name || name === '?') return { isSystemPrimitive: false };
  if (hasResolvedTarget) return { isSystemPrimitive: false, evidence: 'workspace-target' };
  const receiverBase = cleanTypeBase(receiverTypeBase);
  const receiverFamily = receiverBase ? SWIFT_SYSTEM_RECEIVER_FAMILIES[receiverBase] : null;
  if (receiverFamily) {
    return { isSystemPrimitive: true, family: receiverFamily, evidence: 'builtin-receiver' };
  }
  const nameFamily = NAME_FAMILY.get(name);
  if (nameFamily) {
    return { isSystemPrimitive: true, family: nameFamily, evidence: 'stdlib-api-name' };
  }
  const typeFamily = SWIFT_SYSTEM_TYPE_FAMILIES[name];
  if (typeFamily && !hasWorkspaceTypeTarget && isConstructor) {
    return { isSystemPrimitive: true, family: typeFamily, evidence: 'stdlib-type' };
  }
  return { isSystemPrimitive: false };
}
