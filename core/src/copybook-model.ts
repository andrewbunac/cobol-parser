/**
 * Editable copybook model (feature 4).
 *
 * Wraps parsed record trees and offers structural edits — insert a field
 * (before/after/into a target), update a field's name/type/occurs, delete, and
 * reorder — then re-lay-out and re-emit. Field renames are tracked in
 * {@link CopybookModel.renames} so data migration (see `migrate.ts`) can carry
 * values across a rename instead of treating it as delete+insert.
 */
import { parseCopybook } from './parser';
import { parsePicture } from './picture';
import { computeLayout } from './layout';
import { emitCopybook, type EmitOptions } from './emit';
import type { CobolNode, Usage } from './types';

export interface FieldSpec {
  level?: number;
  name: string;
  /** PICTURE string, e.g. "X(10)" or "S9(5)V99". Omit for a group. */
  pic?: string;
  usage?: Usage;
  occurs?: number;
  redefines?: string;
}

export type InsertPosition = 'before' | 'after' | 'firstChild' | 'lastChild';

function specToNode(spec: FieldSpec, level: number): CobolNode {
  const node: CobolNode = {
    level: spec.level ?? level,
    name: spec.name,
    isFiller: spec.name.toUpperCase() === 'FILLER',
    usage: spec.usage ?? 'DISPLAY',
    children: [],
  };
  if (spec.pic) node.picture = parsePicture(spec.pic);
  if (spec.occurs) node.occurs = { count: spec.occurs };
  if (spec.redefines) node.redefines = spec.redefines;
  return node;
}

export class CopybookModel {
  /**
   * Current field name -> its ORIGINAL name at parse time. Only contains
   * entries for fields renamed via {@link update}; rename chains collapse
   * (A -> B -> C stores C -> A), and renaming back to the original name
   * removes the entry.
   */
  readonly renames = new Map<string, string>();

  constructor(public roots: CobolNode[]) {}

  static parse(source: string): CopybookModel {
    return new CopybookModel(parseCopybook(source));
  }

  /** Find a node and its parent by dotted path (e.g. "REC.GROUP.FIELD"). */
  find(path: string): { node: CobolNode; parent: CobolNode | null } | null {
    const parts = path.split('.');
    let parent: CobolNode | null = null;
    let candidates = this.roots;
    let node: CobolNode | undefined;
    for (let i = 0; i < parts.length; i++) {
      node = candidates.find((n) => n.name === parts[i]);
      if (!node) return null;
      if (i < parts.length - 1) {
        parent = node;
        candidates = node.children;
      }
    }
    return node ? { node, parent } : null;
  }

  /** Find a node anywhere by name (first match, depth-first). */
  findByName(name: string): { node: CobolNode; parent: CobolNode | null } | null {
    const stack: { node: CobolNode; parent: CobolNode | null }[] = this.roots.map((n) => ({
      node: n,
      parent: null,
    }));
    while (stack.length) {
      const cur = stack.shift()!;
      if (cur.node.name === name) return cur;
      for (const c of cur.node.children) stack.push({ node: c, parent: cur.node });
    }
    return null;
  }

  /** Insert a new field relative to a target field. */
  insert(targetName: string, position: InsertPosition, spec: FieldSpec): CobolNode {
    const hit = this.findByName(targetName);
    if (!hit) throw new Error(`Insert target '${targetName}' not found`);
    const { node: target, parent } = hit;

    if (position === 'firstChild' || position === 'lastChild') {
      const newNode = specToNode(spec, nextChildLevel(target));
      if (position === 'firstChild') target.children.unshift(newNode);
      else target.children.push(newNode);
      return newNode;
    }

    if (!parent) throw new Error(`Cannot insert ${position} a top-level record`);
    const newNode = specToNode(spec, target.level);
    const idx = parent.children.indexOf(target);
    parent.children.splice(position === 'before' ? idx : idx + 1, 0, newNode);
    return newNode;
  }

  /** Update a field's attributes in place. */
  update(name: string, changes: Partial<FieldSpec>): CobolNode {
    const hit = this.findByName(name);
    if (!hit) throw new Error(`Field '${name}' not found`);
    const node = hit.node;
    if (changes.name !== undefined && changes.name !== node.name) {
      const originalName = this.renames.get(node.name) ?? node.name;
      this.renames.delete(node.name);
      if (changes.name !== originalName) this.renames.set(changes.name, originalName);
      node.name = changes.name;
      node.isFiller = changes.name.toUpperCase() === 'FILLER';
    }
    if (changes.pic !== undefined) node.picture = changes.pic ? parsePicture(changes.pic) : undefined;
    if (changes.usage !== undefined) node.usage = changes.usage;
    if (changes.occurs !== undefined) node.occurs = changes.occurs ? { count: changes.occurs } : undefined;
    if (changes.redefines !== undefined) node.redefines = changes.redefines || undefined;
    return node;
  }

  /** Remove a field (and its subtree). */
  remove(name: string): void {
    const hit = this.findByName(name);
    if (!hit) throw new Error(`Field '${name}' not found`);
    this.renames.delete(name);
    if (!hit.parent) {
      this.roots = this.roots.filter((r) => r !== hit.node);
      return;
    }
    hit.parent.children = hit.parent.children.filter((c) => c !== hit.node);
  }

  /** Recompute byte layout for all record trees. */
  relayout(): void {
    for (const root of this.roots) computeLayout(root);
  }

  /** Serialize back to copybook text. */
  toText(opts: EmitOptions = {}): string {
    return emitCopybook(this.roots, opts);
  }
}

function nextChildLevel(parent: CobolNode): number {
  if (parent.children.length > 0) return parent.children[0].level;
  return parent.level + 1;
}
