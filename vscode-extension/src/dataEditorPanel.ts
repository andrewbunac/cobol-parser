import * as vscode from 'vscode';
import {
  decodeRecord,
  encodeRecord,
  splitRecords,
  generateSample,
  isGroup,
  type CobolNode,
  type RecordValue,
} from '@cobol-parser/core';
import { parseText, type ParsedCopybook } from './copybookService';
import { BASE_CSS, getNonce } from './webviewCommon';

interface Leaf {
  /** Path of object keys / array indices to reach this value. */
  id: (string | number)[];
  label: string;
  depth: number;
  value: string;
  pic: string;
  usage: string;
  editable: boolean;
}

/** Collect leaves with group headers ordered before their children. */
function collectLeaves(root: CobolNode, value: RecordValue): Leaf[] {
  const out: Leaf[] = [];
  const walk = (node: CobolNode, val: RecordValue, path: (string | number)[], label: string, depth: number): void => {
    if (isGroup(node)) {
      out.push({ id: path, label, depth, value: '', pic: '', usage: '', editable: false });
      const obj = (val ?? {}) as Record<string, RecordValue>;
      for (const child of node.children) {
        if (child.redefines) continue;
        const childVal = obj[child.name];
        if (child.occurs) {
          const arr = Array.isArray(childVal) ? childVal : [];
          for (let k = 0; k < child.occurs.count; k++) {
            walk(child, arr[k], [...path, child.name, k], `${child.name}[${k + 1}]`, depth + 1);
          }
        } else {
          walk(child, childVal, [...path, child.name], child.name, depth + 1);
        }
      }
    } else {
      out.push({
        id: path,
        label,
        depth,
        value: typeof val === 'string' ? val : '',
        pic: node.picture?.raw ?? '',
        usage: node.usage,
        editable: true,
      });
    }
  };
  walk(root, value, [], root.name, 0);
  return out;
}

/** Apply an edit to a nested value object by path. */
function applyEdit(value: RecordValue, path: (string | number)[], newValue: string): void {
  let cur: any = value;
  for (let i = 0; i < path.length - 1; i++) cur = cur[path[i]];
  cur[path[path.length - 1]] = newValue;
}

