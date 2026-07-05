import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCopybook } from './parser';
import { computeLayout, type LayoutField } from './layout';

const sample = readFileSync(join(__dirname, '../../sampledata/SAMPLE/sample.cbl'), 'utf8');

function fieldMap(): Map<string, LayoutField> {
  const [root] = parseCopybook(sample);
  const { fields } = computeLayout(root);
  const map = new Map<string, LayoutField>();
  for (const f of fields) if (!map.has(f.name)) map.set(f.name, f);
  return map;
}

describe('layout of sample.cpb (oracle)', () => {
  const f = fieldMap();

  it('places CUSTOMER-ID at 1-8', () => {
    expect(f.get('CUSTOMER-ID')).toMatchObject({ start: 1, end: 8, length: 8 });
  });

  it('places the GCUST-INFO group at 1-115', () => {
    expect(f.get('GCUST-INFO')).toMatchObject({ start: 1, end: 115, length: 115 });
  });

  it('handles implied decimal V without a byte (ACCOUNT-BALANCE = 12 bytes)', () => {
    expect(f.get('ACCOUNT-BALANCE')).toMatchObject({ start: 126, end: 137, length: 12 });
  });

  it('sizes each GACCOUNTS occurrence at 77 bytes starting at 116', () => {
    const g = f.get('GACCOUNTS')!;
    expect(g.length).toBe(77);
    expect(g.start).toBe(116);
    expect(g.occurs).toBe(2);
  });

  it('starts the first transaction at 139', () => {
    expect(f.get('TRANS-DATE')).toMatchObject({ start: 139, end: 146 });
  });

  it('overlays REDEFINES at the same start (116) without advancing the cursor', () => {
    expect(f.get('ALT-ACCOUNT-NO')).toMatchObject({ start: 116, end: 135 });
    expect(f.get('GACCOUNT-ALT')?.redefines).toBe('GACCOUNTS');
  });

  it('places FILLER after the full OCCURS array at 270-279', () => {
    expect(f.get('FILLER')).toMatchObject({ start: 270, end: 279, length: 10 });
  });

  it('computes a total record length of 279', () => {
    const [root] = parseCopybook(sample);
    expect(computeLayout(root).recordLength).toBe(279);
  });
});
