import * as vscode from 'vscode';
import * as path from 'node:path';
import {
  CopybookModel,
  computeLayout,
  parseCopybook,
  isGroup,
  decodeRecord,
  splitRecords,
  migrateRecord,
  migrateBuffer,
  findNewFields,
  defaultFieldValue,
  type LayoutField,
  type InsertPosition,
  type Usage,
  type CobolNode,
  type RecordValue,
} from '@cobol-parser/core';
import { BASE_CSS, getNonce } from './webviewCommon';

const USAGES: Usage[] = ['DISPLAY', 'COMP-3', 'COMP', 'COMP-1', 'COMP-2'];

/** One data file attached for migration preview, snapshotted against the copybook
 *  document's text as it was when the file was attached (the "old" layout). */
interface AttachedFile {
  uri: vscode.Uri;
  label: string;
  oldRoot: CobolNode;
  oldRecordLength: number;
  data: Buffer;
  recordCount: number;
  trailingBytes: number;
}

interface PreviewRow {
  label: string;
  depth: number;
  pic: string;
  isGroup: boolean;
  isNew: boolean;
  values: string[];
}

/** Flatten a migrated value tree into display rows (group headers before children,
 *  OCCURS expanded with "[k]" labels) — mirrors dataEditorPanel's collectLeaves. */
function flattenForPreview(root: CobolNode, values: RecordValue[], newFieldNames: Set<string>): PreviewRow[] {
  const rows: PreviewRow[] = [];
  const walk = (node: CobolNode, recVals: (RecordValue | undefined)[], label: string, depth: number): void => {
    if (isGroup(node)) {
      rows.push({ label, depth, pic: '', isGroup: true, isNew: false, values: [] });
      for (const child of node.children) {
        if (child.redefines) continue;
        if (child.occurs) {
          for (let k = 0; k < child.occurs.count; k++) {
            const childVals = recVals.map((v) => {
              const arr = (v as Record<string, RecordValue>)?.[child.name];
              return Array.isArray(arr) ? arr[k] : undefined;
            });
            walk(child, childVals, `${child.name}[${k + 1}]`, depth + 1);
          }
        } else {
          const childVals = recVals.map((v) => (v as Record<string, RecordValue>)?.[child.name]);
          walk(child, childVals, child.name, depth + 1);
        }
      }
      return;
    }
    rows.push({
      label,
      depth,
      pic: node.picture?.raw ?? '',
      isGroup: false,
      isNew: newFieldNames.has(node.name),
      values: recVals.map((v) => (typeof v === 'string' ? v : '')),
    });
  };
  walk(root, values, root.name, 0);
  return rows;
}

/**
 * Feature 4: structural copybook editor. Edits the parsed model (change type,
 * rename, insert/delete fields), re-lays-out live, and writes the regenerated
 * copybook back to the source document on demand. Also previews and migrates
 * attached fixed-width data files against the live (edited) layout.
 */
export class CopybookEditorPanel {
  private static readonly PREVIEW_RECORDS = 20;
  private static outputChannelInstance: vscode.OutputChannel | undefined;

  private static outputChannel(): vscode.OutputChannel {
    if (!CopybookEditorPanel.outputChannelInstance) {
      CopybookEditorPanel.outputChannelInstance = vscode.window.createOutputChannel('COBOL Migration');
    }
    return CopybookEditorPanel.outputChannelInstance;
  }

