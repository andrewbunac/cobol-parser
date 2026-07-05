/**
 * Byte-length rules: how many bytes an elementary item occupies given its
 * PICTURE and USAGE. Group items get their length by summing children (handled
 * in the layout engine), so this only concerns elementary nodes.
 */
import type { CobolNode } from './types';

/** Bytes for a COMP / BINARY item by digit count. */
export function binaryBytes(digits: number): number {
  if (digits <= 4) return 2;
  if (digits <= 9) return 4;
  return 8; // up to 18 digits
}

/** Bytes for a COMP-3 / packed-decimal item: 2 digits per byte plus a sign nibble. */
export function packedBytes(digits: number): number {
  return Math.ceil((digits + 1) / 2);
}

/**
 * Byte length of a single occurrence of an elementary node. Throws if the node
 * is not elementary or lacks the information needed for its usage.
 */
export function elementaryLength(node: CobolNode): number {
  const pic = node.picture;

  switch (node.usage) {
    case 'COMP-1':
      return 4;
    case 'COMP-2':
      return 8;
    case 'COMP':
      if (!pic) throw new Error(`COMP item ${node.name} requires a PICTURE`);
      return binaryBytes(pic.digits);
    case 'COMP-3':
      if (!pic) throw new Error(`COMP-3 item ${node.name} requires a PICTURE`);
      return packedBytes(pic.digits);
    case 'DISPLAY':
    default: {
      if (!pic) throw new Error(`Elementary item ${node.name} requires a PICTURE`);
      // One byte per display position. V/implied decimal and overpunch S add
      // nothing; SIGN SEPARATE adds a single byte for the standalone sign.
      let len = pic.length;
      if (pic.signed && node.signSeparate) len += 1;
      return len;
    }
  }
}
