/**
 * Layout export: expand a copybook layout so every OCCURS occurrence becomes
 * its own row with ABSOLUTE byte positions, and render the result as CSV.
 *
 * The regular layout ({@link computeLayout}) reports one row per declared
 * field, positioned at its FIRST occurrence. That is enough for browsing, but
 * external tools (e.g. an Excel `MID(record, start, len)` formula) need the
 * start/end of every copy — occurrence 2 of a nested OCCURS field lives at a
 * different offset that only exists after expansion.
 */
import { computeLayout } from './layout';
import { isGroup, type CobolNode } from './types';

/** One enclosing OCCURS level of an expanded row. */
export interface OccurrenceRef {
  /** Name of the OCCURS node. */
  name: string;
  /** 1-based occurrence index. */
  index: number;
  /** Total occurrences declared on that node. */
  count: number;
}

export interface ExpandedField {
  name: string;
  /** Dotted path with 1-based occurrence indices, e.g. "REC.GACCOUNTS[2].ACCOUNT-NUMBER". */
  path: string;
  level: number;
  depth: number;
  /** Absolute 1-based start byte of THIS occurrence. */
  start: number;
  /** Absolute 1-based end byte (inclusive). */
  end: number;
  length: number;
  pic?: string;
  usage: string;
  redefines?: string;
  isGroup: boolean;
  /** Enclosing OCCURS levels, outermost first (includes the node itself when it repeats). */
  occurrence: OccurrenceRef[];
  sourceLine?: number;
}

/**
 * Expand a record tree into per-occurrence rows in byte order. Positions are
 * (re)computed via {@link computeLayout}. Every node is included — groups and
 * REDEFINES overlays too — flagged via `isGroup` / `redefines`.
 */
export function expandLayout(root: CobolNode): ExpandedField[] {
  computeLayout(root);
  const rows: ExpandedField[] = [];

  const walk = (node: CobolNode, path: string, depth: number, occ: OccurrenceRef[], offset: number): void => {
    const emit = (occurrence: OccurrenceRef[], extraOffset: number, suffix: string): void => {
      const p = node.position!;
      const start = p.start + offset + extraOffset;
      rows.push({
        name: node.name,
        path: path + suffix,
        level: node.level,
        depth,
        start,
        end: start + p.length - 1,
        length: p.length,
        pic: node.picture?.raw,
        usage: node.usage,
        redefines: node.redefines,
        isGroup: isGroup(node),
        occurrence,
        sourceLine: node.sourceLine,
      });
      for (const child of node.children) {
        walk(child, `${path + suffix}.${child.name}`, depth + 1, occurrence, offset + extraOffset);
      }
    };

    if (node.occurs) {
      const stride = node.position!.length;
      for (let i = 0; i < node.occurs.count; i++) {
        const ref: OccurrenceRef = { name: node.name, index: i + 1, count: node.occurs.count };
        emit([...occ, ref], i * stride, `[${i + 1}]`);
      }
    } else {
      emit(occ, 0, '');
    }
  };

  walk(root, root.name, 0, [], 0);
  return rows;
}

/** Format the enclosing-occurrence column, e.g. "GACCOUNTS 2/2 ; GTRANSACTIONS 3/3". */
export function occurrenceLabel(occurrence: OccurrenceRef[]): string {
  return occurrence.map((o) => `${o.name} ${o.index}/${o.count}`).join(' ; ');
}

function csvCell(value: string | number | undefined): string {
  const s = value === undefined ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Render expanded rows as RFC-4180 CSV (CRLF line endings, Excel-friendly).
 * Columns: Field,Path,Level,Start,End,Length,PIC,Usage,Occurrence,Redefines,Group.
 */
export function layoutToCsv(rows: ExpandedField[]): string {
  const lines = ['Field,Path,Level,Start,End,Length,PIC,Usage,Occurrence,Redefines,Group'];
  for (const r of rows) {
    lines.push(
      [
        csvCell(r.name),
        csvCell(r.path),
        csvCell(r.level),
        csvCell(r.start),
        csvCell(r.end),
        csvCell(r.length),
        csvCell(r.pic),
        csvCell(r.usage),
        csvCell(occurrenceLabel(r.occurrence)),
        csvCell(r.redefines),
        r.isGroup ? 'Y' : 'N',
      ].join(','),
    );
  }
  return lines.join('\r\n') + '\r\n';
}
