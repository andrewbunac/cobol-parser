/**
 * Copybook comparison: classify the elementary fields of two independently
 * parsed copybooks as unchanged / changed / added / removed — plus 'mapped'
 * for pairs the caller has linked via a NEW-name -> OLD-name rename map — and
 * suggest likely renames among the added/removed fields so a UI can offer
 * them for confirmation. Field identity is by name, matching the semantics of
 * migrate.ts; FILLER and REDEFINES storage is ignored on both sides.
 */
import { isGroup, type CobolNode, type Picture, type Usage } from './types';
import { computeLayout } from './layout';

export interface CompareFieldInfo {
  name: string;
  /** Raw PICTURE text, e.g. "S9(7)V99". */
  pic: string;
  picture?: Picture;
  usage: Usage;
  /** Byte length of one occurrence. */
  length: number;
  /** 1-based start byte of the first occurrence. */
  start: number;
  /** Total occurrences in the record (product of OCCURS counts on the path; 1 when none). */
  occurrences: number;
  /** Enclosing group names, outermost first. */
  path: string[];
}

export type DiffKind = 'unchanged' | 'changed' | 'added' | 'removed' | 'mapped';

export interface DiffEntry {
  kind: DiffKind;
  /** Field name in the NEW copybook; 'removed' entries carry the OLD name. */
  name: string;
  old?: CompareFieldInfo;
  new?: CompareFieldInfo;
  /** Human-readable attribute differences, e.g. "PIC X(10) → X(6)". */
  changes: string[];
  /** True when carrying old values into the new field may lose data. */
  truncationRisk: boolean;
  /** On 'added' entries: removed field this may be a rename of (heuristic — confirm before use). */
  suggestedOldName?: string;
}

export interface ComparisonResult {
  /** NEW-tree document order, with 'removed' entries appended in OLD-tree order. */
  entries: DiffEntry[];
  counts: Record<DiffKind, number>;
  oldRecordLength: number;
  newRecordLength: number;
}

export interface CompareOptions {
  /** NEW field name -> OLD field name pairs already confirmed as renames. */
  renames?: Map<string, string>;
}

/** Elementary fields in document order, keyed by name (first declaration wins). */
function collectFields(root: CobolNode): Map<string, CompareFieldInfo> {
  const map = new Map<string, CompareFieldInfo>();
  const walk = (node: CobolNode, path: string[], occurrences: number): void => {
    const total = occurrences * (node.occurs?.count ?? 1);
    if (isGroup(node)) {
      for (const child of node.children) {
        if (child.redefines) continue;
        walk(child, [...path, node.name], total);
      }
      return;
    }
    if (node.isFiller || map.has(node.name)) return;
    map.set(node.name, {
      name: node.name,
      pic: node.picture?.raw ?? '',
      picture: node.picture,
      usage: node.usage,
      length: node.position?.length ?? 0,
      start: node.position?.start ?? 0,
      occurrences: total,
      path: path.slice(1), // drop the record root's own name
    });
  };
  walk(root, [], 1);
  return map;
}

function isNumericCategory(picture: Picture | undefined): boolean {
  return picture?.category === 'numeric' || picture?.category === 'numeric-edited';
}

/** Would carrying every possible OLD value into the NEW field risk losing data? */
function carryRisk(oldInfo: CompareFieldInfo, newInfo: CompareFieldInfo): boolean {
  if (newInfo.occurrences < oldInfo.occurrences) return true;
  const op = oldInfo.picture;
  const np = newInfo.picture;
  if (!op || !np) return false;
  if (oldInfo.usage === 'COMP-1' || oldInfo.usage === 'COMP-2') {
    return newInfo.usage !== oldInfo.usage;
  }
  if (isNumericCategory(op) !== isNumericCategory(np)) return true;
  if (isNumericCategory(np)) {
    return (
      np.digits - np.scale < op.digits - op.scale ||
      np.scale < op.scale ||
      (op.signed && !np.signed)
    );
  }
  return np.length < op.length;
}

