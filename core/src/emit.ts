/**
 * Serializes a {@link CobolNode} tree back into copybook source text. Used by
 * the copybook editor (feature 4) to re-emit a modified layout.
 */
import type { CobolNode } from './types';

export interface EmitOptions {
  /** Emit reference-format sequence numbers in cols 1-6. Default false. */
  sequenceNumbers?: boolean;
  /** Spaces of indentation per nesting level. Default 1. */
  indentPerLevel?: number;
}

function clausesFor(node: CobolNode): string {
  const parts: string[] = [];
  if (node.redefines) parts.push(`REDEFINES ${node.redefines}`);
  if (node.picture) parts.push(`PIC ${node.picture.raw}`);
  if (node.usage !== 'DISPLAY') parts.push(node.usage);
  if (node.occurs) {
    if (node.occurs.min !== undefined && node.occurs.dependingOn) {
      parts.push(`OCCURS ${node.occurs.min} TO ${node.occurs.count} TIMES DEPENDING ON ${node.occurs.dependingOn}`);
    } else {
      parts.push(`OCCURS ${node.occurs.count} TIMES`);
    }
  }
  if (node.signSeparate) parts.push('SIGN SEPARATE');
  if (node.value !== undefined) parts.push(`VALUE ${node.value}`);
  return parts.join(' ');
}

function emitNode(node: CobolNode, depth: number, opts: EmitOptions, lines: string[]): void {
  const indent = ' '.repeat((opts.indentPerLevel ?? 1) * depth);
  const level = String(node.level).padStart(2, '0');
  const clauses = clausesFor(node);
  const body = `${indent}${level} ${node.name}${clauses ? ' ' + clauses : ''}.`;
  lines.push(body);
  for (const child of node.children) emitNode(child, depth + 1, opts, lines);
}

/** Serialize one or more record trees into copybook text. */
export function emitCopybook(roots: CobolNode[], opts: EmitOptions = {}): string {
  const bodyLines: string[] = [];
  for (const root of roots) emitNode(root, 0, opts, bodyLines);

  if (!opts.sequenceNumbers) return bodyLines.join('\n') + '\n';

  return (
    bodyLines
      .map((line, i) => {
        const seq = String((i + 1) * 100).padStart(6, '0');
        return `${seq} ${line}`;
      })
      .join('\n') + '\n'
  );
}
