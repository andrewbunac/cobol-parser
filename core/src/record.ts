/**
 * Record-level decode/encode: turns a fixed-width buffer into a nested value
 * object (OCCURS become arrays) and back.
 *
 * Positions on the tree are absolute for a "first occurrence everywhere"
 * layout; a child's offset relative to its parent is invariant, so we walk with
 * a running absolute offset and add `occurrenceIndex * stride` for arrays.
 */
import { decodeField, encodeField } from './codec';
import { computeLayout } from './layout';
import { isGroup, type CobolNode } from './types';

/** A decoded record value: nested objects, arrays (OCCURS), or field strings. */
export type RecordValue = string | RecordValue[] | { [name: string]: RecordValue };

export interface DecodeOptions {
  /** Include REDEFINES fields (alternate interpretations). Default true. */
  includeRedefines?: boolean;
}

function relOffset(child: CobolNode, parent: CobolNode): number {
  return child.position!.start - parent.position!.start;
}

function decodeValue(
  node: CobolNode,
  buf: Buffer,
  absStart: number,
  opts: DecodeOptions,
): RecordValue {
  if (isGroup(node)) {
    const obj: { [name: string]: RecordValue } = {};
    for (const child of node.children) {
      if (child.redefines && opts.includeRedefines === false) continue;
      const childAbs = absStart + relOffset(child, node);
      const stride = child.position!.length;
      if (child.occurs) {
        const arr: RecordValue[] = [];
        for (let k = 0; k < child.occurs.count; k++) {
          arr.push(decodeValue(child, buf, childAbs + k * stride, opts));
        }
        obj[child.name] = arr;
      } else {
        obj[child.name] = decodeValue(child, buf, childAbs, opts);
      }
    }
    return obj;
  }
  const start = absStart - 1; // to 0-based
  return decodeField(node, buf.subarray(start, start + node.position!.length));
}

/** Decode one record buffer against a copybook record tree. */
export function decodeRecord(
  root: CobolNode,
  buffer: Buffer,
  opts: DecodeOptions = {},
): RecordValue {
  if (!root.position) computeLayout(root);
  return decodeValue(root, buffer, root.position!.start, opts);
}

function encodeInto(node: CobolNode, value: RecordValue | undefined, buf: Buffer, absStart: number): void {
  if (isGroup(node)) {
    const obj = (value ?? {}) as { [name: string]: RecordValue };
    for (const child of node.children) {
      // REDEFINES fields are never written; the primary definition owns the bytes.
      if (child.redefines) continue;
      const childAbs = absStart + relOffset(child, node);
      const stride = child.position!.length;
      const childValue = obj[child.name];
      if (child.occurs) {
        const arr = Array.isArray(childValue) ? childValue : [];
        for (let k = 0; k < child.occurs.count; k++) {
          encodeInto(child, arr[k], buf, childAbs + k * stride);
        }
      } else {
        encodeInto(child, childValue, buf, childAbs);
      }
    }
    return;
  }
  if (value === undefined) return; // leave field at its default fill
  const bytes = encodeField(node, String(value));
  bytes.copy(buf, absStart - 1);
}

/** Encode a value object into a fixed-width record buffer. */
export function encodeRecord(root: CobolNode, values: RecordValue): Buffer {
  const layout = root.position ? { root, recordLength: root.position.length } : computeLayout(root);
  const buf = Buffer.alloc(layout.recordLength, 0x20); // space-filled
  encodeInto(root, values, buf, root.position!.start);
  return buf;
}

/** Split a fixed-width file buffer into N record buffers of `recordLength`. */
export function splitRecords(buffer: Buffer, recordLength: number): Buffer[] {
  const records: Buffer[] = [];
  for (let off = 0; off + recordLength <= buffer.length; off += recordLength) {
    records.push(buffer.subarray(off, off + recordLength));
  }
  return records;
}