export class DataEditorPanel {
  private static current: DataEditorPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];

  private parsed: ParsedCopybook;
  private records: RecordValue[] = [];
  private index = 0;
  /** Data file the records were loaded from; undefined when started from a generated sample. */
  private dataUri: vscode.Uri | undefined;

  static async open(copybookDoc: vscode.TextDocument): Promise<void> {
    let parsed: ParsedCopybook;
    try {
      parsed = parseText(copybookDoc.getText());
    } catch (e) {
      vscode.window.showErrorMessage(`Copybook parse error: ${e instanceof Error ? e.message : e}`);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'cobolDataEditor',
      'COBOL Data Editor',
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    DataEditorPanel.current = new DataEditorPanel(panel, copybookDoc, parsed);
    await DataEditorPanel.current.promptLoadOrGenerate();
  }

  private constructor(
    panel: vscode.WebviewPanel,
    private copybookDoc: vscode.TextDocument,
    parsed: ParsedCopybook,
  ) {
    this.panel = panel;
    this.parsed = parsed;
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m), null, this.disposables);
  }

  private get root(): CobolNode {
    return this.parsed.roots[0];
  }

  private async promptLoadOrGenerate(): Promise<void> {
    const choice = await vscode.window.showQuickPick(
      [
        { label: '$(file) Load a data file', id: 'load' },
        { label: '$(sparkle) Start from a generated sample record', id: 'generate' },
      ],
      { placeHolder: 'How do you want to start the data editor?' },
    );
    if (!choice || choice.id === 'generate') {
      this.records = [generateSample(this.root)];
      this.index = 0;
      this.render();
      return;
    }
    const uris = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Open data file' });
    if (!uris) {
      this.records = [generateSample(this.root)];
      this.render();
      return;
    }
    this.dataUri = uris[0];
    await this.loadDataFile(uris[0]);
    this.index = 0;
    this.render();
  }

  /** Read a data file from disk and decode it against the current layout. */
  private async loadDataFile(uri: vscode.Uri): Promise<void> {
    const bytes = await vscode.workspace.fs.readFile(uri);
    const buf = Buffer.from(bytes);
    const recLen = this.parsed.layout.recordLength;
    const recBufs = splitRecords(buf, recLen);
    if (recBufs.length === 0) {
      vscode.window.showWarningMessage(
        `Data file is shorter than one record (${buf.length} < ${recLen} bytes). Padding to one record.`,
      );
      const padded = Buffer.alloc(recLen, 0x20);
      buf.copy(padded);
      this.records = [decodeRecord(this.root, padded)];
    } else {
      this.records = recBufs.map((b) => decodeRecord(this.root, b));
    }
  }

  /** Re-parse the copybook (picking up source edits, saved or not) and re-read the
   *  data file from disk. Discards unsaved field edits, so it asks first. */
  private async reload(): Promise<void> {
    const target = this.dataUri
      ? `re-read ${vscode.workspace.asRelativePath(this.dataUri)}`
      : 'generate a fresh sample record';
    const choice = await vscode.window.showWarningMessage(
      `Reload re-parses the copybook and will ${target}. Unsaved edits in this editor are discarded. Continue?`,
      { modal: true },
      'Reload',
    );
    if (choice !== 'Reload') return;

    try {
      // Re-open by URI: returns the live document (with unsaved edits) when it is
      // still open, or re-reads it from disk when it has been closed.
      this.copybookDoc = await vscode.workspace.openTextDocument(this.copybookDoc.uri);
      this.parsed = parseText(this.copybookDoc.getText());
    } catch (e) {
      vscode.window.showErrorMessage(`Copybook parse error: ${e instanceof Error ? e.message : e}`);
      return;
    }

    if (this.dataUri) {
      try {
        await this.loadDataFile(this.dataUri);
      } catch (e) {
        vscode.window.showErrorMessage(
          `Cannot read ${vscode.workspace.asRelativePath(this.dataUri)}: ${e instanceof Error ? e.message : e}`,
        );
        return;
      }
    } else {
      this.records = [generateSample(this.root)];
    }
    this.index = Math.min(this.index, this.records.length - 1);
    this.render();
    vscode.window.showInformationMessage(
      `Reloaded: record length ${this.parsed.layout.recordLength} bytes, ${this.records.length} record(s).`,
    );
  }

  private onMessage(m: any): void {
    switch (m.type) {
      case 'edit':
        applyEdit(this.records[this.index], m.id, String(m.value));
        break;
      case 'select':
        this.index = Math.max(0, Math.min(this.records.length - 1, m.index));
        this.render();
        break;
      case 'generate':
        this.records[this.index] = generateSample(this.root, { random: true });
        this.render();
        break;
      case 'addRecord':
        this.records.push(generateSample(this.root));
        this.index = this.records.length - 1;
        this.render();
        break;
      case 'save':
        void this.save();
        break;
      case 'reload':
        void this.reload();
        break;
    }
  }

  private async save(): Promise<void> {
    const buffers = this.records.map((r) => encodeRecord(this.root, r));
    const out = Buffer.concat(buffers);
    const uri = await vscode.window.showSaveDialog({
      saveLabel: 'Save data file',
      filters: { 'Data file': ['dat', 'txt'] },
    });
    if (!uri) return;
    await vscode.workspace.fs.writeFile(uri, out);
    vscode.window.showInformationMessage(
      `Saved ${this.records.length} record(s) · ${out.length} bytes to ${vscode.workspace.asRelativePath(uri)}`,
    );
  }

  private render(): void {
    const leaves = collectLeaves(this.root, this.records[this.index]);
    const nonce = getNonce();
    const data = JSON.stringify({
      leaves,
      index: this.index,
      count: this.records.length,
      recordLength: this.parsed.layout.recordLength,
    });

    this.panel.webview.html = /* html */ `<!DOCTYPE html>
<html><head><meta charset="utf-8"/>
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<style>${BASE_CSS}
  .field-row { display: grid; grid-template-columns: 320px 1fr; gap: 8px; align-items: center; padding: 2px 0; }
  .field-row label { color: var(--vscode-foreground); }
  .field-row .meta { color: var(--vscode-descriptionForeground); font-size: 0.85em; }
  .grp { font-weight: 600; margin-top: 8px; color: var(--vscode-symbolIcon-structureForeground, var(--vscode-foreground)); }
  input.val { width: 100%; }
</style></head>
<body>
  <h1>COBOL Data Editor</h1>
  <div class="toolbar">
    <button class="secondary" id="prev">◀ Prev</button>
    <span class="muted" id="pos"></span>
    <button class="secondary" id="next">Next ▶</button>
    <button class="secondary" id="add">+ Add record</button>
    <button id="regen" class="secondary">Randomize record</button>
    <button id="reload" class="secondary" title="Re-parse the copybook and re-read the data file from disk">⟳ Reload</button>
    <span style="flex:1"></span>
    <button id="save">Save data file…</button>
  </div>
  <div id="form"></div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const DATA = ${data};
    const form = document.getElementById('form');
    document.getElementById('pos').textContent =
      'Record ' + (DATA.index+1) + ' of ' + DATA.count + ' · ' + DATA.recordLength + ' bytes';

    for (const leaf of DATA.leaves) {
      if (!leaf.editable) {
        const h = document.createElement('div');
        h.className = 'grp';
        h.style.marginLeft = (leaf.depth*12) + 'px';
        h.textContent = leaf.label;
        form.appendChild(h);
        continue;
      }
      const row = document.createElement('div');
      row.className = 'field-row';
      row.style.marginLeft = (leaf.depth*12) + 'px';
      const lab = document.createElement('label');
      lab.innerHTML = escapeHtml(leaf.label) + ' <span class="meta">' + escapeHtml(leaf.pic) +
        (leaf.usage !== 'DISPLAY' ? ' ' + escapeHtml(leaf.usage) : '') + '</span>';
      const inp = document.createElement('input');
      inp.className = 'val'; inp.value = leaf.value;
      inp.addEventListener('change', () => vscode.postMessage({ type:'edit', id: leaf.id, value: inp.value }));
      row.appendChild(lab); row.appendChild(inp);
      form.appendChild(row);
    }
    function escapeHtml(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
    document.getElementById('prev').onclick = () => vscode.postMessage({type:'select', index: DATA.index-1});
    document.getElementById('next').onclick = () => vscode.postMessage({type:'select', index: DATA.index+1});
    document.getElementById('add').onclick = () => vscode.postMessage({type:'addRecord'});
    document.getElementById('regen').onclick = () => vscode.postMessage({type:'generate'});
    document.getElementById('reload').onclick = () => vscode.postMessage({type:'reload'});
    document.getElementById('save').onclick = () => vscode.postMessage({type:'save'});
  </script>
</body></html>`;
  }

  private dispose(): void {
    DataEditorPanel.current = undefined;
    this.panel.dispose();
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}
