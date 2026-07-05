import * as vscode from 'vscode';
import * as path from 'node:path';
import { expandLayout, layoutToCsv, occurrenceLabel } from '@cobol-parser/core';
import { parseText, type ParsedCopybook } from './copybookService';
import { BASE_CSS, getNonce } from './webviewCommon';

/**
 * Feature 1: a webview showing the full parsed field table with byte positions,
 * searchable. Reveals the source line when a row is clicked.
 */
export class LayoutPanel {
  private static current: LayoutPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];

  static show(document: vscode.TextDocument): void {
    const column = vscode.ViewColumn.Beside;
    if (LayoutPanel.current) {
      LayoutPanel.current.panel.reveal(column);
      LayoutPanel.current.update(document);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'cobolCopybookLayout',
      'Copybook Layout',
      column,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    LayoutPanel.current = new LayoutPanel(panel, document);
  }

  private constructor(panel: vscode.WebviewPanel, private document: vscode.TextDocument) {
    this.panel = panel;
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage(
      (msg) => {
        if (msg.type === 'reveal' && typeof msg.line === 'number') {
          vscode.window.showTextDocument(this.document, {
            selection: new vscode.Range(msg.line, 0, msg.line, 0),
            viewColumn: vscode.ViewColumn.One,
          });
        } else if (msg.type === 'exportCsv') {
          void this.exportCsv();
        }
      },
      null,
      this.disposables,
    );
    this.update(document);
  }

  /** Write the per-occurrence layout as CSV — the file Excel formulas parse
   *  fixed-width records with (start/end are absolute for EVERY occurrence). */
  private async exportCsv(): Promise<void> {
    let csv: string;
    try {
      const parsed = parseText(this.document.getText());
      csv = layoutToCsv(expandLayout(parsed.roots[0]));
    } catch (e) {
      vscode.window.showErrorMessage(`Copybook parse error: ${e instanceof Error ? e.message : e}`);
      return;
    }
    const src = path.parse(this.document.uri.fsPath);
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(src.dir, `${src.name}-layout.csv`)),
      filters: { CSV: ['csv'] },
    });
    if (!target) return;
    await vscode.workspace.fs.writeFile(target, Buffer.from(csv, 'utf8'));
    vscode.window.showInformationMessage(`Layout CSV saved: ${path.basename(target.fsPath)}`);
  }

  private update(document: vscode.TextDocument): void {
    this.document = document;
    let parsed: ParsedCopybook;
    try {
      parsed = parseText(document.getText());
    } catch (e) {
      this.panel.webview.html = this.errorHtml(String(e instanceof Error ? e.message : e));
      return;
    }
    this.panel.title = `Layout · ${vscode.workspace.asRelativePath(document.uri)}`;
    this.panel.webview.html = this.render(parsed);
  }

  private render(parsed: ParsedCopybook): string {
    const nonce = getNonce();
    const rows = parsed.layout.fields.map((f) => ({
      name: f.name,
      indent: f.depth,
      level: f.level,
      start: f.start,
      end: f.end,
      length: f.length,
      pic: f.pic ?? '',
      usage: f.usage,
      occurs: f.occurs ?? '',
      redefines: f.redefines ?? '',
      isGroup: f.isGroup,
      line: f.node.sourceLine ?? -1,
    }));
    const expandedRows = expandLayout(parsed.roots[0]).map((r) => ({
      name: r.name,
      indent: r.depth,
      level: r.level,
      start: r.start,
      end: r.end,
      length: r.length,
      pic: r.pic ?? '',
      usage: r.usage,
      occurrence: occurrenceLabel(r.occurrence),
      redefines: r.redefines ?? '',
      isGroup: r.isGroup,
      line: r.sourceLine ?? -1,
    }));
    const data = JSON.stringify({ rows, expandedRows, recordLength: parsed.layout.recordLength });

    return /* html */ `<!DOCTYPE html>
<html><head><meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<style>${BASE_CSS}
  td.name { white-space: nowrap; }
  tr.clickable { cursor: pointer; }
  tr.clickable:hover td { background: var(--vscode-list-hoverBackground); }
</style></head>
<body>
  <h1>Copybook Layout</h1>
  <div class="muted" id="summary"></div>
  <div class="toolbar">
    <input class="search" id="search" placeholder="Filter fields…" />
    <label style="display:flex;align-items:center;gap:4px;white-space:nowrap">
      <input type="checkbox" id="expand" /> Expand OCCURS
    </label>
    <button class="secondary" id="export-csv" title="Per-occurrence rows with absolute start/end — ready for Excel MID() formulas">Download CSV…</button>
    <span class="muted" id="count"></span>
  </div>
  <div class="scroll">
  <table>
    <thead><tr id="head"></tr></thead>
    <tbody id="rows"></tbody>
  </table>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const DATA = ${data};
    document.getElementById('summary').textContent =
      DATA.rows.length + ' fields · record length ' + DATA.recordLength + ' bytes';

    function draw(filter) {
      const expanded = document.getElementById('expand').checked;
      const rows = expanded ? DATA.expandedRows : DATA.rows;
      document.getElementById('head').innerHTML =
        '<th>Field</th><th>Lvl</th><th>Start</th><th>End</th><th>Len</th><th>PIC</th><th>Usage</th>' +
        (expanded ? '<th>Occurrence</th>' : '<th>Occurs</th>') + '<th>Redefines</th>';
      const tbody = document.getElementById('rows');
      tbody.innerHTML = '';
      const f = (filter || '').toLowerCase();
      let shown = 0;
      for (const r of rows) {
        if (f && !r.name.toLowerCase().includes(f) && !String(r.pic).toLowerCase().includes(f)) continue;
        shown++;
        const tr = document.createElement('tr');
        if (r.line >= 0) { tr.className = 'clickable'; tr.onclick = () => vscode.postMessage({type:'reveal', line:r.line}); }
        if (r.isGroup) tr.classList.add('group-row');
        const pad = '&nbsp;&nbsp;'.repeat(r.indent);
        tr.innerHTML =
          '<td class="name">' + pad + escapeHtml(r.name) + '</td>' +
          '<td class="num">' + r.level + '</td>' +
          '<td class="num">' + r.start + '</td>' +
          '<td class="num">' + r.end + '</td>' +
          '<td class="num">' + r.length + '</td>' +
          '<td class="mono">' + escapeHtml(r.pic) + '</td>' +
          '<td>' + escapeHtml(r.usage) + '</td>' +
          (expanded
            ? '<td>' + escapeHtml(r.occurrence) + '</td>'
            : '<td class="num">' + r.occurs + '</td>') +
          '<td>' + escapeHtml(r.redefines) + '</td>';
        tbody.appendChild(tr);
      }
      document.getElementById('count').textContent = shown + ' shown';
    }
    function escapeHtml(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
    document.getElementById('search').addEventListener('input', e => draw(e.target.value));
    document.getElementById('expand').addEventListener('change', () =>
      draw(document.getElementById('search').value));
    document.getElementById('export-csv').addEventListener('click', () =>
      vscode.postMessage({ type: 'exportCsv' }));
    draw('');
  </script>
</body></html>`;
  }

  private errorHtml(message: string): string {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"/><style>${BASE_CSS}</style></head>
      <body><h1>Cannot parse copybook</h1><p class="muted">${message.replace(/[<>&]/g, '')}</p></body></html>`;
  }

  private dispose(): void {
    LayoutPanel.current = undefined;
    this.panel.dispose();
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}
