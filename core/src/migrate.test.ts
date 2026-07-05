import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCopybook } from './parser';
import { computeLayout } from './layout';
import { decodeRecord, encodeRecord } from './record';
import { generateSample } from './generate';
import { CopybookModel } from './copybook-model';
import {
  migrateRecord,
  migrateBuffer,
  findNewFields,
  truncationMessage,
  type MigrateWarning,
} from './migrate';

const sampleCbl = readFileSync(join(__dirname, '../../sampledata/SAMPLE/sample.cbl'), 'utf8');
const sampleDat = readFileSync(join(__dirname, '../../sampledata/SAMPLE/sampledata.dat'));

describe('CopybookModel.renames', () => {
  it('tracks a rename and collapses chains back to the original', () => {
    const model = CopybookModel.parse('01 REC.\n  05 A PIC X(5).\n  05 B PIC 9(3).');

    model.update('A', { name: 'A2' });
    expect(model.renames.get('A2')).toBe('A');
    expect(model.renames.size).toBe(1);

    model.update('A2', { name: 'A3' });
    expect(model.renames.get('A3')).toBe('A');
    expect(model.renames.has('A2')).toBe(false);
    expect(model.renames.size).toBe(1);

    model.update('A3', { name: 'A' });
    expect(model.renames.size).toBe(0);
  });
});

describe('migrateRecord: rename', () => {
  it('carries the value across a rename', () => {
    const src = '01 REC.\n  05 A PIC X(5).\n  05 B PIC 9(3).';
    const [oldRoot] = parseCopybook(src);
    computeLayout(oldRoot);
    const oldValue = decodeRecord(oldRoot, Buffer.from('HELLO042', 'latin1'));

    const model = CopybookModel.parse(src);
    model.update('A', { name: 'A-NEW' });
    model.relayout();

    const migrated = migrateRecord(oldRoot, model.roots[0], oldValue, { renames: model.renames });
    expect(migrated).toEqual({ 'A-NEW': 'HELLO', B: '42' });
  });
});

describe('migrateRecord: insert', () => {
  const src = '01 REC.\n  05 A PIC X(5).\n  05 B PIC 9(3).';

  it('defaults a new numeric field to zero, or honors an explicit default', () => {
    const [oldRoot] = parseCopybook(src);
    computeLayout(oldRoot);
    const oldValue = decodeRecord(oldRoot, Buffer.from('HELLO042', 'latin1'));

    const model = CopybookModel.parse(src);
    model.insert('B', 'after', { level: 5, name: 'C', pic: '9(4)' });
    model.relayout();

    const noDefault = migrateRecord(oldRoot, model.roots[0], oldValue);
    expect(encodeRecord(model.roots[0], noDefault).toString('latin1')).toBe('HELLO0420000');

    const withDefault = migrateRecord(oldRoot, model.roots[0], oldValue, { defaults: { C: '7' } });
    expect(encodeRecord(model.roots[0], withDefault).toString('latin1')).toBe('HELLO0420007');
  });

  it('defaults a new text field to spaces', () => {
    const [oldRoot] = parseCopybook(src);
    computeLayout(oldRoot);
    const oldValue = decodeRecord(oldRoot, Buffer.from('HELLO042', 'latin1'));

    const model = CopybookModel.parse(src);
    model.insert('B', 'after', { level: 5, name: 'D', pic: 'X(3)' });
    model.relayout();

    const migrated = migrateRecord(oldRoot, model.roots[0], oldValue);
    expect(encodeRecord(model.roots[0], migrated).toString('latin1')).toBe('HELLO042   ');
  });
});

describe('migrateRecord: delete', () => {
  it('drops a removed field and shrinks the record', () => {
    const src = '01 REC.\n  05 A PIC X(5).\n  05 B PIC 9(3).';
    const [oldRoot] = parseCopybook(src);
    computeLayout(oldRoot);
    const oldValue = decodeRecord(oldRoot, Buffer.from('HELLO042', 'latin1'));

    const model = CopybookModel.parse(src);
    model.remove('A');
    model.relayout();

    expect(computeLayout(model.roots[0]).recordLength).toBe(3);
    const migrated = migrateRecord(oldRoot, model.roots[0], oldValue);
    expect(encodeRecord(model.roots[0], migrated).toString('latin1')).toBe('042');
  });
});

