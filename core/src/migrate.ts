/**
 * Data migration: carry values from a record decoded against an OLD copybook
 * layout into a record shaped by a NEW (structurally edited) layout, matching
 * fields by name. Renames are resolved via a NEW-name -> OLD-name map (see
 * {@link CopybookModel.renames}); inserted fields get a default; deleted
 * fields are dropped; FILLER and REDEFINES bytes are never carried.
 */
import { isGroup, type CobolNode } from './types';
import { decodeRecord, encodeRecord, splitRecords, type RecordValue } from './record';
import { computeLayout } from './layout';
import { defaultFieldValue } from './generate';

export interface MigrateWarning {
  type: 'truncation';
  /** Field name in the NEW tree. */
  field: string;
  /** The value that does not fit the new field. */
  value: string;
  /** Human-readable description of what will happen. */
  message: string;
  /** 1-based record number; set by {@link migrateBuffer}, absent from direct migrateRecord calls. */
  record?: number;
}

export interface MigrateOptions {
  /** NEW field name -> ORIGINAL field name (pass {@link CopybookModel.renames}). */
  renames?: Map<string, string>;
  /** NEW field name -> default value applied to every record that doesn't carry a value. */
  defaults?: Record<string, string>;
  onWarning?: (warning: MigrateWarning) => void;
}

/** Occurrence-scoped map key: distinct per OCCURS index so array elements don't collide. */
function occKey(name: string, occ: readonly number[]): string {
  return occ.length ? `${name}@${occ.join(',')}` : name;
}

function collectValues(
  node: CobolNode,
  value: RecordValue | undefined,
  occ: number[],
  map: Map<string, string>,
): void {
  if (isGroup(node)) {
    const obj = (value ?? {}) as Record<string, RecordValue>;
    for (const child of node.children) {
      if (child.redefines || child.isFiller) continue;
      const cv = obj[child.name];
      if (child.occurs) {
        const arr = Array.isArray(cv) ? cv : [];
        arr.forEach((item, k) => collectValues(child, item, [...occ, k], map));
      } else {
        collectValues(child, cv, occ, map);
      }
    }
    return;
  }
  if (typeof value !== 'string') return;
  const key = occKey(node.name, occ);
  if (!map.has(key)) map.set(key, value);
}

function reportTruncation(node: CobolNode, value: string, options: MigrateOptions): void {
  const message = truncationMessage(node, value);
  if (message) options.onWarning?.({ type: 'truncation', field: node.name, value, message });
}

function buildValues(
  node: CobolNode,
  occ: number[],
  map: Map<string, string>,
  options: MigrateOptions,
): RecordValue {
  if (isGroup(node)) {
    const obj: Record<string, RecordValue> = {};
    for (const child of node.children) {
      if (child.redefines) continue;
      if (child.occurs) {
        obj[child.name] = Array.from({ length: child.occurs.count }, (_, k) =>
          buildValues(child, [...occ, k], map, options),
        );
      } else {
        obj[child.name] = buildValues(child, occ, map, options);
      }
    }
    return obj;
  }

  if (node.isFiller) return defaultFieldValue(node);

  const oldName = options.renames?.get(node.name) ?? node.name;
  let value = map.get(occKey(oldName, occ));
  if (value === undefined && occ.length) value = map.get(oldName);

  if (value === undefined) {
    const fallback = options.defaults?.[node.name];
    const result = fallback ?? defaultFieldValue(node);
    if (fallback !== undefined) reportTruncation(node, result, options);
    return result;
  }
  reportTruncation(node, value, options);
  return value;
}

/**
 * Migrate one decoded record from the OLD tree's shape to the NEW tree's
 * shape, matching elementary fields by name (or by `options.renames` when a
 * field was renamed). Missing fields fall back to `options.defaults` or a
 * neutral type default. FILLER is never carried.
 */
export function migrateRecord(
  oldRoot: CobolNode,
  newRoot: CobolNode,
  oldValue: RecordValue,
  options: MigrateOptions = {},
): RecordValue {
  const map = new Map<string, string>();
  collectValues(oldRoot, oldValue, [], map);
  return buildValues(newRoot, [], map, options);
}

