/**
 * Field-level codec: converts the bytes of a single elementary field to a
 * JS value and back. Numeric values are represented as decimal **strings** to
 * preserve precision for large (up to 18-digit) COMP-3 / COMP fields.
 *
 * Data is assumed ASCII/UTF-8. Signed DISPLAY numerics use standard zoned
 * "overpunch" on the trailing byte (the COBOL default) unless SIGN SEPARATE is
 * set, in which case a leading/trailing `+`/`-` character carries the sign.
 */
import { elementaryLength } from './usage';
import type { CobolNode } from './types';

/** ASCII zoned overpunch: last digit byte encodes digit + sign. */
const OVERPUNCH_POS: Record<string, string> = {
  '{': '0', A: '1', B: '2', C: '3', D: '4', E: '5', F: '6', G: '7', H: '8', I: '9',
};
const OVERPUNCH_NEG: Record<string, string> = {
  '}': '0', J: '1', K: '2', L: '3', M: '4', N: '5', O: '6', P: '7', Q: '8', R: '9',
};
const ENCODE_POS = '{ABCDEFGHI';
const ENCODE_NEG = '}JKLMNOPQR';

/** Insert an implied decimal point into an all-digits string at `scale`. */
function applyScale(digits: string, scale: number): string {
  if (scale <= 0) return digits;
  const padded = digits.padStart(scale + 1, '0');
  const cut = padded.length - scale;
  return `${padded.slice(0, cut)}.${padded.slice(cut)}`;
}

/** Strip an implied decimal back into an all-digits string of length `digits`. */
function stripScale(value: string, digits: number, scale: number): string {
  let neg = false;
  let v = value.trim();
  if (v.startsWith('+')) v = v.slice(1);
  else if (v.startsWith('-')) {
    neg = true;
    v = v.slice(1);
  }
  let [intPart = '', fracPart = ''] = v.split('.');
  intPart = intPart.replace(/\D/g, '');
  fracPart = fracPart.replace(/\D/g, '');
  // Align fractional part to the field scale.
  fracPart = fracPart.slice(0, scale).padEnd(scale, '0');
  let all = (intPart + fracPart).replace(/^0+(?=\d)/, '');
  // Left-truncate / zero-pad to the exact digit count.
  all = all.slice(-digits).padStart(digits, '0');
  return (neg ? '-' : '') + all;
}

export function decodeField(node: CobolNode, bytes: Buffer): string {
  const pic = node.picture;

  switch (node.usage) {
    case 'COMP-1':
      return String(bytes.readFloatBE(0));
    case 'COMP-2':
      return String(bytes.readDoubleBE(0));
    case 'COMP': {
      const n = readBinaryBE(bytes);
      return applySignedScale(n, pic?.scale ?? 0);
    }
    case 'COMP-3':
      return decodePacked(bytes, pic?.scale ?? 0);
    case 'DISPLAY':
    default: {
      if (!pic) return bytes.toString('latin1');
      if (pic.category === 'numeric') return decodeDisplayNumeric(node, bytes);
      // Text / edited: return characters, right-trimmed of padding spaces.
      return bytes.toString('latin1').replace(/\s+$/, '');
    }
  }
}

export function encodeField(node: CobolNode, value: string): Buffer {
  const len = elementaryLength(node);
  const pic = node.picture;

  switch (node.usage) {
    case 'COMP-1': {
      const b = Buffer.alloc(4);
      b.writeFloatBE(Number(value), 0);
      return b;
    }
    case 'COMP-2': {
      const b = Buffer.alloc(8);
      b.writeDoubleBE(Number(value), 0);
      return b;
    }
    case 'COMP':
      return encodeBinaryBE(stripScale(value, pic?.digits ?? 0, pic?.scale ?? 0), len);
    case 'COMP-3':
      return encodePacked(value, pic?.digits ?? 0, pic?.scale ?? 0, len);
    case 'DISPLAY':
    default: {
      if (pic && pic.category === 'numeric') return encodeDisplayNumeric(node, value, len);
      // Text: right-pad with spaces, truncate to field length.
      const b = Buffer.alloc(len, 0x20);
      b.write(value.slice(0, len), 'latin1');
      return b;
    }
  }
}

// --- DISPLAY numeric (zoned decimal) ---------------------------------------

