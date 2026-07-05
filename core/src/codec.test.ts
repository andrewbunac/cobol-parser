import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCopybook } from './parser';
import { computeLayout } from './layout';
import { decodeField, encodeField } from './codec';
import { decodeRecord, encodeRecord } from './record';
import { generateSample } from './generate';
import type { CobolNode } from './types';

function elem(pic: string, usage: CobolNode['usage'] = 'DISPLAY', signSeparate = false): CobolNode {
  const [root] = parseCopybook(`01 T.\n  03 F PIC ${pic}${usage !== 'DISPLAY' ? ' ' + usage : ''}.`);
  computeLayout(root);
  const node = root.children[0];
  node.signSeparate = signSeparate;
  return node;
}

describe('DISPLAY numeric codec', () => {
  it('applies implied decimal on decode', () => {
    const node = elem('9(5)V99');
    expect(decodeField(node, Buffer.from('1234567'))).toBe('12345.67');
  });

  it('round-trips an unsigned value', () => {
    const node = elem('9(5)V99');
    expect(encodeField(node, '12345.67').toString('latin1')).toBe('1234567');
  });

  it('encodes and decodes a negative overpunch sign', () => {
    const node = elem('S9(4)');
    const enc = encodeField(node, '-123');
    // Last digit 3 -> negative overpunch 'L'.
    expect(enc.toString('latin1')).toBe('012L');
    expect(decodeField(node, enc)).toBe('-123');
  });

  it('handles SIGN SEPARATE', () => {
    const node = elem('S9(3)', 'DISPLAY', true);
    const enc = encodeField(node, '-12');
    expect(enc.toString('latin1')).toBe('-012');
    expect(decodeField(node, enc)).toBe('-12');
  });
});

describe('COMP-3 packed decimal', () => {
  it('decodes a known packed value', () => {
    // 12345 positive with scale 2 -> 123.45, packed as 12 34 5C
    const node = elem('9(3)V99', 'COMP-3');
    const buf = Buffer.from([0x12, 0x34, 0x5c]);
    expect(decodeField(node, buf)).toBe('123.45');
  });

  it('round-trips a negative packed value', () => {
    const node = elem('S9(5)', 'COMP-3');
    const enc = encodeField(node, '-6789');
    expect(decodeField(node, enc)).toBe('-6789');
  });
});

describe('COMP binary', () => {
  it('decodes a 2-byte big-endian integer', () => {
    const node = elem('9(4)', 'COMP');
    expect(decodeField(node, Buffer.from([0x01, 0x00]))).toBe('256');
  });

  it('round-trips a negative 4-byte integer', () => {
    const node = elem('S9(9)', 'COMP');
    const enc = encodeField(node, '-70000');
    expect(enc.length).toBe(4);
    expect(decodeField(node, enc)).toBe('-70000');
  });
});

describe('record round-trip on sample.cpb', () => {
  const sample = `01 REC.
  03 ID PIC 9(4).
  03 NAME PIC X(6).
  03 BAL PIC S9(4)V99.`;

  it('decode -> encode is byte-identical', () => {
    const [root] = parseCopybook(sample);
    computeLayout(root);
    // ID=1234, NAME='ALICE ', BAL S9(4)V99 = 6 bytes '00123D' (D = +4 overpunch)
    // => +0012.34. Record length 4+6+6 = 16.
    const original = Buffer.from('1234ALICE 00123D', 'latin1');
    const decoded = decodeRecord(root, original);
    const reencoded = encodeRecord(root, decoded);
    expect(reencoded.toString('latin1')).toBe(original.toString('latin1'));
  });

  it('generates an encodable sample record of the right length', () => {
    const [root] = parseCopybook(sample);
    const layout = computeLayout(root);
    const sampleValue = generateSample(root);
    const buf = encodeRecord(root, sampleValue);
    expect(buf.length).toBe(layout.recordLength);
  });
});

describe('decode of real sampledata.dat (leading fields)', () => {
  it('reads CUSTOMER-ID and CUSTOMER-NAME from the first record', () => {
    const cb = readFileSync(join(__dirname, '../../sampledata/SAMPLE/sample.cbl'), 'utf8');
    const data = readFileSync(join(__dirname, '../../sampledata/SAMPLE/sampledata.dat'));
    const [root] = parseCopybook(cb);
    const layout = computeLayout(root);
    const rec = decodeRecord(root, data.subarray(0, layout.recordLength)) as Record<string, any>;
    expect(rec['GCUST-INFO']['CUSTOMER-ID']).toBe('12345678');
    expect(rec['GCUST-INFO']['CUSTOMER-NAME']).toBe('JOHN DOE');
  });
});
