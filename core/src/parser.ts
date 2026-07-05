/**
 * Parses normalized copybook code into a {@link CobolNode} tree.
 *
 * Strategy: a data description entry runs from a level number up to the next
 * period (`.`). We gather all tokens for an entry (possibly spanning lines),
 * interpret the clauses, then attach the node to the tree by level number.
 */
import { normalize, type NormalizeOptions } from './reference-format';
import { parsePicture } from './picture';
import type { CobolNode, Occurs, Usage } from './types';

export interface ParseOptions extends NormalizeOptions {}

interface Entry {
  tokens: string[];
  sourceLine: number;
}

/** Split normalized lines into period-terminated entries, keeping source lines. */
function splitEntries(lines: { text: string; sourceLine: number }[]): Entry[] {
  const entries: Entry[] = [];
  let current: string[] = [];
  let startLine = -1;

  for (const line of lines) {
    // Tokenize: keep `.` as its own delimiter, respect parentheses in PIC.
    const tokens = tokenizeLine(line.text);
    for (const tok of tokens) {
      if (startLine === -1) startLine = line.sourceLine;
      if (tok === '.') {
        if (current.length > 0) {
          entries.push({ tokens: current, sourceLine: startLine });
        }
        current = [];
        startLine = -1;
      } else {
        current.push(tok);
      }
    }
  }
  if (current.length > 0) entries.push({ tokens: current, sourceLine: startLine });
  return entries;
}

/** Tokenize a line into words, splitting a trailing/standalone period. */
function tokenizeLine(text: string): string[] {
  const out: string[] = [];
  // Match: parenthesised PIC chunks stay glued; a period is its own token.
  const re = /"[^"]*"|'[^']*'|[^\s.]+(?:\([^)]*\))?|\./g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    let tok = m[0];
    // A word may end with a period that terminates the entry: "PIC X(3)."
    if (tok.length > 1 && tok.endsWith('.') && !tok.endsWith(').')) {
      out.push(tok.slice(0, -1));
      out.push('.');
    } else {
      out.push(tok);
    }
  }
  return out;
}

function parseUsageToken(tok: string): Usage | undefined {
  switch (tok.toUpperCase()) {
    case 'COMP':
    case 'COMP-4':
    case 'COMPUTATIONAL':
    case 'COMPUTATIONAL-4':
    case 'BINARY':
      return 'COMP';
    case 'COMP-3':
    case 'COMPUTATIONAL-3':
    case 'PACKED-DECIMAL':
      return 'COMP-3';
    case 'COMP-1':
    case 'COMPUTATIONAL-1':
      return 'COMP-1';
    case 'COMP-2':
    case 'COMPUTATIONAL-2':
      return 'COMP-2';
    case 'DISPLAY':
      return 'DISPLAY';
    default:
      return undefined;
  }
}

/** Interpret one entry's tokens into a partial node (no children yet). */
function interpretEntry(entry: Entry): CobolNode | null {
  const t = entry.tokens;
  const level = parseInt(t[0], 10);
  if (!Number.isFinite(level)) return null;

  // Level 88 (condition names) and 66 (renames) do not consume storage;
  // we skip them from the layout tree but do not error.
  if (level === 88 || level === 66) return null;

  const node: CobolNode = {
    level,
    name: 'FILLER',
    isFiller: true,
    usage: 'DISPLAY',
    children: [],
    sourceLine: entry.sourceLine,
  };

  let i = 1;
  // Optional data name (or FILLER) immediately after the level number.
  if (i < t.length && !isClauseKeyword(t[i])) {
    const name = t[i];
    if (name.toUpperCase() === 'FILLER') {
      node.name = 'FILLER';
      node.isFiller = true;
    } else {
      node.name = name;
      node.isFiller = false;
    }
    i++;
  }

  for (; i < t.length; i++) {
    const kw = t[i].toUpperCase();
    switch (kw) {
      case 'PIC':
      case 'PICTURE': {
        // "PICTURE IS X(3)" — skip an optional IS.
        let next = t[++i];
        if (next && next.toUpperCase() === 'IS') next = t[++i];
        if (!next) throw new Error(`Missing PICTURE string near level ${level}`);
        node.picture = parsePicture(next);
        break;
      }
      case 'REDEFINES':
        node.redefines = t[++i];
        break;
      case 'OCCURS':
        node.occurs = parseOccurs(t, i);
        // advance past the OCCURS clause tokens we consumed
        i = advanceOccurs(t, i);
        break;
      case 'VALUE':
      case 'VALUES': {
        let next = t[++i];
        if (next && next.toUpperCase() === 'IS') next = t[++i];
        node.value = next;
        break;
      }
      case 'USAGE': {
        let next = t[++i];
        if (next && next.toUpperCase() === 'IS') next = t[++i];
        const u = next ? parseUsageToken(next) : undefined;
        if (u) node.usage = u;
        break;
      }
      case 'SIGN':
        // e.g. SIGN IS LEADING SEPARATE
        while (i + 1 < t.length && !isClauseKeyword(t[i + 1])) {
          const s = t[++i].toUpperCase();
          if (s === 'SEPARATE') node.signSeparate = true;
        }
        break;
      case 'SYNC':
      case 'SYNCHRONIZED':
      case 'JUST':
      case 'JUSTIFIED':
      case 'BLANK':
        // Recognized but not layout-affecting for our ASCII model.
        break;
      default: {
        // A bare usage keyword (no USAGE prefix), e.g. "PIC 9(3) COMP-3".
        const u = parseUsageToken(t[i]);
        if (u) node.usage = u;
        break;
      }
    }
  }

  return node;
}

