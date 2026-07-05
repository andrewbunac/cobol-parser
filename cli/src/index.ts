#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { Command } from 'commander';
import {
  parseCopybook,
  computeLayout,
  decodeRecord,
  encodeRecord,
  splitRecords,
  generateSample,
  expandLayout,
  layoutToCsv,
  migrateBuffer,
  findNewFields,
  compareCopybooks,
  CopybookModel,
  type CobolNode,
  type LayoutField,
} from '@cobol-parser/core';

const program = new Command();
program
  .name('cobol')
  .description('Parse COBOL copybooks and read/write fixed-width data files')
  .version('0.1.0');

function firstRecord(copybookPath: string) {
  const text = readFileSync(copybookPath, 'utf8');
  const roots = parseCopybook(text);
  if (roots.length === 0) throw new Error('No level-01 record found in copybook');
  const layout = computeLayout(roots[0]);
  return { root: roots[0], layout };
}

/** Apply a JSON array of { op, ... } edit operations to a copybook model. */
function applyEdits(model: CopybookModel, editsPath: string): void {
  const edits = JSON.parse(readFileSync(editsPath, 'utf8')) as any[];
  for (const e of edits) {
    if (e.op === 'insert') model.insert(e.target, e.position, e.spec);
    else if (e.op === 'update') model.update(e.name, e.changes);
    else if (e.op === 'delete') model.remove(e.name);
    else throw new Error(`Unknown edit op: ${e.op}`);
  }
}

function printLayoutTable(fields: LayoutField[], recordLength: number): void {
  const rows = fields.map((f) => [
    '  '.repeat(f.depth) + f.name,
    String(f.level),
    `${f.start}-${f.end}`,
    String(f.length),
    f.pic ?? '',
    f.usage === 'DISPLAY' ? '' : f.usage,
    f.occurs ? `x${f.occurs}` : '',
    f.redefines ? `->${f.redefines}` : '',
  ]);
  const headers = ['Field', 'Lvl', 'Pos', 'Len', 'PIC', 'Usage', 'Occ', 'Redef'];
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmt = (cols: string[]) => cols.map((c, i) => c.padEnd(widths[i])).join('  ');
  console.log(fmt(headers));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of rows) console.log(fmt(r));
  console.log(`\nRecord length: ${recordLength} bytes`);
}

program
  .command('layout')
  .description('Show the byte position of every field in a copybook')
  .argument('<copybook>', 'path to the copybook')
  .option('--json', 'output as JSON')
  .option('--csv', 'output as CSV with every OCCURS occurrence expanded (absolute start/end per copy)')
  .action((copybook: string, opts: { json?: boolean; csv?: boolean }) => {
    if (opts.json && opts.csv) throw new Error('Use either --json or --csv, not both');
    const { root, layout } = firstRecord(copybook);
    if (opts.csv) {
      process.stdout.write(layoutToCsv(expandLayout(root)));
    } else if (opts.json) {
      console.log(
        JSON.stringify(
          {
            recordLength: layout.recordLength,
            fields: layout.fields.map((f) => ({
              name: f.name,
              level: f.level,
              start: f.start,
              end: f.end,
              length: f.length,
              pic: f.pic,
              usage: f.usage,
              occurs: f.occurs,
              redefines: f.redefines,
              group: f.isGroup,
            })),
          },
          null,
          2,
        ),
      );
    } else {
      printLayoutTable(layout.fields, layout.recordLength);
    }
  });

program
  .command('read')
  .description('Decode one or all records of a data file into JSON')
  .argument('<copybook>', 'path to the copybook')
  .argument('<data>', 'path to the fixed-width data file')
  .option('--record <n>', 'decode only record N (1-based)')
  .action((copybook: string, dataPath: string, opts: { record?: string }) => {
    const { root, layout } = firstRecord(copybook);
    const buf = readFileSync(dataPath);
    const recs = splitRecords(buf, layout.recordLength);
    if (recs.length === 0) throw new Error(`Data file shorter than one record (${layout.recordLength} bytes)`);
    if (opts.record) {
      const i = parseInt(opts.record, 10) - 1;
      if (i < 0 || i >= recs.length) throw new Error(`Record ${opts.record} out of range (1..${recs.length})`);
      console.log(JSON.stringify(decodeRecord(root, recs[i]), null, 2));
    } else {
      console.log(JSON.stringify(recs.map((r) => decodeRecord(root, r)), null, 2));
    }
  });