/** Returns a warning message if encoding `value` into `node` would lose data, else null. */
export function truncationMessage(node: CobolNode, value: string): string | null {
  const pic = node.picture;
  if (!pic) return null;
  if (node.usage === 'COMP-1' || node.usage === 'COMP-2') return null;

  if (pic.category === 'numeric' || pic.category === 'numeric-edited') {
    const negative = value.trim().startsWith('-');
    const unsigned = value.replace(/^[+-]/, '');
    const intPart = unsigned.split('.')[0] ?? '';
    const significant = intPart.replace(/^0+/, '');
    const capacity = pic.digits - pic.scale;
    if (significant.length > capacity) {
      return `'${value}' loses high-order digits: integer part has ${significant.length} digit(s), PIC ${pic.raw} holds ${capacity}`;
    }
    if (negative && !pic.signed) {
      return `negative value '${value}' stored in unsigned PIC ${pic.raw}`;
    }
    return null;
  }

  if (value.length > pic.length) {
    return `'${value}' truncated to '${value.slice(0, pic.length)}' by PIC ${pic.raw}`;
  }
  return null;
}

export interface MigrateBufferResult {
  /** Concatenated migrated records, encoded at the NEW record length. */
  buffer: Buffer;
  recordCount: number;
  oldRecordLength: number;
  newRecordLength: number;
  /** Input bytes that did not form a full OLD-length record; dropped from the output. */
  trailingBytes: number;
  warnings: MigrateWarning[];
}

/**
 * Migrate a fixed-width data file from an OLD copybook layout to a NEW one.
 * Never throws on short input — a file shorter than one record yields
 * `recordCount: 0` with all input bytes reported as `trailingBytes`.
 */
export function migrateBuffer(
  oldRoot: CobolNode,
  newRoot: CobolNode,
  data: Buffer,
  options: MigrateOptions = {},
): MigrateBufferResult {
  // Structural edits leave positions stale (or absent) on the new tree, and the old
  // tree may be a fresh parse without a layout yet — always recompute both.
  const oldRecordLength = computeLayout(oldRoot).recordLength;
  const newRecordLength = computeLayout(newRoot).recordLength;

  const records = splitRecords(data, oldRecordLength);
  const warnings: MigrateWarning[] = [];
  const buffers = records.map((rec, i) => {
    const oldValue = decodeRecord(oldRoot, rec, { includeRedefines: false });
    const migrated = migrateRecord(oldRoot, newRoot, oldValue, {
      ...options,
      onWarning: (w) => {
        w.record = i + 1;
        warnings.push(w);
        options.onWarning?.(w);
      },
    });
    return encodeRecord(newRoot, migrated);
  });

  return {
    buffer: Buffer.concat(buffers),
    recordCount: records.length,
    oldRecordLength,
    newRecordLength,
    trailingBytes: oldRecordLength > 0 ? data.length % oldRecordLength : data.length,
    warnings,
  };
}

/**
 * Elementary field names present in `newRoot` but not `oldRoot`, excluding
 * FILLER and rename targets (a rename is not a new field). New-tree document
 * order, deduplicated.
 */
export function findNewFields(
  oldRoot: CobolNode,
  newRoot: CobolNode,
  renames?: Map<string, string>,
): string[] {
  const oldNames = new Set<string>();
  const collectNames = (node: CobolNode): void => {
    if (isGroup(node)) {
      for (const child of node.children) collectNames(child);
    } else {
      oldNames.add(node.name);
    }
  };
  collectNames(oldRoot);

  const result: string[] = [];
  const seen = new Set<string>();
  const walkNew = (node: CobolNode): void => {
    if (isGroup(node)) {
      for (const child of node.children) walkNew(child);
      return;
    }
    if (node.isFiller || renames?.has(node.name) || oldNames.has(node.name) || seen.has(node.name)) return;
    seen.add(node.name);
    result.push(node.name);
  };
  walkNew(newRoot);
  return result;
}
