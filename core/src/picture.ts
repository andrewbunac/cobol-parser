/**
 * Parses a COBOL PICTURE string into a structured {@link Picture}.
 *
 * Supported symbols:
 *  - `9`  numeric digit
 *  - `X`  any character (alphanumeric)
 *  - `A`  alphabetic
 *  - `S`  sign (no byte in DISPLAY unless SIGN SEPARATE)
 *  - `V`  implied decimal point (no byte)
 *  - `P`  assumed decimal scaling position (no byte, counts toward scale)
 *  - editing symbols `Z * , . $ - + B / 0 CR DB` (numeric/alphanumeric edited)
 *
 * A repeat count may follow any symbol as `(n)`, e.g. `9(8)`, `X(30)`, `S9(7)V99`.
 */
import type { Picture, PictureCategory } from './types';

interface Sym {
  ch: string;
  count: number;
}

/** Expand a PIC string into a flat list of (symbol, repeat) pairs. */
function tokenizePicture(raw: string): Sym[] {
  const syms: Sym[] = [];
  const s = raw.toUpperCase();
  let i = 0;
  while (i < s.length) {
    let ch = s[i];
    // Two-character editing symbols.
    if ((ch === 'C' && s[i + 1] === 'R') || (ch === 'D' && s[i + 1] === 'B')) {
      syms.push({ ch: ch + s[i + 1], count: 1 });
      i += 2;
      continue;
    }
    i++;
    let count = 1;
    if (s[i] === '(') {
      const close = s.indexOf(')', i);
      if (close === -1) throw new Error(`Malformed PICTURE, missing ')': ${raw}`);
      count = parseInt(s.slice(i + 1, close), 10);
      if (!Number.isFinite(count) || count < 1) {
        throw new Error(`Invalid repeat count in PICTURE: ${raw}`);
      }
      i = close + 1;
    }
    syms.push({ ch, count });
  }
  return syms;
}

const NUMERIC_EDIT = new Set(['Z', '*', ',', '.', '$', '-', '+', 'B', '/', '0', 'CR', 'DB']);

export function parsePicture(raw: string): Picture {
  const syms = tokenizePicture(raw);

  let digits = 0; // counts 9 (and 9-like edited digit positions)
  let charLength = 0; // total DISPLAY byte positions for text categories
  let scale = 0;
  let signed = false;
  let sawV = false;
  let hasText = false; // X or A
  let hasNumeric = false; // 9
  let hasEdit = false;

  for (const { ch, count } of syms) {
    switch (ch) {
      case '9':
        hasNumeric = true;
        digits += count;
        if (sawV) scale += count;
        break;
      case 'X':
        hasText = true;
        charLength += count;
        break;
      case 'A':
        hasText = true;
        charLength += count;
        break;
      case 'S':
        signed = true;
        break;
      case 'V':
        sawV = true;
        break;
      case 'P':
        // Scaling position: counts toward scale but stores no digit.
        if (sawV || scale > 0) scale += count;
        else scale += count; // leading P also shifts scale
        break;
      default:
        if (NUMERIC_EDIT.has(ch)) {
          hasEdit = true;
          // Edited digit-holding positions occupy display bytes.
          charLength += count * ch.length;
        } else {
          throw new Error(`Unsupported PICTURE symbol '${ch}' in ${raw}`);
        }
    }
  }

  let category: PictureCategory;
  let length: number;

  if (hasEdit) {
    category = hasText ? 'alphanumeric-edited' : 'numeric-edited';
    // For edited numeric the stored DISPLAY length is the full mask width,
    // which is the sum of digit positions plus inserted edit chars.
    length = digits + charLength;
  } else if (hasText) {
    // Any X makes it alphanumeric; a PIC of only A positions is alphabetic.
    category = syms.some((s) => s.ch === 'X') ? 'alphanumeric' : 'alphabetic';
    length = charLength;
  } else if (hasNumeric) {
    category = 'numeric';
    length = digits;
  } else {
    throw new Error(`PICTURE has no data symbols: ${raw}`);
  }

  return {
    raw: raw.toUpperCase(),
    category,
    length,
    digits,
    scale,
    signed,
  };
}