program
  .command('write')
  .description('Encode a JSON value object into a fixed-width data file')
  .argument('<copybook>', 'path to the copybook')
  .argument('<values>', 'path to a JSON file (object, or array of records)')
  .requiredOption('-o, --out <file>', 'output data file')
  .action((copybook: string, valuesPath: string, opts: { out: string }) => {
    const { root } = firstRecord(copybook);
    const parsed = JSON.parse(readFileSync(valuesPath, 'utf8'));
    const records = Array.isArray(parsed) ? parsed : [parsed];
    const out = Buffer.concat(records.map((r) => encodeRecord(root, r)));
    writeFileSync(opts.out, out);
    console.log(`Wrote ${records.length} record(s), ${out.length} bytes to ${opts.out}`);
  });

program
  .command('gen')
  .description('Generate a sample data record for a copybook')
  .argument('<copybook>', 'path to the copybook')
  .option('-o, --out <file>', 'write to file instead of stdout')
  .option('--random', 'randomize field values')
  .option('-n, --count <n>', 'number of records', '1')
  .action((copybook: string, opts: { out?: string; random?: boolean; count: string }) => {
    const { root } = firstRecord(copybook);
    const n = parseInt(opts.count, 10) || 1;
    const bufs: Buffer[] = [];
    for (let i = 0; i < n; i++) bufs.push(encodeRecord(root, generateSample(root, { random: opts.random })));
    const out = Buffer.concat(bufs);
    if (opts.out) {
      writeFileSync(opts.out, out);
      console.log(`Wrote ${n} record(s), ${out.length} bytes to ${opts.out}`);
    } else {
      process.stdout.write(out);
    }
  });

program
  .command('emit')
  .description('Apply structural edits to a copybook and print the result')
  .argument('<copybook>', 'path to the copybook')
  .option('--edits <file>', 'JSON file: array of { op, ... } operations')
  .option('--seq', 'emit reference-format sequence numbers')
  .action((copybook: string, opts: { edits?: string; seq?: boolean }) => {
    const model = CopybookModel.parse(readFileSync(copybook, 'utf8'));
    if (opts.edits) applyEdits(model, opts.edits);
    model.relayout();
    process.stdout.write(model.toText({ sequenceNumbers: opts.seq }));
  });

/** Read a JSON { "NEW-NAME": "OLD-NAME" } mapping file into a renames Map. */
function readMapFile(mapPath: string): Map<string, string> {
  const obj = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<string, string>;
  return new Map(Object.entries(obj));
}

program
  .command('diff')
  .description('Compare two copybooks field-by-field and suggest rename mappings')
  .argument('<old-copybook>', 'the copybook the existing data matches')
  .argument('<new-copybook>', 'the new layout')
  .option('--map <file>', 'JSON object of confirmed renames: { "NEW-NAME": "OLD-NAME" }')
  .option('--json', 'output as JSON')
  .action((oldPath: string, newPath: string, opts: { map?: string; json?: boolean }) => {
    const { root: oldRoot } = firstRecord(oldPath);
    const { root: newRoot } = firstRecord(newPath);
    const renames = opts.map ? readMapFile(opts.map) : undefined;
    const result = compareCopybooks(oldRoot, newRoot, { renames });

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            oldRecordLength: result.oldRecordLength,
            newRecordLength: result.newRecordLength,
            counts: result.counts,
            fields: result.entries.map((e) => ({
              kind: e.kind,
              name: e.name,
              oldName: e.old?.name,
              oldPic: e.old?.pic,
              newPic: e.new?.pic,
              changes: e.changes,
              truncationRisk: e.truncationRisk,
              suggestedOldName: e.suggestedOldName,
            })),
          },
          null,
          2,
        ),
      );
      return;
    }

    const rows = result.entries.map((e) => [
      e.kind,
      e.kind === 'mapped' ? `${e.old!.name} -> ${e.name}` : e.name,
      (e.new?.pic || e.old?.pic) ?? '',
      [
        ...e.changes,
        e.truncationRisk ? 'DATA LOSS RISK' : '',
        e.suggestedOldName ? `rename of ${e.suggestedOldName}?` : '',
      ]
        .filter(Boolean)
        .join('; '),
    ]);
    const headers = ['Status', 'Field', 'PIC', 'Notes'];
    const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
    const fmt = (cols: string[]) => cols.map((c, i) => c.padEnd(widths[i])).join('  ');
    console.log(fmt(headers));
    console.log(widths.map((w) => '-'.repeat(w)).join('  '));
    for (const r of rows) console.log(fmt(r));
    const c = result.counts;
    console.log(
      `\n${c.unchanged} unchanged, ${c.changed} changed, ${c.added} added, ${c.removed} removed, ${c.mapped} mapped`,
    );
    console.log(`Record length: ${result.oldRecordLength} -> ${result.newRecordLength} bytes`);
  });

