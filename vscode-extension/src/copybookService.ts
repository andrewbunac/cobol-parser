import * as vscode from 'vscode';
import {
  parseCopybook,
  computeLayout,
  type CobolNode,
  type LayoutResult,
  type LayoutField,
} from '@cobol-parser/core';

const COPYBOOK_EXTS = ['.cbl', '.cpy', '.cpb', '.cob'];

export function isCopybookDocument(doc: vscode.TextDocument): boolean {
  if (doc.languageId === 'cobol-copybook') return true;
  return COPYBOOK_EXTS.some((e) => doc.fileName.toLowerCase().endsWith(e));
}

export interface ParsedCopybook {
  roots: CobolNode[];
  layout: LayoutResult;
  /** Map from field name to the source line (0-based) it was declared on. */
  lineByName: Map<string, number>;
}

/** Parse copybook text and compute the layout of its first record. */
export function parseText(text: string): ParsedCopybook {
  const roots = parseCopybook(text);
  if (roots.length === 0) {
    throw new Error('No level-01 record found in this copybook.');
  }
  const layout = computeLayout(roots[0]);
  const lineByName = new Map<string, number>();
  for (const f of layout.fields) {
    if (f.node.sourceLine !== undefined && !lineByName.has(f.name)) {
      lineByName.set(f.name, f.node.sourceLine);
    }
  }
  return { roots, layout, lineByName };
}

/** Find the layout field whose declaration covers a given document position. */
export function fieldAtPosition(
  parsed: ParsedCopybook,
  line: number,
): LayoutField | undefined {
  return parsed.layout.fields.find((f) => f.node.sourceLine === line);
}

/** Locate the active copybook document, or prompt the user to pick one. */
export async function pickCopybookDocument(): Promise<vscode.TextDocument | undefined> {
  const active = vscode.window.activeTextEditor?.document;
  if (active && isCopybookDocument(active)) return active;

  const uris = await vscode.window.showOpenDialog({
    canSelectMany: false,
    openLabel: 'Select copybook',
    filters: { Copybook: ['cbl', 'cpy', 'cpb', 'cob'] },
  });
  if (!uris || uris.length === 0) return undefined;
  return vscode.workspace.openTextDocument(uris[0]);
}
