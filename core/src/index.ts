/**
 * @cobol-parser/core — public API.
 *
 * Typical flow:
 *   const [root] = parseCopybook(text);
 *   const layout = computeLayout(root);      // field positions (feature 1)
 *   const value = decodeRecord(root, buffer); // read data     (feature 2)
 *   const out   = encodeRecord(root, value);  // write data    (feature 3)
 */
export * from './types';
export { normalize } from './reference-format';
export { parsePicture } from './picture';
export { parseCopybook, type ParseOptions } from './parser';
export { elementaryLength, binaryBytes, packedBytes } from './usage';
export { computeLayout, type LayoutResult, type LayoutField } from './layout';
export { decodeField, encodeField } from './codec';
export {
  decodeRecord,
  encodeRecord,
  splitRecords,
  type RecordValue,
  type DecodeOptions,
} from './record';
export { generateSample, defaultFieldValue, type GenerateOptions } from './generate';
export { emitCopybook, type EmitOptions } from './emit';
export {
  CopybookModel,
  type FieldSpec,
  type InsertPosition,
} from './copybook-model';
export {
  expandLayout,
  layoutToCsv,
  occurrenceLabel,
  type ExpandedField,
  type OccurrenceRef,
} from './export';
export {
  compareCopybooks,
  type CompareOptions,
  type CompareFieldInfo,
  type ComparisonResult,
  type DiffEntry,
  type DiffKind,
} from './compare';
export {
  migrateRecord,
  migrateBuffer,
  findNewFields,
  truncationMessage,
  type MigrateOptions,
  type MigrateWarning,
  type MigrateBufferResult,
} from './migrate';

import { parseCopybook } from './parser';
import { computeLayout, type LayoutResult } from './layout';

/** Parse a copybook and compute the layout of its first record in one call. */
export function analyzeCopybook(source: string): LayoutResult {
  const roots = parseCopybook(source);
  if (roots.length === 0) throw new Error('No record (level 01) found in copybook');
  return computeLayout(roots[0]);
}