program
  .command('migrate')
  .description('Migrate fixed-width data files to a new copybook layout')
  .argument('<copybook>', 'path to the ORIGINAL copybook (matches the data files)')
  .argument('<datafiles...>', 'one or more fixed-width data files')
  .option('--edits <file>', 'JSON edit ops (same format as `cobol emit --edits`)')
  .option('--to <copybook>', 'path to the NEW copybook (alternative to --edits)')
  .option('--map <file>', 'with --to: JSON object of confirmed renames { "NEW-NAME": "OLD-NAME" }')
  .option('--defaults <file>', 'JSON object: { "NEW-FIELD": "value", ... }')
  .option('-o, --out <path>', 'output file (single input) or existing directory')
  .action((copybook: string, dataFiles: string[], opts: {
    edits?: string;
    to?: string;
    map?: string;
    defaults?: string;
    out?: string;
  }) => {
    if (!!opts.edits === !!opts.to) throw new Error('Provide exactly one of --edits or --to');
    if (opts.map && !opts.to) throw new Error('--map requires --to');

    const text = readFileSync(copybook, 'utf8');
    const oldRoots = parseCopybook(text);
    if (oldRoots.length === 0) throw new Error('No level-01 record found in copybook');
    const oldRoot = oldRoots[0];

    let newRoot: CobolNode;
    let renames: Map<string, string> | undefined;
    if (opts.edits) {
      const model = CopybookModel.parse(text);
      applyEdits(model, opts.edits);
      model.relayout();
      newRoot = model.roots[0];
      renames = model.renames;
    } else {
      newRoot = firstRecord(opts.to!).root;
      renames = opts.map ? readMapFile(opts.map) : undefined;
    }

    let defaults: Record<string, string> | undefined;
    if (opts.defaults) {
      defaults = JSON.parse(readFileSync(opts.defaults, 'utf8'));
      const validNames = new Set(findNewFields(oldRoot, newRoot, renames));
      for (const key of Object.keys(defaults ?? {})) {
        if (!validNames.has(key)) console.error(`Warning: default for '${key}' does not match a new field`);
      }
    }

    if (opts.out && dataFiles.length > 1 && !(existsSync(opts.out) && statSync(opts.out).isDirectory())) {
      throw new Error('--out must be an existing directory when migrating multiple files');
    }

    let hadFailure = false;
    for (const file of dataFiles) {
      const data = readFileSync(file);
      const result = migrateBuffer(oldRoot, newRoot, data, { renames, defaults });

      if (result.recordCount === 0) {
        console.error(
          `${file}: file shorter than one record (${data.length} < ${result.oldRecordLength} bytes) — skipped`,
        );
        hadFailure = true;
        continue;
      }

      const ext = extname(file);
      const base = basename(file, ext);
      let outPath: string;
      if (opts.out) {
        const outIsDir = existsSync(opts.out) && statSync(opts.out).isDirectory();
        outPath = outIsDir ? join(opts.out, `${base}.migrated${ext}`) : opts.out;
      } else {
        outPath = join(dirname(file), `${base}.migrated${ext}`);
      }
      writeFileSync(outPath, result.buffer);

      console.log(
        `${file} -> ${outPath}: ${result.recordCount} record(s), ` +
          `${result.oldRecordLength} -> ${result.newRecordLength} bytes/record, ${result.warnings.length} warning(s)`,
      );
      const shown = result.warnings.slice(0, 20);
      for (const w of shown) console.log(`  [record ${w.record}] ${w.field}: ${w.message}`);
      if (result.warnings.length > shown.length) {
        console.log(`  ... and ${result.warnings.length - shown.length} more`);
      }
      if (result.trailingBytes > 0) console.log(`  note: ${result.trailingBytes} trailing byte(s) ignored`);
    }
    if (hadFailure) process.exitCode = 1;
  });

program.parseAsync(process.argv).catch((e: unknown) => {
  console.error(`Error: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
