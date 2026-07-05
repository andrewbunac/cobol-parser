import * as vscode from 'vscode';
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
        }
      },
      null,
      this.disposables,
    );
    this.update(document);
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
    const data = JSON.stringify({ rows, recordLength: parsed.layout.recordLength });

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
    <span class="muted" id="count"></span>
  </div>
  <div class="scroll">
  <table>
    <thead><tr>
      <th>Field</th><th>Lvl</th><th>Start</th><th>End</th><th>Len</th>
      <th>PIC</th><th>Usage</th><th>Occurs</th><th>Redefines</th>
    </tr></thead>
    <tbody id="rows"></tbody>
  </table>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const DATA = ${data};
    document.getElementById('summary').textContent =
      DATA.rows.length + ' fields · record length ' + DATA.recordLength + ' bytes';

    function draw(filter) {
      const tbody = document.getElementById('rows');
      tbody.innerHTML = '';
      const f = (filter || '').toLowerCase();
      let shown = 0;
      for (const r of DATA.rows) {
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
          '<td class="num">' + r.occurs + '</td>' +
          '<td>' + escapeHtml(r.redefines) + '</td>';
        tbody.appendChild(tr);
      }
      document.getElementById('count').textContent = shown + ' shown';
    }
    function escapeHtml(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
    document.getElementById('search').addEventListener('input', e => draw(e.target.value));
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
