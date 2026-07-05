/**
 * Sample-record generation: builds a default value object for a copybook that
 * {@link encodeRecord} can turn into a valid fixed-width record.
 */
import { isGroup, type CobolNode } from './types';
import type { RecordValue } from './record';

export interface GenerateOptions {
  /** Randomize values instead of using neutral defaults. */
  random?: boolean;
}

function randomDigits(n: number): string {
  let s = '';
  for (let i = 0; i < n; i++) s += Math.floor(Math.random() * 10).toString();
  return s;
}

function defaultElementary(node: CobolNode, opts: GenerateOptions): string {
  const pic = node.picture;
  if (!pic) return '';
  if (pic.category === 'numeric' || pic.category === 'numeric-edited') {
    const intDigits = pic.digits - pic.scale;
    const digits = opts.random ? randomDigits(pic.digits) : '0'.repeat(pic.digits);
    const intPart = digits.slice(0, intDigits) || '0';
    const frac = pic.scale > 0 ? '.' + digits.slice(intDigits) : '';
    return String(Number(intPart)) + frac;
  }
  // Text: fill with a readable placeholder or spaces.
  if (opts.random) {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let s = '';
    for (let i = 0; i < pic.length; i++) s += letters[Math.floor(Math.random() * 26)];
    return s;
  }
  return '';
}

/** Neutral default for one elementary field: '0' for numerics, '' for text. */
export function defaultFieldValue(node: CobolNode): string {
  return defaultElementary(node, {});
}

function genValue(node: CobolNode, opts: GenerateOptions): RecordValue {
  if (isGroup(node)) {
    const obj: { [name: string]: RecordValue } = {};
    for (const child of node.children) {
      if (child.redefines) continue;
      if (child.occurs) {
        obj[child.name] = Array.from({ length: child.occurs.count }, () => genValue(child, opts));
      } else {
        obj[child.name] = genValue(child, opts);
      }
    }
    return obj;
  }
  return defaultElementary(node, opts);
}

/** Build a sample value object for a record tree. */
export function generateSample(root: CobolNode, opts: GenerateOptions = {}): RecordValue {
  return genValue(root, opts);
}
