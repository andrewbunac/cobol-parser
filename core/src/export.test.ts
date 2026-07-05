import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCopybook } from './parser';
import { expandLayout, layoutToCsv, occurrenceLabel } from './export';

const sampleCbl = readFileSync(join(__dirname, '../../sampledata/SAMPLE/sample.cbl'), 'utf8');

function expandSample() {
  const [root] = parseCopybook(sampleCbl);
  return expandLayout(root);
}

describe('expandLayout: sample.cbl oracle', () => {
  // Hand-verified: GCUST-INFO = 115 bytes, each GACCOUNTS occurrence = 77,
  // each GTRANSACTIONS occurrence = 18 (8+9+1), FILLER = 270-279.
  it('keeps non-OCCURS fields at their layout positions', () => {
    const rows = expandSample();
    const id = rows.find((r) => r.name === 'CUSTOMER-ID')!;
    expect([id.start, id.end]).toEqual([1, 8]);
    expect(id.occurrence).toEqual([]);
    const filler = rows.find((r) => r.name === 'FILLER')!;
    expect([filler.start, filler.end]).toEqual([270, 279]);
  });

  it('expands a single OCCURS level with absolute positions', () => {
    const rows = expandSample().filter((r) => r.name === 'ACCOUNT-NUMBER');
    expect(rows.map((r) => [r.start, r.end])).toEqual([
      [116, 125],
      [193, 202],
    ]);
    expect(rows[1].path).toBe('GCUSTOMER-REC.GACCOUNTS[2].ACCOUNT-DETAILS.ACCOUNT-NUMBER');
    expect(rows[1].occurrence).toEqual([{ name: 'GACCOUNTS', index: 2, count: 2 }]);
  });

  it('expands nested OCCURS (2 accounts x 3 transactions) in byte order', () => {
    const rows = expandSample().filter((r) => r.name === 'TRANS-DATE');
    expect(rows.map((r) => r.start)).toEqual([139, 157, 175, 216, 234, 252]);
    const last = rows[5];
    expect(last.end).toBe(259);
    expect(last.path).toBe(
      'GCUSTOMER-REC.GACCOUNTS[2].ACCOUNT-DETAILS.GTRANSACTIONS[3].TRANS-DATE',
    );
    expect(occurrenceLabel(last.occurrence)).toBe('GACCOUNTS 2/2 ; GTRANSACTIONS 3/3');
  });

  it('includes group and REDEFINES rows, flagged', () => {
    const rows = expandSample();
    const accounts = rows.filter((r) => r.name === 'GACCOUNTS');
    expect(accounts).toHaveLength(2);
    expect(accounts.every((r) => r.isGroup)).toBe(true);
    expect(accounts.map((r) => [r.start, r.end])).toEqual([
      [116, 192],
      [193, 269],
    ]);
    const alt = rows.find((r) => r.name === 'ALT-ACCOUNT-NO')!;
    expect([alt.start, alt.end]).toEqual([116, 135]);
    const altGroup = rows.find((r) => r.name === 'GACCOUNT-ALT')!;
    expect(altGroup.redefines).toBe('GACCOUNTS');
  });

  it('emits the expected total row count for the sample copybook', () => {
    // root + (GCUST-INFO + 6) + 2*(GACCOUNTS + ACCOUNT-DETAILS + 3 + 3*(GTRANSACTIONS + 3))
    //   + (GACCOUNT-ALT + 2) + FILLER = 46
    expect(expandSample()).toHaveLength(46);
  });
});

describe('layoutToCsv', () => {
  it('renders the header and plain rows with CRLF endings', () => {
    const csv = layoutToCsv(expandSample());
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe('Field,Path,Level,Start,End,Length,PIC,Usage,Occurrence,Redefines,Group');
    expect(lines).toContain('CUSTOMER-ID,GCUSTOMER-REC.GCUST-INFO.CUSTOMER-ID,3,1,8,8,9(8),DISPLAY,,,N');
    expect(lines).toContain(
      'TRANS-DATE,GCUSTOMER-REC.GACCOUNTS[2].ACCOUNT-DETAILS.GTRANSACTIONS[3].TRANS-DATE,5,252,259,8,9(8),DISPLAY,GACCOUNTS 2/2 ; GTRANSACTIONS 3/3,,N');
    expect(lines).toHaveLength(1 + 46 + 1); // header + rows + trailing newline
    expect(csv.endsWith('\r\n')).toBe(true);
  });

  it('quotes cells containing commas or quotes', () => {
    const [root] = parseCopybook('01 REC.\n  05 A PIC X(3).');
    const rows = expandLayout(root);
    rows[1].name = 'WEIRD,"NAME"';
    const csv = layoutToCsv(rows);
    expect(csv).toContain('"WEIRD,""NAME"""');
  });
});