describe('truncationMessage', () => {
  it('returns null when the value fits', () => {
    const [root] = parseCopybook('01 REC.\n  05 A PIC 9(2).');
    computeLayout(root);
    expect(truncationMessage(root.children[0], '7')).toBeNull();
  });

  it('warns on high-order digit loss', () => {
    const [root] = parseCopybook('01 REC.\n  05 A PIC 9(2).');
    computeLayout(root);
    expect(truncationMessage(root.children[0], '123')).toMatch(/loses high-order digits/);
  });

  it('warns on a negative value into an unsigned PIC', () => {
    const [root] = parseCopybook('01 REC.\n  05 A PIC 9(3).');
    computeLayout(root);
    expect(truncationMessage(root.children[0], '-5')).toMatch(/negative value/);
  });

  it('respects V99 scale capacity', () => {
    const [root] = parseCopybook('01 REC.\n  05 A PIC 9(3)V99.');
    computeLayout(root);
    expect(truncationMessage(root.children[0], '12.34')).toBeNull();
    expect(truncationMessage(root.children[0], '1234.56')).toMatch(/PIC 9\(3\)V99 holds 3/);
  });

  it('warns on text overflow, showing the truncated slice', () => {
    const [root] = parseCopybook('01 REC.\n  05 A PIC X(3).');
    computeLayout(root);
    expect(truncationMessage(root.children[0], 'HELLO')).toBe("'HELLO' truncated to 'HEL' by PIC X(3)");
  });
});

describe('migrateRecord: truncation on retype', () => {
  const src = '01 REC.\n  05 A PIC X(5).\n  05 B PIC 9(3).';

  it('truncates a narrower text field and reports a warning', () => {
    const [oldRoot] = parseCopybook(src);
    computeLayout(oldRoot);
    const oldValue = decodeRecord(oldRoot, Buffer.from('HELLO042', 'latin1'));

    const model = CopybookModel.parse(src);
    model.update('A', { pic: 'X(3)' });
    model.relayout();

    const warnings: MigrateWarning[] = [];
    const migrated = migrateRecord(oldRoot, model.roots[0], oldValue, {
      onWarning: (w) => warnings.push(w),
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ field: 'A', value: 'HELLO' });
    expect(warnings[0].message).toContain('HEL');
    expect(encodeRecord(model.roots[0], migrated).toString('latin1')).toBe('HEL042');
  });

  it('truncates a narrower numeric field and reports a warning', () => {
    const [oldRoot] = parseCopybook(src);
    computeLayout(oldRoot);
    const oldValue = decodeRecord(oldRoot, Buffer.from('HELLO123', 'latin1'));

    const model = CopybookModel.parse(src);
    model.update('B', { pic: '9(2)' });
    model.relayout();

    const warnings: MigrateWarning[] = [];
    const migrated = migrateRecord(oldRoot, model.roots[0], oldValue, {
      onWarning: (w) => warnings.push(w),
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0].field).toBe('B');
    expect(encodeRecord(model.roots[0], migrated).toString('latin1')).toBe('HELLO23');
  });

  it('reports zero warnings when values already fit', () => {
    const [oldRoot] = parseCopybook(src);
    computeLayout(oldRoot);
    const oldValue = decodeRecord(oldRoot, Buffer.from('HI   007', 'latin1'));

    const warnings: MigrateWarning[] = [];
    migrateRecord(oldRoot, oldRoot, oldValue, { onWarning: (w) => warnings.push(w) });
    expect(warnings).toHaveLength(0);
  });
});

describe('migrateRecord: OCCURS occurrence preservation', () => {
  const src = '01 REC.\n  05 G OCCURS 3 TIMES.\n    10 F PIC X(2).';

  it('keeps each occurrence at its own position (no duplication of occurrence 1)', () => {
    const [oldRoot] = parseCopybook(src);
    computeLayout(oldRoot);
    const oldValue = decodeRecord(oldRoot, Buffer.from('AABBCC', 'latin1'));

    const migrated = migrateRecord(oldRoot, oldRoot, oldValue);
    expect(encodeRecord(oldRoot, migrated).toString('latin1')).toBe('AABBCC');
  });

  it('shrinking OCCURS 3 -> 2 keeps the first two occurrences', () => {
    const [oldRoot] = parseCopybook(src);
    computeLayout(oldRoot);
    const oldValue = decodeRecord(oldRoot, Buffer.from('AABBCC', 'latin1'));

    const model = CopybookModel.parse(src);
    model.update('G', { occurs: 2 });
    model.relayout();

    const migrated = migrateRecord(oldRoot, model.roots[0], oldValue);
    expect(encodeRecord(model.roots[0], migrated).toString('latin1')).toBe('AABB');
  });

  it('growing OCCURS 3 -> 4 defaults the new occurrence', () => {
    const [oldRoot] = parseCopybook(src);
    computeLayout(oldRoot);
    const oldValue = decodeRecord(oldRoot, Buffer.from('AABBCC', 'latin1'));

    const model = CopybookModel.parse(src);
    model.update('G', { occurs: 4 });
    model.relayout();

    const migrated = migrateRecord(oldRoot, model.roots[0], oldValue);
    expect(encodeRecord(model.roots[0], migrated).toString('latin1')).toBe('AABBCC  ');
  });
});