  private readonly panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];
  private model: CopybookModel;
  private attached: AttachedFile[] = [];
  private defaults: Record<string, string> = {};

  static open(document: vscode.TextDocument): void {
    let model: CopybookModel;
    try {
      model = CopybookModel.parse(document.getText());
      model.relayout();
    } catch (e) {
      vscode.window.showErrorMessage(`Copybook parse error: ${e instanceof Error ? e.message : e}`);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'cobolCopybookEditor',
      'Edit Copybook Layout',
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    new CopybookEditorPanel(panel, document, model);
  }

  private constructor(
    panel: vscode.WebviewPanel,
    private document: vscode.TextDocument,
    model: CopybookModel,
  ) {
    this.panel = panel;
    this.model = model;
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m), null, this.disposables);
    this.render();
  }

  private relayout(): void {
    this.model.relayout();
  }

  private onMessage(m: any): void {
    try {
      switch (m.type) {
        case 'update':
          this.model.update(m.name, m.changes);
          this.relayout();
          this.render();
          break;
        case 'delete':
          this.model.remove(m.name);
          this.relayout();
          this.render();
          break;
        case 'insert':
          this.model.insert(m.target, m.position as InsertPosition, m.spec);
          this.relayout();
          this.render();
          break;
        case 'write':
          void this.writeBack();
          break;
        case 'attachData':
          void this.attachData();
          break;
        case 'detachData':
          this.attached.splice(m.index, 1);
          this.render();
          break;
        case 'setDefault':
          this.defaults[m.field] = m.value;
          this.render();
          break;
        case 'saveMigrated':
          void this.saveMigrated();
          break;
      }
    } catch (e) {
      vscode.window.showErrorMessage(`Edit failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  private async writeBack(): Promise<void> {
    const text = this.model.toText({ sequenceNumbers: true, indentPerLevel: 1 });
    const edit = new vscode.WorkspaceEdit();
    const full = new vscode.Range(
      this.document.positionAt(0),
      this.document.positionAt(this.document.getText().length),
    );
    edit.replace(this.document.uri, full, text);
    const ok = await vscode.workspace.applyEdit(edit);
    if (ok) {
      vscode.window.showInformationMessage('Copybook updated. Review and save the document.');
    }
  }

  /** Snapshot the copybook document's CURRENT text as the "old" layout the attached
   *  file(s) match, then read and register each selected data file. */
  private async attachData(): Promise<void> {
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: true,
      openLabel: 'Attach data file(s)',
      filters: { 'Data file': ['dat', 'txt'], 'All files': ['*'] },
    });
    if (!uris || uris.length === 0) return;

    let oldRoot: CobolNode;
    try {
      const [root] = parseCopybook(this.document.getText());
      if (!root) throw new Error('No level-01 record found in this copybook.');
      oldRoot = root;
    } catch (e) {
      vscode.window.showErrorMessage(`Copybook parse error: ${e instanceof Error ? e.message : e}`);
      return;
    }
    const oldRecordLength = computeLayout(oldRoot).recordLength;

    for (const uri of uris) {
      const bytes = await vscode.workspace.fs.readFile(uri);
      const data = Buffer.from(bytes);
      const recordCount = oldRecordLength > 0 ? Math.floor(data.length / oldRecordLength) : 0;
      const trailingBytes = oldRecordLength > 0 ? data.length % oldRecordLength : data.length;
      if (recordCount === 0) {
        vscode.window.showWarningMessage(
          `${path.basename(uri.fsPath)}: shorter than one record (${data.length} < ${oldRecordLength} bytes).`,
        );
      }
      this.attached.push({
        uri,
        label: path.basename(uri.fsPath),
        oldRoot,
        oldRecordLength,
        data,
        recordCount,
        trailingBytes,
      });
    }
    this.render();
  }

  private async saveMigrated(): Promise<void> {
    const channel = CopybookEditorPanel.outputChannel();
    let filesWritten = 0;
    let totalRecords = 0;
    let totalWarnings = 0;

    for (const f of this.attached) {
      const result = migrateBuffer(f.oldRoot, this.model.roots[0], f.data, {
        renames: this.model.renames,
        defaults: this.defaults,
      });

      const parsed = path.parse(f.uri.fsPath);
      const outFsPath = path.join(parsed.dir, `${parsed.name}.migrated${parsed.ext}`);
      const outUri = vscode.Uri.file(outFsPath);

      let exists = true;
      try {
        await vscode.workspace.fs.stat(outUri);
      } catch {
        exists = false;
      }
      if (exists) {
        const choice = await vscode.window.showWarningMessage(
          `${path.basename(outFsPath)} exists. Overwrite?`,
          { modal: true },
          'Overwrite',
          'Skip',
        );
        if (choice !== 'Overwrite') continue;
      }

      await vscode.workspace.fs.writeFile(outUri, result.buffer);
      filesWritten++;
      totalRecords += result.recordCount;
      totalWarnings += result.warnings.length;
      for (const w of result.warnings) {
        channel.appendLine(`${f.label} · record ${w.record} · ${w.field}: ${w.message}`);
      }
    }

    if (filesWritten === 0) {
      vscode.window.showInformationMessage('No files were migrated.');
      return;
    }

    const summary = `Migrated ${filesWritten} file(s), ${totalRecords} record(s), ${totalWarnings} warning(s).`;
    if (totalWarnings > 0) {
      const choice = await vscode.window.showInformationMessage(summary, 'Show warnings');
      if (choice === 'Show warnings') channel.show();
    } else {
      vscode.window.showInformationMessage(summary);
    }
  }

  private fields(): LayoutField[] {
    // Recompute a fresh flat field list for the first record.
    const layout = computeLayout(this.model.roots[0]);
    return layout.fields;
  }

  /** Preview payload: new fields (with an editable default) and, per attached file,
   *  the first PREVIEW_RECORDS records migrated against the live layout. Never
   *  migrates a whole file here — full migration happens only in saveMigrated(). */
  private migrationPreview(): {
    newFields: { name: string; pic: string; value: string }[];
    previewLimit: number;
    files: {
      label: string;
      recordCount: number;
      trailingBytes: number;
      oldLen: number;
      newLen: number;
      warningCount: number;
      rows: PreviewRow[];
    }[];
  } {
    const newRoot = this.model.roots[0];
    const newLen = computeLayout(newRoot).recordLength;

    const nodeByName = new Map<string, CobolNode>();
    const collectNodes = (node: CobolNode): void => {
      if (isGroup(node)) {
        for (const child of node.children) collectNodes(child);
        return;
      }
      nodeByName.set(node.name, node);
    };
    collectNodes(newRoot);

    const newFieldNames = new Set<string>();
    for (const f of this.attached) {
      for (const name of findNewFields(f.oldRoot, newRoot, this.model.renames)) newFieldNames.add(name);
    }
    const newFields = Array.from(newFieldNames).map((name) => {
      const node = nodeByName.get(name);
      const value = this.defaults[name] ?? (node ? defaultFieldValue(node) : '');
      return { name, pic: node?.picture?.raw ?? '', value };
    });

    const files = this.attached.map((f) => {
      const records = splitRecords(f.data, f.oldRecordLength).slice(0, CopybookEditorPanel.PREVIEW_RECORDS);
      let warningCount = 0;
      const migratedValues = records.map((rec) => {
        const oldValue = decodeRecord(f.oldRoot, rec, { includeRedefines: false });
        return migrateRecord(f.oldRoot, newRoot, oldValue, {
          renames: this.model.renames,
          defaults: this.defaults,
          onWarning: () => {
            warningCount++;
          },
        });
      });
      const rows = flattenForPreview(newRoot, migratedValues, newFieldNames);
      return {
        label: f.label,
        recordCount: f.recordCount,
        trailingBytes: f.trailingBytes,
        oldLen: f.oldRecordLength,
        newLen,
        warningCount,
        rows,
      };
    });

    return { newFields, previewLimit: CopybookEditorPanel.PREVIEW_RECORDS, files };
  }

  private render(): void {
    const nonce = getNonce();
    const fields = this.fields();
    const rows = fields.map((f) => ({
      name: f.name,
      depth: f.depth,
      level: f.level,
      start: f.start,
      end: f.end,
      length: f.length,
      pic: f.pic ?? '',
      usage: f.usage,
      occurs: f.occurs ?? 0,
      isGroup: f.isGroup,
      redefines: f.redefines ?? '',
    }));
    const preview = this.model.toText({ sequenceNumbers: true });
    const migration = this.migrationPreview();
    const data = JSON.stringify({ rows, usages: USAGES, preview, migration });

    this.panel.webview.html = /* html */ `<!DOCTYPE html>
<html><head><meta charset="utf-8"/>
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<style>${BASE_CSS}
  td input, td select { width: 100%; }
  td.name input { width: 100%; }
  .actions button { padding: 2px 6px; margin-right: 4px; }
  pre { background: var(--vscode-textCodeBlock-background); padding: 10px; overflow:auto; border-radius:4px; }
  fieldset { border: 1px solid var(--vscode-panel-border); border-radius: 4px; margin: 12px 0; }
  legend { padding: 0 6px; }
  .addgrid { display: grid; grid-template-columns: repeat(6, auto) 1fr; gap: 6px; align-items: end; }
  .addgrid label { display:flex; flex-direction:column; font-size:0.85em; gap:2px; color: var(--vscode-descriptionForeground); }
  .new-field { background: var(--vscode-diffEditor-insertedTextBackground, rgba(80,160,80,.25)); }
  #migration-files td.mono { white-space: nowrap; }
</style></head>
<body>
  <h1>Edit Copybook Layout</h1>
  <div class="muted">Change a field's type, rename it, adjust OCCURS, insert or delete fields. Positions recompute live.</div>
  <div class="toolbar">
    <button id="write">Write to copybook document</button>
  </div>
  <div class="scroll">
  <table>
    <thead><tr>
      <th>Field</th><th>Start–End</th><th>Len</th><th>PIC</th><th>Usage</th><th>Occurs</th><th></th>
    </tr></thead>
    <tbody id="rows"></tbody>
  </table>
  </div>

  <fieldset>
    <legend>Insert a new field</legend>
    <div class="addgrid">
      <label>Relative to<select id="add-target"></select></label>
      <label>Position<select id="add-pos">
        <option value="after">after</option>
        <option value="before">before</option>
        <option value="firstChild">as first child</option>
        <option value="lastChild">as last child</option>
      </select></label>
      <label>Level<input id="add-level" type="number" value="3" style="width:60px" /></label>
      <label>Name<input id="add-name" placeholder="NEW-FIELD" /></label>
      <label>PIC<input id="add-pic" placeholder="X(10)" /></label>
      <label>Usage<select id="add-usage"></select></label>
      <label>Occurs<input id="add-occurs" type="number" value="0" style="width:70px" /></label>
    </div>
    <div style="margin-top:8px"><button id="add-btn">Insert field</button></div>
  </fieldset>

  <fieldset>
    <legend>Data migration</legend>
    <div class="muted">Attach fixed-width data files to preview them against the layout above, and save migrated
      copies once you're happy. Attach files <strong>before</strong> clicking "Write to copybook document" — once
      written, old and new layouts are identical and there is nothing to migrate.</div>
    <div class="toolbar">
      <button class="secondary" id="attach">Attach data file(s)…</button>
      <button id="save-migrated">Save migrated data file(s)…</button>
    </div>
    <div id="new-fields"></div>
    <div id="migration-files"></div>
  </fieldset>

  <h2>Copybook preview</h2>
  <pre id="preview" class="mono"></pre>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const DATA = ${data};

    function escapeHtml(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
    function usageOptions(sel){ return DATA.usages.map(u => '<option'+(u===sel?' selected':'')+'>'+u+'</option>').join(''); }

    // Field table
    const tbody = document.getElementById('rows');
    for (const r of DATA.rows) {
      const tr = document.createElement('tr');
      if (r.isGroup) tr.classList.add('group-row');
      const pad = '&nbsp;&nbsp;'.repeat(r.depth);
      tr.innerHTML =
        '<td class="name">' + pad + '<input value="'+escapeHtml(r.name)+'" data-f="name" /></td>' +
        '<td class="num">' + r.start + '–' + r.end + '</td>' +
        '<td class="num">' + r.length + '</td>' +
        '<td><input class="mono" value="'+escapeHtml(r.pic)+'" data-f="pic" placeholder="(group)" /></td>' +
        '<td><select data-f="usage">'+usageOptions(r.usage)+'</select></td>' +
        '<td><input type="number" value="'+(r.occurs||0)+'" data-f="occurs" style="width:70px"/></td>' +
        '<td class="actions"><button data-del="1">Delete</button></td>';
      const origName = r.name;
      tr.querySelectorAll('[data-f]').forEach(el => {
        el.addEventListener('change', () => {
          const changes = {};
          const field = el.getAttribute('data-f');
          if (field === 'name') changes.name = el.value;
          else if (field === 'pic') changes.pic = el.value;
          else if (field === 'usage') changes.usage = el.value;
          else if (field === 'occurs') changes.occurs = Number(el.value) || 0;
          vscode.postMessage({ type:'update', name: origName, changes });
        });
      });
      tr.querySelector('[data-del]').addEventListener('click', () =>
        vscode.postMessage({ type:'delete', name: origName }));
      tbody.appendChild(tr);
    }

    // Insert form
    const targetSel = document.getElementById('add-target');
    targetSel.innerHTML = DATA.rows.map(r => '<option>'+escapeHtml(r.name)+'</option>').join('');
    document.getElementById('add-usage').innerHTML = usageOptions('DISPLAY');
    document.getElementById('add-btn').addEventListener('click', () => {
      const occ = Number(document.getElementById('add-occurs').value)||0;
      const pic = document.getElementById('add-pic').value.trim();
      vscode.postMessage({ type:'insert',
        target: targetSel.value,
        position: document.getElementById('add-pos').value,
        spec: {
          name: document.getElementById('add-name').value.trim() || 'NEW-FIELD',
          level: Number(document.getElementById('add-level').value)||3,
          pic: pic || undefined,
          usage: document.getElementById('add-usage').value,
          occurs: occ || undefined
        }
      });
    });

    // Data migration section
    document.getElementById('attach').addEventListener('click', () => vscode.postMessage({ type: 'attachData' }));
    const saveBtn = document.getElementById('save-migrated');
    saveBtn.style.display = DATA.migration.files.length > 0 ? '' : 'none';
    saveBtn.addEventListener('click', () => vscode.postMessage({ type: 'saveMigrated' }));

    const newFieldsDiv = document.getElementById('new-fields');
    if (DATA.migration.newFields.length > 0) {
      let html = '<div class="muted" style="margin:8px 0 4px">New fields — type a default once; it is applied to every record in every attached file.</div>';
      html += '<table><thead><tr><th>Field</th><th>PIC</th><th>Default value</th></tr></thead><tbody>';
      for (const nf of DATA.migration.newFields) {
        html += '<tr class="new-field"><td>'+escapeHtml(nf.name)+'</td><td class="mono">'+escapeHtml(nf.pic)+'</td>' +
          '<td><input value="'+escapeHtml(nf.value)+'" data-default="'+escapeHtml(nf.name)+'" /></td></tr>';
      }
      html += '</tbody></table>';
      newFieldsDiv.innerHTML = html;
      newFieldsDiv.querySelectorAll('[data-default]').forEach(el => {
        el.addEventListener('change', () => vscode.postMessage({
          type: 'setDefault', field: el.getAttribute('data-default'), value: el.value,
        }));
      });
    } else {
      newFieldsDiv.innerHTML = '';
    }

    const filesDiv = document.getElementById('migration-files');
    if (DATA.migration.files.length === 0) {
      filesDiv.innerHTML = '<div class="muted" style="margin-top:8px">No data files attached yet.</div>';
    } else {
      let html = '';
      DATA.migration.files.forEach((f, fi) => {
        const previewCols = f.rows.length ? Math.min(f.rows[0].values.length, 8) : 0;
        html += '<div style="margin-top:12px">';
        html += '<div><strong>'+escapeHtml(f.label)+'</strong> &middot; '+f.recordCount+' record(s) &middot; '+
          f.oldLen+' → '+f.newLen+' bytes &middot; '+f.warningCount+' warning(s) in preview &middot; '+
          '<button class="secondary" data-detach="'+fi+'">Detach</button></div>';
        if (f.trailingBytes > 0) {
          html += '<div class="muted">'+f.trailingBytes+' trailing byte(s) ignored (not a full record).</div>';
        }
        html += '<div class="scroll"><table><thead><tr><th>Field</th><th>PIC</th>';
        for (let c = 0; c < previewCols; c++) html += '<th>Rec '+(c+1)+'</th>';
        html += '</tr></thead><tbody>';
        for (const r of f.rows) {
          const pad = 'style="padding-left:'+(r.depth*12)+'px"';
          if (r.isGroup) {
            html += '<tr class="group-row"><td '+pad+'>'+escapeHtml(r.label)+'</td><td></td>';
            for (let c = 0; c < previewCols; c++) html += '<td></td>';
            html += '</tr>';
            continue;
          }
          html += '<tr'+(r.isNew ? ' class="new-field"' : '')+'><td '+pad+'>'+escapeHtml(r.label)+'</td>' +
            '<td class="mono">'+escapeHtml(r.pic)+'</td>';
          for (let c = 0; c < previewCols; c++) html += '<td class="mono">'+escapeHtml(r.values[c] ?? '')+'</td>';
          html += '</tr>';
        }
        html += '</tbody></table></div></div>';
      });
      filesDiv.innerHTML = html;
      filesDiv.querySelectorAll('[data-detach]').forEach(el => {
        el.addEventListener('click', () =>
          vscode.postMessage({ type: 'detachData', index: Number(el.getAttribute('data-detach')) }));
      });
    }

    document.getElementById('preview').textContent = DATA.preview;
    document.getElementById('write').addEventListener('click', () => vscode.postMessage({type:'write'}));
  </script>
</body></html>`;
  }

  private dispose(): void {
    this.panel.dispose();
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}
