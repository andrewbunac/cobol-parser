import * as vscode from 'vscode';
import * as path from 'node:path';
import {
  parseCopybook,
  computeLayout,
  compareCopybooks,
  migrateRecord,
  migrateBuffer,
  findNewFields,
  defaultFieldValue,
  decodeRecord,
  splitRecords,
  isGroup,
  type CobolNode,
  type ComparisonResult,
  type RecordValue,
} from '@cobol-parser/core';
import { BASE_CSS, getNonce } from './webviewCommon';

/** One side of the migration: a parsed copybook file. */
interface CopybookSide {
  uri: vscode.Uri;
  label: string;
  root: CobolNode;
  recordLength: number;
}

interface DataFileState {
  uri: vscode.Uri;
  label: string;
  data: Buffer;
}

/** First-occurrence value of every named elementary field, keyed by name. */
function flattenFirst(
  node: CobolNode,
  value: RecordValue | undefined,
  map: Map<string, string> = new Map(),
): Map<string, string> {
  if (isGroup(node)) {
    const obj = (value ?? {}) as Record<string, RecordValue>;
    for (const child of node.children) {
      if (child.redefines) continue;
      let cv = obj[child.name];
      if (child.occurs && Array.isArray(cv)) cv = cv[0];
      flattenFirst(child, cv, map);
    }
    return map;
  }
  if (typeof value === 'string' && !node.isFiller && !map.has(node.name)) {
    map.set(node.name, value);
  }
  return map;
}

async function pickCopybookUri(title: string): Promise<vscode.Uri | undefined> {
  const uris = await vscode.window.showOpenDialog({
    canSelectMany: false,
    title,
    openLabel: 'Select copybook',
    filters: { Copybook: ['cbl', 'cpy', 'cpb', 'cob'] },
  });
  return uris?.[0];
}

/**
 * Feature 5: standalone data migration between two existing copybook files.
 * Compares FROM/TO copybooks (compare.ts), lets the user confirm rename
 * mappings and defaults for added fields, previews before/after values for
 * attached data files, and writes `.migrated` copies via migrateBuffer.
 */
export class MigrateDataPanel {
  private static readonly PREVIEW_RECORDS = 5;
  private static outputChannelInstance: vscode.OutputChannel | undefined;

  private static outputChannel(): vscode.OutputChannel {
    if (!MigrateDataPanel.outputChannelInstance) {
      MigrateDataPanel.outputChannelInstance = vscode.window.createOutputChannel('COBOL Migration');
    }
    return MigrateDataPanel.outputChannelInstance;
  }