function isClauseKeyword(tok: string): boolean {
  return [
    'PIC',
    'PICTURE',
    'REDEFINES',
    'OCCURS',
    'VALUE',
    'VALUES',
    'USAGE',
    'SIGN',
    'SYNC',
    'SYNCHRONIZED',
    'JUST',
    'JUSTIFIED',
    'BLANK',
    'COMP',
    'COMP-1',
    'COMP-2',
    'COMP-3',
    'COMP-4',
    'COMP-5',
    'COMPUTATIONAL',
    'COMPUTATIONAL-1',
    'COMPUTATIONAL-2',
    'COMPUTATIONAL-3',
    'COMPUTATIONAL-4',
    'BINARY',
    'PACKED-DECIMAL',
  ].includes(tok.toUpperCase());
}

function parseOccurs(t: string[], at: number): Occurs {
  // OCCURS n TIMES [DEPENDING ON f]  OR  OCCURS min TO max TIMES DEPENDING ON f
  const first = parseInt(t[at + 1], 10);
  let count = first;
  let min: number | undefined;
  let dependingOn: string | undefined;

  if (t[at + 2] && t[at + 2].toUpperCase() === 'TO') {
    min = first;
    count = parseInt(t[at + 3], 10);
  }
  // Find DEPENDING ON in the remaining tokens of this clause.
  for (let j = at + 1; j < t.length; j++) {
    if (t[j].toUpperCase() === 'DEPENDING') {
      const on = t[j + 1] && t[j + 1].toUpperCase() === 'ON' ? j + 2 : j + 1;
      dependingOn = t[on];
      break;
    }
    if (isClauseKeyword(t[j]) && j > at + 1) break;
  }

  const occ: Occurs = { count };
  if (min !== undefined) occ.min = min;
  if (dependingOn) occ.dependingOn = dependingOn;
  return occ;
}

/** Return the index of the last token consumed by the OCCURS clause. */
function advanceOccurs(t: string[], at: number): number {
  let i = at + 1;
  // number
  i++;
  if (t[i] && t[i].toUpperCase() === 'TO') i += 2; // TO max
  if (t[i] && t[i].toUpperCase() === 'TIMES') i++;
  if (t[i] && t[i].toUpperCase() === 'DEPENDING') {
    i++;
    if (t[i] && t[i].toUpperCase() === 'ON') i++;
    i++; // field name
  }
  return i - 1;
}

/**
 * Parse a copybook string into an array of top-level (level 01) record trees.
 * Most copybooks define a single 01 record; we support several.
 */
export function parseCopybook(source: string, options: ParseOptions = {}): CobolNode[] {
  const lines = normalize(source, options);
  const entries = splitEntries(lines);

  const roots: CobolNode[] = [];
  // Stack of ancestors by descending level, used to attach children.
  const stack: CobolNode[] = [];

  for (const entry of entries) {
    const node = interpretEntry(entry);
    if (!node) continue;

    // Pop the stack until the top has a strictly lower level than this node.
    while (stack.length > 0 && stack[stack.length - 1].level >= node.level) {
      stack.pop();
    }

    if (stack.length === 0) {
      roots.push(node);
    } else {
      stack[stack.length - 1].children.push(node);
    }
    stack.push(node);
  }

  return roots;
}
