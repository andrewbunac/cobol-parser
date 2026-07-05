import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCopybook } from './parser';
import { compareCopybooks, type DiffEntry } from './compare';

const sampleCbl = readFileSync(join(__dirname, '../../sampledata/SAMPLE/sample.cbl'), 'utf8');

function roots(oldSrc: string, newSrc: string) {
  const [oldRoot] = parseCopybook(oldSrc);
  const [newRoot] = parseCopybook(newSrc);
  return { oldRoot, newRoot };
}

function byName(entries: DiffEntry[], name: string): DiffEntry {
  const e = entries.find((x) => x.name === name);
  if (!e) throw new Error(`no entry for ${name}`);
  return e;
}

describe('compareCopybooks: identical copybooks', () => {
  it('reports every field unchanged and equal record lengths', () => {
    const { oldRoot, newRoot } = roots(sampleCbl, sampleCbl);
    const result = compareCopybooks(oldRoot, newRoot);
    expect(result.counts.added).toBe(0);
    expect(result.counts.removed).toBe(0);
    expect(result.counts.changed).toBe(0);
    expect(result.counts.unchanged).toBeGreaterThan(0);
    expect(result.oldRecordLength).toBe(279);
    expect(result.newRecordLength).toBe(279);
  });
});

describe('compareCopybooks: added and removed', () => {
  const oldSrc = '01 REC.\n  05 A PIC X(5).\n  05 B PIC 9(3).';
  const newSrc = '01 REC.\n  05 A PIC X(5).\n  05 C PIC X(8).';

  it('classifies fields and counts them', () => {
    const { oldRoot, newRoot } = roots(oldSrc, newSrc);
    const result = compareCopybooks(oldRoot, newRoot);
    expect(byName(result.entries, 'A').kind).toBe('unchanged');
    expect(byName(result.entries, 'C').kind).toBe('added');
    expect(byName(result.entries, 'B').kind).toBe('removed');
    expect(result.counts).toMatchObject({ unchanged: 1, added: 1, removed: 1 });
  });

  it('appends removed entries after the new-tree fields', () => {
    const { oldRoot, newRoot } = roots(oldSrc, newSrc);
    const names = compareCopybooks(oldRoot, newRoot).entries.map((e) => e.name);
    expect(names).toEqual(['A', 'C', 'B']);
  });
});

describe('compareCopybooks: FILLER and REDEFINES are ignored', () => {
  it('does not report FILLER or REDEFINES storage as fields', () => {
    const oldSrc = '01 REC.\n  05 A PIC X(5).\n  05 FILLER PIC X(3).';
    const newSrc = '01 REC.\n  05 A PIC X(5).\n  05 A2 REDEFINES A PIC 9(5).\n  05 FILLER PIC X(9).';
    const { oldRoot, newRoot } = roots(oldSrc, newSrc);
    const result = compareCopybooks(oldRoot, newRoot);
    expect(result.entries.map((e) => e.name)).toEqual(['A']);
    expect(result.newRecordLength).toBe(14);
  });
});

describe('compareCopybooks: type changes', () => {
  it('reports a PIC change with truncation risk when narrowing', () => {
    const { oldRoot, newRoot } = roots('01 R.\n  05 A PIC X(10).', '01 R.\n  05 A PIC X(6).');
    const e = byName(compareCopybooks(oldRoot, newRoot).entries, 'A');
    expect(e.kind).toBe('changed');
    expect(e.changes).toEqual(['PIC X(10) → X(6)']);
    expect(e.truncationRisk).toBe(true);
  });

  it('reports no truncation risk when widening', () => {
    const { oldRoot, newRoot } = roots('01 R.\n  05 A PIC X(6).', '01 R.\n  05 A PIC X(10).');
    const e = byName(compareCopybooks(oldRoot, newRoot).entries, 'A');
    expect(e.kind).toBe('changed');
    expect(e.truncationRisk).toBe(false);
  });

  it('flags numeric capacity loss, sign loss, and scale loss', () => {
    const cases: [string, string, boolean][] = [
      ['9(5)', '9(3)', true],
      ['9(3)', '9(5)', false],
      ['S9(3)', '9(3)', true],
      ['9(3)V99', '9(3)', true],
      ['9(3)', '9(3)V99', false],
    ];
    for (const [oldPic, newPic, risk] of cases) {
      const { oldRoot, newRoot } = roots(`01 R.\n  05 A PIC ${oldPic}.`, `01 R.\n  05 A PIC ${newPic}.`);
      const e = byName(compareCopybooks(oldRoot, newRoot).entries, 'A');
      expect(e.truncationRisk, `${oldPic} -> ${newPic}`).toBe(risk);
    }
  });

  it('flags a numeric/alphanumeric category switch as risky', () => {
    const { oldRoot, newRoot } = roots('01 R.\n  05 A PIC X(5).', '01 R.\n  05 A PIC 9(5).');
    expect(byName(compareCopybooks(oldRoot, newRoot).entries, 'A').truncationRisk).toBe(true);
  });

  it('reports a USAGE change without risk when capacity is preserved', () => {
    const { oldRoot, newRoot } = roots(
      '01 R.\n  05 A PIC S9(5).',
      '01 R.\n  05 A PIC S9(5) COMP-3.',
    );
    const e = byName(compareCopybooks(oldRoot, newRoot).entries, 'A');
    expect(e.changes).toEqual(['USAGE DISPLAY → COMP-3']);
    expect(e.truncationRisk).toBe(false);
  });
});