function diffChanges(oldInfo: CompareFieldInfo, newInfo: CompareFieldInfo): string[] {
  const changes: string[] = [];
  if (oldInfo.pic !== newInfo.pic) {
    changes.push(`PIC ${oldInfo.pic || '(group)'} → ${newInfo.pic || '(group)'}`);
  }
  if (oldInfo.usage !== newInfo.usage) {
    changes.push(`USAGE ${oldInfo.usage} → ${newInfo.usage}`);
  }
  if (oldInfo.occurrences !== newInfo.occurrences) {
    changes.push(`occurrences ${oldInfo.occurrences} → ${newInfo.occurrences}`);
  }
  return changes;
}

function levenshtein(a: string, b: string): number {
  const prev = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = Math.min(
        prev[j] + 1,
        prev[j - 1] + 1,
        diag + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diag = prev[j];
      prev[j] = next;
    }
  }
  return prev[b.length];
}

function nameSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

/** Minimum combined score for an added/removed pair to be suggested as a rename.
 *  An identical PIC contributes 0.6, so same-PIC pairs need only mild name
 *  similarity, while a changed PIC demands a near-identical name. */
const SUGGESTION_THRESHOLD = 0.8;

function suggestRenames(added: DiffEntry[], removed: DiffEntry[]): void {
  const candidates: { score: number; addIdx: number; remIdx: number }[] = [];
  added.forEach((a, addIdx) => {
    removed.forEach((r, remIdx) => {
      const ai = a.new!;
      const ri = r.old!;
      let score = nameSimilarity(ai.name, ri.name);
      if (ai.pic && ai.pic === ri.pic) score += 0.6;
      if (ai.usage === ri.usage && ai.length === ri.length) score += 0.2;
      if (score >= SUGGESTION_THRESHOLD) candidates.push({ score, addIdx, remIdx });
    });
  });
  candidates.sort((x, y) => y.score - x.score || x.addIdx - y.addIdx || x.remIdx - y.remIdx);
  const usedAdd = new Set<number>();
  const usedRem = new Set<number>();
  for (const c of candidates) {
    if (usedAdd.has(c.addIdx) || usedRem.has(c.remIdx)) continue;
    usedAdd.add(c.addIdx);
    usedRem.add(c.remIdx);
    added[c.addIdx].suggestedOldName = removed[c.remIdx].name;
  }
}

/**
 * Compare two copybook record trees field-by-field. Layouts are (re)computed
 * on both roots. Pass confirmed renames via `options.renames` to turn
 * added/removed pairs into 'mapped' entries; the same map can then be fed
 * straight into `migrateBuffer` as `MigrateOptions.renames`.
 */
export function compareCopybooks(
  oldRoot: CobolNode,
  newRoot: CobolNode,
  options: CompareOptions = {},
): ComparisonResult {
  const oldRecordLength = computeLayout(oldRoot).recordLength;
  const newRecordLength = computeLayout(newRoot).recordLength;
  const oldFields = collectFields(oldRoot);
  const newFields = collectFields(newRoot);

  const entries: DiffEntry[] = [];
  const matchedOld = new Set<string>();

  for (const [name, newInfo] of newFields) {
    const mappedOldName = options.renames?.get(name);
    const oldInfo =
      mappedOldName !== undefined ? oldFields.get(mappedOldName) : oldFields.get(name);
    if (!oldInfo) {
      entries.push({ kind: 'added', name, new: newInfo, changes: [], truncationRisk: false });
      continue;
    }
    matchedOld.add(oldInfo.name);
    const changes = diffChanges(oldInfo, newInfo);
    const kind: DiffKind =
      mappedOldName !== undefined ? 'mapped' : changes.length > 0 ? 'changed' : 'unchanged';
    entries.push({
      kind,
      name,
      old: oldInfo,
      new: newInfo,
      changes,
      truncationRisk: carryRisk(oldInfo, newInfo),
    });
  }

  for (const [name, oldInfo] of oldFields) {
    if (matchedOld.has(name)) continue;
    entries.push({ kind: 'removed', name, old: oldInfo, changes: [], truncationRisk: false });
  }

  suggestRenames(
    entries.filter((e) => e.kind === 'added'),
    entries.filter((e) => e.kind === 'removed'),
  );

  const counts: Record<DiffKind, number> = {
    unchanged: 0,
    changed: 0,
    added: 0,
    removed: 0,
    mapped: 0,
  };
  for (const e of entries) counts[e.kind]++;

  return { entries, counts, oldRecordLength, newRecordLength };
}
