import * as vscode from 'vscode';
import { isCopybookDocument, parseText } from './copybookService';
import type { CobolNode } from '@cobol-parser/core';

/**
 * Feature 1 (Explorer tree): mirrors the copybook hierarchy with byte positions.
 * Clicking a field reveals its declaration line in the editor.
 */
export class FieldsTreeProvider implements vscode.TreeDataProvider<CobolNode> {
  private readonly _onDidChange = new vscode.EventEmitter<CobolNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  private roots: CobolNode[] = [];
  private docUri: vscode.Uri | undefined;

  refreshFrom(document: vscode.TextDocument | undefined): void {
    if (document && isCopybookDocument(document)) {
      try {
        this.roots = parseText(document.getText()).roots;
        this.docUri = document.uri;
        vscode.commands.executeCommand('setContext', 'cobolCopybook.hasLayout', true);
      } catch {
        this.roots = [];
      }
    } else {
      this.roots = [];
    }
    this._onDidChange.fire(undefined);
  }

  getTreeItem(node: CobolNode): vscode.TreeItem {
    const pos = node.position;
    const item = new vscode.TreeItem(
      node.name,
      node.children.length > 0
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.None,
    );
    if (pos) {
      item.description =
        pos.length === 1 ? `${pos.start}` : `${pos.start}–${pos.end} (${pos.length})`;
    }
    const bits: string[] = [];
    if (node.picture) bits.push(`PIC ${node.picture.raw} ${node.usage}`);
    if (node.occurs) bits.push(`OCCURS ${node.occurs.count}`);
    if (node.redefines) bits.push(`REDEFINES ${node.redefines}`);
    item.tooltip = bits.join(' · ');
    item.iconPath = new vscode.ThemeIcon(node.children.length > 0 ? 'symbol-structure' : 'symbol-field');
    if (this.docUri && node.sourceLine !== undefined) {
      item.command = {
        command: 'vscode.open',
        title: 'Reveal',
        arguments: [
          this.docUri,
          { selection: new vscode.Range(node.sourceLine, 0, node.sourceLine, 0) },
        ],
      };
    }
    return item;
  }

  getChildren(node?: CobolNode): CobolNode[] {
    return node ? node.children : this.roots;
  }
}