describe('compareCopybooks: OCCURS changes', () => {
  const src = (n: number) => `01 R.\n  05 G OCCURS ${n} TIMES.\n    10 F PIC X(2).`;

  it('reports occurrence growth on the leaf without risk', () => {
    const { oldRoot, newRoot } = roots(src(3), src(4));
    const e = byName(compareCopybooks(oldRoot, newRoot).entries, 'F');
    expect(e.kind).toBe('changed');
    expect(e.changes).toEqual(['occurrences 3 → 4']);
    expect(e.truncationRisk).toBe(false);
  });

  it('reports occurrence shrink as truncation risk', () => {
    const { oldRoot, newRoot } = roots(src(3), src(2));
    const e = byName(compareCopybooks(oldRoot, newRoot).entries, 'F');
    expect(e.truncationRisk).toBe(true);
  });
});

describe('compareCopybooks: rename suggestions', () => {
  it('suggests a same-PIC pair with a similar name', () => {
    const { oldRoot, newRoot } = roots(
      '01 R.\n  05 CUSTOMER-NAME PIC X(30).\n  05 B PIC 9(3).',
      '01 R.\n  05 CUST-NAME PIC X(30).\n  05 B PIC 9(3).',
    );
    const result = compareCopybooks(oldRoot, newRoot);
    expect(byName(result.entries, 'CUST-NAME').suggestedOldName).toBe('CUSTOMER-NAME');
  });

  it('does not suggest a pair with a different PIC and dissimilar name', () => {
    const { oldRoot, newRoot } = roots(
      '01 R.\n  05 ACCOUNT-BALANCE PIC 9(7)V99.',
      '01 R.\n  05 CUSTOMER-EMAIL PIC X(20).',
    );
    const result = compareCopybooks(oldRoot, newRoot);
    expect(byName(result.entries, 'CUSTOMER-EMAIL').suggestedOldName).toBeUndefined();
  });

  it('pairs suggestions one-to-one, best score first', () => {
    const { oldRoot, newRoot } = roots(
      '01 R.\n  05 CUST-NM PIC X(10).\n  05 CUST-NO PIC X(10).',
      '01 R.\n  05 CUST-NM-X PIC X(10).\n  05 CUST-NO-X PIC X(10).',
    );
    const result = compareCopybooks(oldRoot, newRoot);
    expect(byName(result.entries, 'CUST-NM-X').suggestedOldName).toBe('CUST-NM');
    expect(byName(result.entries, 'CUST-NO-X').suggestedOldName).toBe('CUST-NO');
  });
});

describe('compareCopybooks: confirmed renames', () => {
  it('turns an added/removed pair into a mapped entry with change details', () => {
    const { oldRoot, newRoot } = roots(
      '01 R.\n  05 CUSTOMER-NAME PIC X(30).',
      '01 R.\n  05 CUST-NAME PIC X(20).',
    );
    const renames = new Map([['CUST-NAME', 'CUSTOMER-NAME']]);
    const result = compareCopybooks(oldRoot, newRoot, { renames });
    const e = byName(result.entries, 'CUST-NAME');
    expect(e.kind).toBe('mapped');
    expect(e.old?.name).toBe('CUSTOMER-NAME');
    expect(e.changes).toEqual(['PIC X(30) → X(20)']);
    expect(e.truncationRisk).toBe(true);
    expect(result.counts.removed).toBe(0);
  });

  it('treats a mapping to a nonexistent old field as added', () => {
    const { oldRoot, newRoot } = roots('01 R.\n  05 A PIC X(5).', '01 R.\n  05 B PIC X(5).');
    const renames = new Map([['B', 'NOPE']]);
    const result = compareCopybooks(oldRoot, newRoot, { renames });
    expect(byName(result.entries, 'B').kind).toBe('added');
  });
});