describe('migrateRecord: FILLER', () => {
  it('never carries FILLER content, re-encoding it as a type default', () => {
    const src = '01 REC.\n  05 A PIC X(2).\n  05 FILLER PIC X(3).\n  05 B PIC X(2).';
    const [oldRoot] = parseCopybook(src);
    computeLayout(oldRoot);
    const oldValue = decodeRecord(oldRoot, Buffer.from('AAXYZBB', 'latin1'));

    const migrated = migrateRecord(oldRoot, oldRoot, oldValue);
    expect(encodeRecord(oldRoot, migrated).toString('latin1')).toBe('AA   BB');
  });
});

describe('migrateBuffer: round-trip with no edits', () => {
  it('is byte-identical when the layout does not change', () => {
    const [oldRoot] = parseCopybook(sampleCbl);
    computeLayout(oldRoot);
    const rec1 = encodeRecord(oldRoot, generateSample(oldRoot));
    const rec2 = encodeRecord(oldRoot, generateSample(oldRoot));
    const input = Buffer.concat([rec1, rec2]);

    const [newRoot] = parseCopybook(sampleCbl); // independent tree, identical shape
    const result = migrateBuffer(oldRoot, newRoot, input);

    expect(result.recordCount).toBe(2);
    expect(result.warnings).toHaveLength(0);
    expect(result.trailingBytes).toBe(0);
    expect(result.buffer.equals(input)).toBe(true);
  });
});

describe('migrateBuffer: sample.cbl integration', () => {
  it('renames, inserts, and deletes correctly against real sample data', () => {
    const [oldRoot] = parseCopybook(sampleCbl);
    computeLayout(oldRoot);

    const model = CopybookModel.parse(sampleCbl);
    model.update('CUSTOMER-NAME', { name: 'CUST-NAME' });
    model.insert('CUSTOMER-ZIP', 'after', { level: 3, name: 'CUSTOMER-EMAIL', pic: 'X(20)' });
    model.remove('FILLER');
    model.relayout();

    const result = migrateBuffer(oldRoot, model.roots[0], sampleDat, {
      renames: model.renames,
      defaults: { 'CUSTOMER-EMAIL': 'x@y.com' },
    });

    expect(result.oldRecordLength).toBe(279);
    expect(result.newRecordLength).toBe(289);

    const firstOld = decodeRecord(oldRoot, sampleDat.subarray(0, 279)) as any;
    const firstNew = decodeRecord(model.roots[0], result.buffer.subarray(0, 289)) as any;

    expect(firstNew['GCUST-INFO']['CUST-NAME']).toBe(firstOld['GCUST-INFO']['CUSTOMER-NAME']);
    expect(firstNew['GCUST-INFO']['CUSTOMER-EMAIL']).toBe('x@y.com');
    expect(firstNew['GCUST-INFO']['CUSTOMER-ID']).toBe(firstOld['GCUST-INFO']['CUSTOMER-ID']);
  });
});

describe('migrateBuffer: short and trailing input', () => {
  it('reports zero records and all bytes trailing when shorter than one record', () => {
    const [oldRoot] = parseCopybook(sampleCbl);
    computeLayout(oldRoot);
    const result = migrateBuffer(oldRoot, oldRoot, Buffer.alloc(10));
    expect(result.recordCount).toBe(0);
    expect(result.trailingBytes).toBe(10);
    expect(result.buffer.length).toBe(0);
  });

  it('reports trailing bytes after full records', () => {
    const [oldRoot] = parseCopybook(sampleCbl);
    computeLayout(oldRoot);
    const oneRecord = encodeRecord(oldRoot, generateSample(oldRoot));
    const input = Buffer.concat([oneRecord, Buffer.alloc(5)]);
    const result = migrateBuffer(oldRoot, oldRoot, input);
    expect(result.recordCount).toBe(1);
    expect(result.trailingBytes).toBe(5);
  });
});

describe('findNewFields', () => {
  it('reports only the newly inserted field, excluding the rename and FILLER', () => {
    const [oldRoot] = parseCopybook(sampleCbl);
    const model = CopybookModel.parse(sampleCbl);
    model.update('CUSTOMER-NAME', { name: 'CUST-NAME' });
    model.insert('CUSTOMER-ZIP', 'after', { level: 3, name: 'CUSTOMER-EMAIL', pic: 'X(20)' });
    model.remove('FILLER');
    model.relayout();

    expect(findNewFields(oldRoot, model.roots[0], model.renames)).toEqual(['CUSTOMER-EMAIL']);
  });
});