function decodeDisplayNumeric(node: CobolNode, bytes: Buffer): string {
  const pic = node.picture!;
  const chars = bytes.toString('latin1');
  let sign = 1;
  let digits: string;

  if (pic.signed && node.signSeparate) {
    // Leading or trailing standalone sign character.
    if (chars[0] === '+' || chars[0] === '-') {
      sign = chars[0] === '-' ? -1 : 1;
      digits = chars.slice(1);
    } else {
      const last = chars[chars.length - 1];
      sign = last === '-' ? -1 : 1;
      digits = chars.slice(0, -1);
    }
  } else if (pic.signed) {
    // Overpunch on the last byte.
    const body = chars.slice(0, -1);
    const last = chars[chars.length - 1];
    if (last in OVERPUNCH_NEG) {
      sign = -1;
      digits = body + OVERPUNCH_NEG[last];
    } else if (last in OVERPUNCH_POS) {
      digits = body + OVERPUNCH_POS[last];
    } else {
      digits = body + last;
    }
  } else {
    digits = chars;
  }

  // Normalize to canonical form: strip leading zeros in the integer part.
  digits = digits.replace(/\D/g, '').padStart(pic.digits, '0').replace(/^0+(?=\d)/, '');
  const scaled = applyScale(digits, pic.scale);
  return sign < 0 ? `-${scaled}` : scaled;
}

function encodeDisplayNumeric(node: CobolNode, value: string, len: number): Buffer {
  const pic = node.picture!;
  const withSign = stripScale(value, pic.digits, pic.scale);
  const neg = withSign.startsWith('-');
  let digits = withSign.replace('-', '');

  if (pic.signed && node.signSeparate) {
    const signChar = neg ? '-' : '+';
    const b = Buffer.alloc(len, 0x20);
    b.write(signChar + digits, 'latin1');
    return b;
  }
  if (pic.signed) {
    // Overpunch the last digit.
    const lastDigit = digits[digits.length - 1];
    const table = neg ? ENCODE_NEG : ENCODE_POS;
    digits = digits.slice(0, -1) + table[Number(lastDigit)];
  }
  const b = Buffer.alloc(len, 0x30); // pad with '0'
  b.write(digits.slice(-len), 'latin1');
  return b;
}

// --- COMP-3 packed decimal --------------------------------------------------

function decodePacked(bytes: Buffer, scale: number): string {
  let digits = '';
  for (let i = 0; i < bytes.length; i++) {
    const hi = (bytes[i] >> 4) & 0xf;
    const lo = bytes[i] & 0xf;
    if (i < bytes.length - 1) {
      digits += hi.toString(10) + lo.toString(10);
    } else {
      digits += hi.toString(10); // last low nibble is the sign
    }
  }
  const signNibble = bytes[bytes.length - 1] & 0xf;
  const neg = signNibble === 0xd || signNibble === 0xb;
  const scaled = applyScale(digits.replace(/^0+(?=\d)/, ''), scale);
  return neg ? `-${scaled}` : scaled;
}

function encodePacked(value: string, picDigits: number, scale: number, len: number): Buffer {
  const withSign = stripScale(value, picDigits, scale);
  const neg = withSign.startsWith('-');
  let digits = withSign.replace('-', '');
  // Packed decimal holds an odd number of digit nibbles (2*len - 1).
  const nibbleCount = len * 2 - 1;
  digits = digits.slice(-nibbleCount).padStart(nibbleCount, '0');
  const b = Buffer.alloc(len);
  let d = 0;
  for (let i = 0; i < len; i++) {
    const hi = Number(digits[d++] ?? '0');
    let lo: number;
    if (i < len - 1) {
      lo = Number(digits[d++] ?? '0');
    } else {
      lo = neg ? 0xd : 0xc; // sign nibble
    }
    b[i] = (hi << 4) | lo;
  }
  return b;
}

// --- COMP binary ------------------------------------------------------------

function readBinaryBE(bytes: Buffer): bigint {
  let v = 0n;
  for (const byte of bytes) v = (v << 8n) | BigInt(byte);
  // Two's-complement sign extension.
  const bits = BigInt(bytes.length * 8);
  const signBit = 1n << (bits - 1n);
  if (v & signBit) v -= 1n << bits;
  return v;
}

function encodeBinaryBE(intString: string, len: number): Buffer {
  const neg = intString.startsWith('-');
  let v = BigInt(intString.replace('-', '') || '0');
  if (neg) v = (1n << BigInt(len * 8)) - v; // two's complement
  const b = Buffer.alloc(len);
  for (let i = len - 1; i >= 0; i--) {
    b[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return b;
}

function applySignedScale(n: bigint, scale: number): string {
  const neg = n < 0n;
  const abs = (neg ? -n : n).toString();
  const scaled = applyScale(abs, scale);
  return neg ? `-${scaled}` : scaled;
}
