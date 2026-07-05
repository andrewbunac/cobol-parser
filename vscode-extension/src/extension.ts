import * as vscode from 'vscode';
import { isCopybookDocument, pickCopybookDocument } from './copybookService';
import { CopybookHoverProvider } from './hoverProvider';
import { FieldsTreeProvider } from './fieldsTreeProvider';
import { LayoutPanel } from './layoutPanel';
import { DataEditorPanel } from './dataEditorPanel';
import { CopybookEditorPanel } from './copybookEditorPanel';
import { MigrateDataPanel } from './migrateDataPanel';

export function activate(context: vscode.ExtensionContext): void {
  const treeProvider = new FieldsTreeProvider();

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('cobolCopybookFields', treeProvider),

    // Hover provider for copybook fields (Feature 1, inline).
    vscode.languages.registerHoverProvider(
      [{ language: 'cobol-copybook' }, { pattern: '**/*.{cbl,cpy,cpb,cob}' }],
      new CopybookHoverProvider(),
    ),

    // Feature 1: layout webview.
    vscode.commands.registerCommand('cobolCopybook.showLayout', async () => {
      const doc = await pickCopybookDocument();
      if (!doc) return;
      LayoutPanel.show(doc);
      treeProvider.refreshFrom(doc);
    }),

    // Features 2 & 3: data editor.
    vscode.commands.registerCommand('cobolCopybook.openDataEditor', async () => {
      const doc = await pickCopybookDocument();
      if (!doc) return;
      await DataEditorPanel.open(doc);
    }),

    // Feature 4: copybook structural editor.
    vscode.commands.registerCommand('cobolCopybook.editCopybook', async () => {
      const doc = await pickCopybookDocument();
      if (!doc) return;
      CopybookEditorPanel.open(doc);
    }),

    // Feature 5: migrate data between two copybook files. From a context menu the
    // clicked copybook becomes FROM; from the palette both are picked via dialogs.
    vscode.commands.registerCommand('cobolCopybook.migrateData', async (uri?: vscode.Uri) => {
      await MigrateDataPanel.open(uri);
    }),

    // Keep the fields tree in sync with the active copybook.
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor && isCopybookDocument(editor.document)) treeProvider.refreshFrom(editor.document);
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      const active = vscode.window.activeTextEditor?.document;
      if (active && e.document === active && isCopybookDocument(active)) {
        treeProvider.refreshFrom(active);
      }
    }),
  );

  // Prime the tree from whatever is already open.
  const active = vscode.window.activeTextEditor?.document;
  if (active && isCopybookDocument(active)) treeProvider.refreshFrom(active);
}

export function deactivate(): void {
  /* no-op */
}
