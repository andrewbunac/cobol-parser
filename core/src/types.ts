/**
 * Shared type model for the COBOL copybook toolkit.
 *
 * A copybook is parsed into a tree of {@link CobolNode}s. The layout engine then
 * annotates each node with a byte {@link FieldPosition}. Elementary nodes carry a
 * parsed {@link Picture} and {@link Usage} describing how their bytes are stored.
 */

/** COBOL USAGE (storage format) for an elementary item. */
export type Usage =
  | 'DISPLAY' // one byte per digit/char (default)
  | 'COMP-3' // packed decimal (BCD)
  | 'COMP' // binary integer (aka COMP-4 / BINARY)
  | 'COMP-1' // 4-byte IEEE float
  | 'COMP-2'; // 8-byte IEEE float

/** Broad category of a PICTURE clause. */
export type PictureCategory =
  | 'numeric'
  | 'alphanumeric'
  | 'alphabetic'
  | 'numeric-edited'
  | 'alphanumeric-edited';

/** A parsed PICTURE clause. */
export interface Picture {
  /** Original source text, e.g. "S9(7)V99". */
  raw: string;
  category: PictureCategory;
  /** Count of digit positions (for numeric) or character positions (for text). */
  length: number;
  /** Number of digits (numeric only). */
  digits: number;
  /** Number of fractional digits implied by V or P (numeric only). */
  scale: number;
  /** True when an S sign is present. */
  signed: boolean;
}

/** OCCURS (array) information on a node. */
export interface Occurs {
  /** Fixed / maximum number of repetitions. */
  count: number;
  /** Minimum for OCCURS DEPENDING ON, if present. */
  min?: number;
  /** Name of the DEPENDING ON control field, if present. */
  dependingOn?: string;
}

/** 1-based byte position of a field within a record. */
export interface FieldPosition {
  /** 1-based start byte (inclusive). */
  start: number;
  /** 1-based end byte (inclusive). */
  end: number;
  /** Byte length of a single occurrence. */
  length: number;
}

/** A node in the parsed copybook tree. */
export interface CobolNode {
  level: number;
  /** Data name, or "FILLER" for unnamed storage. */
  name: string;
  isFiller: boolean;
  picture?: Picture;
  usage: Usage;
  occurs?: Occurs;
  /** Name of the field this node REDEFINES, if any. */
  redefines?: string;
  /** Raw VALUE literal, if present. */
  value?: string;
  /** True for SIGN ... SEPARATE (adds one byte for the sign). */
  signSeparate?: boolean;
  children: CobolNode[];
  /** Byte layout, assigned by the layout engine. */
  position?: FieldPosition;
  /** Source line index (0-based) in the normalized copybook, for editor tooling. */
  sourceLine?: number;
}

/** True when a node has no PIC and therefore groups its children. */
export function isGroup(node: CobolNode): boolean {
  return node.picture === undefined && node.children.length > 0;
}

/** True when a node is an elementary (leaf) item with storage. */
export function isElementary(node: CobolNode): boolean {
  return !isGroup(node);
}
