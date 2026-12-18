// The single node/relationship model at the extraction boundary.
//
// Every consumer receives these shapes: thin/scoped JSON, payload files,
// DuckDB rows and Neo4j imports. Source-row fields stay inside the extractor;
// they are never repeated next to `props` in transport artifacts.
export type CanonicalEntity = {
  stableId: string;
  labels: string[];
  props: Record<string, unknown>;
};

export type CanonicalRelationship = {
  fromId: string;
  toId: string;
  type: string;
  props: Record<string, unknown>;
};

const ENTITY_KEYS = 'labels,props,stableId';
const RELATIONSHIP_KEYS = 'fromId,props,toId,type';
const FORBIDDEN_NODE_PROP_ALIASES = [
  'stableId',
  'actionTextRaw',
  'operationValueText',
  'operationSubjectText',
  'renderPartsJson',
  'valueOperationSyntax',
  'valueOperationSyntaxes',
  'valueAccessesJson',
] as const;

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string.`);
  return value;
}

function requireLabels(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.length) throw new Error(`${label}.labels must be a non-empty array.`);
  const labels = value.map((item, index) => requireNonEmptyString(item, `${label}.labels[${index}]`));
  if (new Set(labels).size !== labels.length) throw new Error(`${label}.labels must not contain duplicates.`);
  return labels;
}

function requireProps(value: unknown, label: string): Record<string, unknown> {
  return requireRecord(value, `${label}.props`);
}

function requireExactKeys(value: Record<string, unknown>, expected: string, label: string) {
  const actual = Object.keys(value).sort().join(',');
  if (actual !== expected) {
    throw new Error(`${label} must have exactly [${expected}] keys; received [${actual}].`);
  }
}

/** Runtime boundary constructor: rejects a second flat/aliased node shape. */
export function canonicalEntity(value: unknown): CanonicalEntity {
  const row = requireRecord(value, 'Canonical entity');
  requireExactKeys(row, ENTITY_KEYS, 'Canonical entity');
  const stableId = requireNonEmptyString(row.stableId, 'Canonical entity.stableId');
  const labels = requireLabels(row.labels, 'Canonical entity');
  const props = requireProps(row.props, 'Canonical entity');
  for (const key of FORBIDDEN_NODE_PROP_ALIASES) {
    if (Object.prototype.hasOwnProperty.call(props, key)) {
      throw new Error(`Canonical entity ${stableId} stores duplicate/aliased field ${key} in props.`);
    }
  }
  return { stableId, labels, props };
}

/** Runtime boundary constructor for relationships. */
export function canonicalRelationship(value: unknown): CanonicalRelationship {
  const row = requireRecord(value, 'Canonical relationship');
  requireExactKeys(row, RELATIONSHIP_KEYS, 'Canonical relationship');
  return {
    fromId: requireNonEmptyString(row.fromId, 'Canonical relationship.fromId'),
    toId: requireNonEmptyString(row.toId, 'Canonical relationship.toId'),
    type: requireNonEmptyString(row.type, 'Canonical relationship.type'),
    props: requireProps(row.props, 'Canonical relationship'),
  };
}

export function assertCanonicalPayload(payload: Record<string, unknown>) {
  for (const kind of ['functions', 'nodes', 'resources', 'semanticEntities'] as const) {
    for (const row of (payload[kind] as unknown[] | undefined) || []) canonicalEntity(row);
  }
  for (const kind of ['edges', 'resourceEdges', 'resourceLinks', 'semanticRelationships'] as const) {
    for (const row of (payload[kind] as unknown[] | undefined) || []) canonicalRelationship(row);
  }
  return payload;
}
