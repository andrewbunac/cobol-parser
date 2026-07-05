/**
 * Layout engine: assigns 1-based byte positions to every node in a copybook
 * tree and produces a flat, expandable field list for display and codecs.
 *
 * Rules:
 *  - Elementary length comes from {@link elementaryLength}.
 *  - A group's length is the sum of its (non-redefining) children.
 *  - OCCURS n multiplies a node's single-occurrence length by n.
 *  - REDEFINES t places the node at t's start and does NOT advance the cursor;
 *    the record length is the max extent seen.
 */
import { elementaryLength } from './usage';
import { isGroup, type CobolNode } from './types';

export interface LayoutResult {
  root: CobolNode;
  /** Total record byte length. */
  recordLength: number;
  /** Flat list of every node with resolved positions, in declaration order. */
  fields: LayoutField[];
}

export interface LayoutField {
  node: CobolNode;
  /** Dotted path of names, e.g. "GCUSTOMER-REC.GCUST-INFO.CUSTOMER-ID". */
  path: string;
  level: number;
  name: string;
  start: number;
  end: number;
  length: number;
  isGroup: boolean;
  occurs?: number;
  redefines?: string;
  pic?: string;
  usage: string;
  depth: number;
}

/**
 * Compute a node's single-occurrence byte length and assign positions to it and
 * its descendants, starting at 1-based `start`. Returns the single-occurrence
 * length (NOT multiplied by OCCURS).
 */
function assignSingle(node: CobolNode, start: number): number {
  if (isGroup(node)) {
    let cursor = start;
    let maxExtent = start - 1; // supports trailing REDEFINES shorter than target
    for (const child of node.children) {
      const childStart = child.redefines
        ? redefineStart(node, child.redefines)
        : cursor;
      const childSingle = assignSingle(child, childStart);
      const childTotal = childSingle * (child.occurs?.count ?? 1);
      // Record end position on the child node (single occurrence).
      child.position = {
        start: childStart,
        end: childStart + childSingle - 1,
        length: childSingle,
      };
      const childExtent = childStart + childTotal - 1;
      if (childExtent > maxExtent) maxExtent = childExtent;
      // Only non-redefining children advance the running cursor.
      if (!child.redefines) cursor = childStart + childTotal;
    }
    const length = maxExtent - start + 1;
    node.position = { start, end: maxExtent, length };
    return length;
  }

  const length = elementaryLength(node);
  node.position = { start, end: start + length - 1, length };
  return length;
}

/** Find the start byte of a previously-laid-out sibling named `target`. */
function redefineStart(parent: CobolNode, target: string): number {
  const sibling = parent.children.find((c) => c.name === target && c.position);
  if (!sibling || !sibling.position) {
    throw new Error(`REDEFINES target '${target}' not found or not yet laid out`);
  }
  return sibling.position.start;
}

/** Lay out a single record tree and return positions plus a flat field list. */
export function computeLayout(root: CobolNode): LayoutResult {
  const single = assignSingle(root, 1);
  const recordLength = single * (root.occurs?.count ?? 1);

  const fields: LayoutField[] = [];
  const walk = (node: CobolNode, path: string, depth: number): void => {
    const p = node.position!;
    fields.push({
      node,
      path,
      level: node.level,
      name: node.name,
      start: p.start,
      end: p.end,
      length: p.length,
      isGroup: isGroup(node),
      occurs: node.occurs?.count,
      redefines: node.redefines,
      pic: node.picture?.raw,
      usage: node.usage,
      depth,
    });
    for (const child of node.children) {
      walk(child, `${path}.${child.name}`, depth + 1);
    }
  };
  walk(root, root.name, 0);

  return { root, recordLength, fields };
}