  private readonly panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];
  private from: CopybookSide;
  private to: CopybookSide;
  private files: DataFileState[] = [];
  /** Confirmed rename mappings: NEW field name -> OLD field name. */
  private mappings = new Map<string, string>();
  private defaults: Record<string, string> = {};

  static async open(fromUri?: vscode.Uri): Promise<void> {
    const resolvedFrom =
      fromUri ?? (await pickCopybookUri('Copybook 1 of 2: FROM (matches the existing data)'));
    if (!resolvedFrom) return;
    const toUri = await pickCopybookUri('Copybook 2 of 2: TO (the new layout)');
    if (!toUri) return;

    const from = await MigrateDataPanel.loadSide(resolvedFrom);
    const to = await MigrateDataPanel.loadSide(toUri);
    if (!from || !to) return;

    const panel = vscode.window.createWebviewPanel(
      'cobolMigrateData',
      'COBOL: Migrate Data',
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    new MigrateDataPanel(panel, from, to);
  }

  private static async loadSide(uri: vscode.Uri): Promise<CopybookSide | undefined> {
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      const [root] = parseCopybook(Buffer.from(bytes).toString('utf8'));
      if (!root) throw new Error('No level-01 record found in this copybook.');
      const recordLength = computeLayout(root).recordLength;
      return { uri, label: path.basename(uri.fsPath), root, recordLength };
    } catch (e) {
      vscode.window.showErrorMessage(
        `${path.basename(uri.fsPath)}: ${e instanceof Error ? e.message : e}`,
      );
      return undefined;
    }
  }

  private constructor(panel: vscode.WebviewPanel, from: CopybookSide, to: CopybookSide) {
    this.panel = panel;
    this.from = from;
    this.to = to;
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage((m) => void this.onMessage(m), null, this.disposables);
    this.render();
  }

  private async onMessage(m: any): Promise<void> {
    try {
      switch (m.type) {
        case 'pickFrom': {
          const uri = await pickCopybookUri('Select FROM copybook (matches the existing data)');
          if (!uri) return;
          const side = await MigrateDataPanel.loadSide(uri);
          if (!side) return;
          this.from = side;
          this.mappings.clear();
          this.render();
          break;
        }
        case 'pickTo': {
          const uri = await pickCopybookUri('Select TO copybook (the new layout)');
          if (!uri) return;
          const side = await MigrateDataPanel.loadSide(uri);
          if (!side) return;
          this.to = side;
          this.mappings.clear();
          this.defaults = {};
          this.render();
          break;
        }
        case 'swap': {
          [this.from, this.to] = [this.to, this.from];
          this.mappings.clear();
          this.defaults = {};
          this.render();
          break;
        }
        case 'map':
          this.mappings.set(m.newName, m.oldName);
          this.render();
          break;
        case 'unmap':
          this.mappings.delete(m.newName);
          this.render();
          break;
        case 'acceptSuggestions': {
          const comparison = this.compare();
          for (const e of comparison.entries) {
            if (e.kind === 'added' && e.suggestedOldName) {
              this.mappings.set(e.name, e.suggestedOldName);
            }
          }
          this.render();
          break;
        }
        case 'attachData':
          await this.attachData();
          break;
        case 'detachData':
          this.files.splice(m.index, 1);
          this.render();
          break;
        case 'setDefault':
          this.defaults[m.field] = m.value;
          this.render();
          break;
        case 'migrate':
          await this.migrate();
          break;
      }
    } catch (e) {
      vscode.window.showErrorMessage(`Migrate Data: ${e instanceof Error ? e.message : e}`);
    }
  }

  private compare(): ComparisonResult {
    return compareCopybooks(this.from.root, this.to.root, { renames: this.mappings });
  }

  private async attachData(): Promise<void> {
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: true,
      title: 'Select data file(s) matching the FROM copybook',
      openLabel: 'Attach data file(s)',
      filters: { 'Data file': ['dat', 'txt'], 'All files': ['*'] },
    });
    if (!uris || uris.length === 0) return;
    for (const uri of uris) {
      const bytes = await vscode.workspace.fs.readFile(uri);
      this.files.push({ uri, label: path.basename(uri.fsPath), data: Buffer.from(bytes) });
    }
    this.render();
  }

  /** Sanity-check record 1 of a data file against the FROM layout: DISPLAY
   *  numeric fields whose raw bytes are not digit-like usually mean the wrong
   *  copybook (or a shifted layout) was selected. */
  private validateFile(data: Buffer): string[] {
    const oldLen = this.from.recordLength;
    if (data.length < oldLen) {
      return [`file is shorter than one record (${data.length} < ${oldLen} bytes)`];
    }
    const rec = data.subarray(0, oldLen);
    const issues: string[] = [];
    for (const f of computeLayout(this.from.root).fields) {
      if (f.isGroup || f.occurs || f.usage !== 'DISPLAY') continue;
      const pic = f.node.picture;
      if (!pic || pic.category !== 'numeric') continue;
      const raw = rec.subarray(f.start - 1, f.start - 1 + f.length).toString('latin1');
      const pattern = !pic.signed
        ? /^[0-9 ]*$/
        : f.node.signSeparate
          ? /^[+\-0-9 ]*$/
          : /^[0-9 ]*[0-9{}A-R ]$/;
      if (!pattern.test(raw)) {
        issues.push(`${f.name}: record 1 bytes '${raw}' don't look numeric (PIC ${pic.raw})`);
      }
    }
    if (issues.length > 5) {
      return [...issues.slice(0, 5), `… and ${issues.length - 5} more field(s)`];
    }
    return issues;
  }

  private async migrate(): Promise<void> {
    const channel = MigrateDataPanel.outputChannel();
    const report: object[] = [];
    let filesWritten = 0;
    let totalRecords = 0;
    let totalWarnings = 0;

    for (const f of this.files) {
      const result = migrateBuffer(this.from.root, this.to.root, f.data, {
        renames: this.mappings,
        defaults: this.defaults,
      });
      if (result.recordCount === 0) {
        vscode.window.showWarningMessage(
          `${f.label}: shorter than one record (${f.data.length} < ${result.oldRecordLength} bytes) — skipped.`,
        );
        continue;
      }

      const parsed = path.parse(f.uri.fsPath);
      const outUri = vscode.Uri.file(path.join(parsed.dir, `${parsed.name}.migrated${parsed.ext}`));
      let exists = true;
      try {
        await vscode.workspace.fs.stat(outUri);
      } catch {
        exists = false;
      }
      if (exists) {
        const choice = await vscode.window.showWarningMessage(
          `${path.basename(outUri.fsPath)} exists. Overwrite?`,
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
      report.push({
        input: f.uri.fsPath,
        output: outUri.fsPath,
        records: result.recordCount,
        oldRecordLength: result.oldRecordLength,
        newRecordLength: result.newRecordLength,
        trailingBytesIgnored: result.trailingBytes,
        warnings: result.warnings.map((w) => ({
          record: w.record,
          field: w.field,
          message: w.message,
        })),
      });
    }

    if (filesWritten === 0) {
      vscode.window.showInformationMessage('No files were migrated.');
      return;
    }

    const summary = `Migrated ${filesWritten} file(s), ${totalRecords} record(s), ${totalWarnings} warning(s).`;
    const actions = totalWarnings > 0 ? ['Show warnings', 'Save report…'] : ['Save report…'];
    const choice = await vscode.window.showInformationMessage(summary, ...actions);
    if (choice === 'Show warnings') channel.show();
    if (choice === 'Save report…') await this.saveReport(report);
  }

  /** Audit trail: what was migrated, with which mapping and defaults. */
  private async saveReport(fileReports: object[]): Promise<void> {
    const dir = path.dirname(this.files[0]?.uri.fsPath ?? this.from.uri.fsPath);
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(dir, 'migration-report.json')),
      filters: { JSON: ['json'] },
    });
    if (!target) return;
    const body = {
      migratedAt: new Date().toISOString(),
      fromCopybook: this.from.uri.fsPath,
      toCopybook: this.to.uri.fsPath,
      renameMappings: Object.fromEntries(this.mappings),
      defaults: this.defaults,
      files: fileReports,
    };
    await vscode.workspace.fs.writeFile(target, Buffer.from(JSON.stringify(body, null, 2)));
    vscode.window.showInformationMessage(`Report saved: ${path.basename(target.fsPath)}`);
  }

  /** Per-file preview: first PREVIEW_RECORDS records, before/after per diff row.
   *  Never migrates a whole file here — that happens only in migrate(). */
  private buildPreviews(comparison: ComparisonResult): {
    label: string;
    recordCount: number;
    trailingBytes: number;
    issues: string[];
    warningCount: number;
    shown: number;
    rows: { kind: string; label: string; pic: string; cells: { before: string | null; after: string | null }[] }[];
  }[] {
    const oldLen = this.from.recordLength;
    return this.files.map((f) => {
      const recordCount = oldLen > 0 ? Math.floor(f.data.length / oldLen) : 0;
      const trailingBytes = oldLen > 0 ? f.data.length % oldLen : f.data.length;
      const records = splitRecords(f.data, oldLen).slice(0, MigrateDataPanel.PREVIEW_RECORDS);
      let warningCount = 0;

      const oldFlats: Map<string, string>[] = [];
      const newFlats: Map<string, string>[] = [];
      for (const rec of records) {
        const oldValue = decodeRecord(this.from.root, rec, { includeRedefines: false });
        oldFlats.push(flattenFirst(this.from.root, oldValue));
        const migrated = migrateRecord(this.from.root, this.to.root, oldValue, {
          renames: this.mappings,
          defaults: this.defaults,
          onWarning: () => {
            warningCount++;
          },
        });
        newFlats.push(flattenFirst(this.to.root, migrated));
      }

      const rows = comparison.entries.map((e) => {
        const occ = e.new?.occurrences ?? e.old?.occurrences ?? 1;
        const label =
          e.kind === 'mapped' ? `${e.old!.name} → ${e.name}` : e.name + (occ > 1 ? ` [1 of ${occ}]` : '');
        return {
          kind: e.kind,
          label,
          pic: (e.new?.pic || e.old?.pic) ?? '',
          cells: records.map((_, i) => ({
            before: e.old ? (oldFlats[i].get(e.old.name) ?? '') : null,
            after: e.new ? (newFlats[i].get(e.name) ?? '') : null,
          })),
        };
      });

      return {
        label: f.label,
        recordCount,
        trailingBytes,
        issues: this.validateFile(f.data),
        warningCount,
        shown: records.length,
        rows,
      };
    });
  }

  private render(): void {
    const nonce = getNonce();
    const comparison = this.compare();

    const nodeByName = new Map<string, CobolNode>();
    const collectNodes = (node: CobolNode): void => {
      if (isGroup(node)) {
        for (const child of node.children) collectNodes(child);
        return;
      }
      nodeByName.set(node.name, node);
    };
    collectNodes(this.to.root);

    const newFieldNames = findNewFields(this.from.root, this.to.root, this.mappings);
    const newFields = newFieldNames.map((name) => {
      const node = nodeByName.get(name);
      return {
        name,
        pic: node?.picture?.raw ?? '',
        value: this.defaults[name] ?? (node ? defaultFieldValue(node) : ''),
      };
    });

    const removedNames = comparison.entries.filter((e) => e.kind === 'removed').map((e) => e.name);
    const suggestionCount = comparison.entries.filter(
      (e) => e.kind === 'added' && e.suggestedOldName,
    ).length;

    const compRows = comparison.entries.map((e) => ({
      kind: e.kind,
      name: e.name,
      oldName: e.old?.name ?? '',
      pic: (e.new?.pic || e.old?.pic) ?? '',
      changes: e.changes,
      risk: e.truncationRisk,
      suggested: e.suggestedOldName ?? '',
    }));

    const data = JSON.stringify({
      from: { label: this.from.label, recordLength: this.from.recordLength },
      to: { label: this.to.label, recordLength: this.to.recordLength },
      counts: comparison.counts,
      compRows,
      removedNames,
      suggestionCount,
      newFields,
      files: this.buildPreviews(comparison),
      previewLimit: MigrateDataPanel.PREVIEW_RECORDS,
    });

    this.panel.webview.html = /* html */ `<!DOCTYPE html>
<html><head><meta charset="utf-8"/>
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<style>${BASE_CSS}
  fieldset { border: 1px solid var(--vscode-panel-border); border-radius: 4px; margin: 12px 0; padding: 10px; }
  legend { padding: 0 6px; font-weight: 600; }
  .badge { display:inline-block; padding: 1px 7px; border-radius: 9px; font-size: 0.85em; margin-right: 4px; }
  .b-added { background: var(--vscode-diffEditor-insertedTextBackground, rgba(80,160,80,.3)); }
  .b-removed { background: var(--vscode-diffEditor-removedTextBackground, rgba(200,80,80,.3)); }
  .b-changed { background: var(--vscode-inputValidation-warningBackground, rgba(200,160,60,.3)); }
  .b-mapped { background: var(--vscode-editorInfo-background, rgba(80,120,200,.25)); }
  .b-unchanged { background: var(--vscode-editorWidget-background); }
  tr.r-added td { background: var(--vscode-diffEditor-insertedTextBackground, rgba(80,160,80,.18)); }
  tr.r-removed td { background: var(--vscode-diffEditor-removedTextBackground, rgba(200,80,80,.18)); }
  tr.r-removed td.val { text-decoration: line-through; opacity: 0.8; }
  .risk { color: var(--vscode-editorWarning-foreground, #cca700); }
  .arrow { color: var(--vscode-descriptionForeground); }
  .issue { color: var(--vscode-editorWarning-foreground, #cca700); }
  .cbrow { display: flex; gap: 16px; align-items: center; flex-wrap: wrap; }
  .cbrow .cb { display: flex; gap: 8px; align-items: baseline; }
  td.val { font-family: var(--vscode-editor-font-family, monospace); white-space: nowrap; }
</style></head>
<body>
  <h1>Migrate Data</h1>
  <div class="muted">Compare two copybooks, confirm field mappings, attach data files that match the
    FROM layout, review the before/after preview, then write migrated copies.</div>

  <fieldset>
    <legend>Copybooks</legend>
    <div class="cbrow">
      <div class="cb"><strong>FROM</strong> <span id="from-label"></span>
        <span class="muted" id="from-len"></span>
        <button class="secondary" id="pick-from">Change…</button></div>
      <button class="secondary" id="swap" title="Swap FROM and TO">⇄ Swap</button>
      <div class="cb"><strong>TO</strong> <span id="to-label"></span>
        <span class="muted" id="to-len"></span>
        <button class="secondary" id="pick-to">Change…</button></div>
    </div>
  </fieldset>

  <fieldset>
    <legend>Field comparison</legend>
    <div id="counts" style="margin-bottom:8px"></div>
    <div class="toolbar"><button id="accept-suggestions" class="secondary"></button></div>
    <div class="scroll">
    <table>
      <thead><tr><th>Status</th><th>Field</th><th>PIC</th><th>Changes / mapping</th></tr></thead>
      <tbody id="comp-rows"></tbody>
    </table>
    </div>
  </fieldset>

  <fieldset id="defaults-set" style="display:none">
    <legend>New field values</legend>
    <div class="muted">These fields exist only in the TO copybook. The value you type is applied to
      every migrated record.</div>
    <table>
      <thead><tr><th>Field</th><th>PIC</th><th>Value for every record</th></tr></thead>
      <tbody id="default-rows"></tbody>
    </table>
  </fieldset>

  <fieldset>
    <legend>Data files &amp; preview</legend>
    <div class="toolbar">
      <button class="secondary" id="attach">Attach data file(s)…</button>
      <button id="migrate" style="display:none">Approve &amp; write migrated file(s)</button>
    </div>
    <div id="files"></div>
  </fieldset>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const DATA = ${data};

    function escapeHtml(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}

    document.getElementById('from-label').textContent = DATA.from.label;
    document.getElementById('from-len').textContent = '(' + DATA.from.recordLength + ' bytes/record)';
    document.getElementById('to-label').textContent = DATA.to.label;
    document.getElementById('to-len').textContent = '(' + DATA.to.recordLength + ' bytes/record)';
    document.getElementById('pick-from').addEventListener('click', () => vscode.postMessage({type:'pickFrom'}));
    document.getElementById('pick-to').addEventListener('click', () => vscode.postMessage({type:'pickTo'}));
    document.getElementById('swap').addEventListener('click', () => vscode.postMessage({type:'swap'}));

    const C = DATA.counts;
    document.getElementById('counts').innerHTML =
      '<span class="badge b-unchanged">'+C.unchanged+' unchanged</span>' +
      '<span class="badge b-changed">'+C.changed+' changed</span>' +
      '<span class="badge b-added">'+C.added+' added</span>' +
      '<span class="badge b-removed">'+C.removed+' removed</span>' +
      '<span class="badge b-mapped">'+C.mapped+' mapped</span>';

    const acceptBtn = document.getElementById('accept-suggestions');
    if (DATA.suggestionCount > 0) {
      acceptBtn.textContent = 'Accept ' + DATA.suggestionCount + ' suggested rename mapping(s)';
      acceptBtn.addEventListener('click', () => vscode.postMessage({type:'acceptSuggestions'}));
    } else {
      acceptBtn.style.display = 'none';
    }

    const compBody = document.getElementById('comp-rows');
    for (const r of DATA.compRows) {
      const tr = document.createElement('tr');
      tr.className = 'r-' + r.kind;
      let detail = '';
      if (r.kind === 'added') {
        if (DATA.removedNames.length > 0) {
          const opts = ['<option value="">(new field)</option>'].concat(
            DATA.removedNames.map(n =>
              '<option'+(n===r.suggested?' selected':'')+'>'+escapeHtml(n)+'</option>'));
          detail = 'rename of: <select data-map="'+escapeHtml(r.name)+'">'+opts.join('')+'</select>' +
            (r.suggested ? ' <span class="muted">(suggested: '+escapeHtml(r.suggested)+')</span>' : '');
        } else {
          detail = '<span class="muted">new field</span>';
        }
      } else if (r.kind === 'mapped') {
        detail = 'mapped from <strong>'+escapeHtml(r.oldName)+'</strong> ' +
          '<button class="secondary" data-unmap="'+escapeHtml(r.name)+'">Unmap</button>' +
          (r.changes.length ? ' · ' + r.changes.map(escapeHtml).join(' · ') : '');
      } else {
        detail = r.changes.map(escapeHtml).join(' · ');
      }
      if (r.risk) detail += ' <span class="risk" title="values may be truncated">⚠ data loss risk</span>';
      const shownName = r.kind === 'mapped'
        ? escapeHtml(r.oldName) + ' <span class="arrow">→</span> ' + escapeHtml(r.name)
        : escapeHtml(r.name);
      tr.innerHTML =
        '<td><span class="badge b-'+r.kind+'">'+r.kind+'</span></td>' +
        '<td>'+shownName+'</td>' +
        '<td class="mono">'+escapeHtml(r.pic)+'</td>' +
        '<td>'+detail+'</td>';
      compBody.appendChild(tr);
    }
    compBody.querySelectorAll('[data-map]').forEach(el => {
      el.addEventListener('change', () => {
        const newName = el.getAttribute('data-map');
        if (el.value) vscode.postMessage({ type:'map', newName, oldName: el.value });
        else vscode.postMessage({ type:'unmap', newName });
      });
    });
    compBody.querySelectorAll('[data-unmap]').forEach(el => {
      el.addEventListener('click', () =>
        vscode.postMessage({ type:'unmap', newName: el.getAttribute('data-unmap') }));
    });

    if (DATA.newFields.length > 0) {
      document.getElementById('defaults-set').style.display = '';
      const body = document.getElementById('default-rows');
      for (const nf of DATA.newFields) {
        const tr = document.createElement('tr');
        tr.className = 'r-added';
        tr.innerHTML = '<td>'+escapeHtml(nf.name)+'</td><td class="mono">'+escapeHtml(nf.pic)+'</td>' +
          '<td><input value="'+escapeHtml(nf.value)+'" data-default="'+escapeHtml(nf.name)+'" /></td>';
        body.appendChild(tr);
      }
      body.querySelectorAll('[data-default]').forEach(el => {
        el.addEventListener('change', () => vscode.postMessage({
          type:'setDefault', field: el.getAttribute('data-default'), value: el.value,
        }));
      });
    }

    document.getElementById('attach').addEventListener('click', () => vscode.postMessage({type:'attachData'}));
    const migrateBtn = document.getElementById('migrate');
    migrateBtn.style.display = DATA.files.length > 0 ? '' : 'none';
    migrateBtn.addEventListener('click', () => vscode.postMessage({type:'migrate'}));

    const filesDiv = document.getElementById('files');
    if (DATA.files.length === 0) {
      filesDiv.innerHTML = '<div class="muted">No data files attached yet. Attach file(s) that match the FROM layout ('+DATA.from.recordLength+' bytes/record).</div>';
    } else {
      let html = '';
      DATA.files.forEach((f, fi) => {
        html += '<div style="margin-top:12px">';
        html += '<div><strong>'+escapeHtml(f.label)+'</strong> · '+f.recordCount+' record(s) · '+
          DATA.from.recordLength+' → '+DATA.to.recordLength+' bytes · '+
          f.warningCount+' warning(s) in preview · <button class="secondary" data-detach="'+fi+'">Detach</button></div>';
        if (f.trailingBytes > 0) {
          html += '<div class="issue">⚠ '+f.trailingBytes+' trailing byte(s) are not a full record and will be dropped.</div>';
        }
        for (const issue of f.issues) {
          html += '<div class="issue">⚠ '+escapeHtml(issue)+'</div>';
        }
        html += '<div class="scroll"><table><thead><tr><th>Field</th><th>PIC</th>';
        for (let c = 0; c < f.shown; c++) html += '<th>Record '+(c+1)+'</th>';
        html += '</tr></thead><tbody>';
        for (const r of f.rows) {
          html += '<tr class="r-'+r.kind+'"><td>'+escapeHtml(r.label)+'</td><td class="mono">'+escapeHtml(r.pic)+'</td>';
          for (const cell of r.cells) {
            let content;
            if (cell.before === null) content = escapeHtml(cell.after ?? '');
            else if (cell.after === null) content = escapeHtml(cell.before);
            else if (cell.before === cell.after) content = escapeHtml(cell.after);
            else content = escapeHtml(cell.before) + ' <span class="arrow">→</span> ' + escapeHtml(cell.after);
            html += '<td class="val">'+content+'</td>';
          }
          html += '</tr>';
        }
        html += '</tbody></table></div>';
        if (f.recordCount > f.shown) {
          html += '<div class="muted">Showing the first '+f.shown+' of '+f.recordCount+' record(s).</div>';
        }
        html += '</div>';
      });
      filesDiv.innerHTML = html;
      filesDiv.querySelectorAll('[data-detach]').forEach(el => {
        el.addEventListener('click', () =>
          vscode.postMessage({ type:'detachData', index: Number(el.getAttribute('data-detach')) }));
      });
    }
  </script>
</body></html>`;
  }

  private dispose(): void {
    this.panel.dispose();
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}
