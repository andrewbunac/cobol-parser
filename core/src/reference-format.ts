/**
 * Normalizes copybook source lines.
 *
 * COBOL source comes in two flavours:
 *  - **Reference (fixed) format**: cols 1-6 sequence numbers, col 7 indicator
 *    (`*`/`/` comment, `-` continuation), cols 8-72 the code (Area A/B), cols
 *    73-80 an identification field.
 *  - **Free format**: the whole line is code.
 *
 * We strip the sequence/indicator/identification areas so downstream tokenizing
 * only ever sees the actual code.
 */

export interface NormalizeOptions {
  /** Force a specific format instead of auto-detecting. */
  format?: 'auto' | 'fixed' | 'free';
}

export interface NormalizedLine {
  /** Code text with reference-format areas removed and right-trimmed. */
  text: string;
  /** 0-based index into the original source line array. */
  sourceLine: number;
  /** Original sequence number (cols 1-6) when fixed format, else "". */
  sequence: string;
}

/**
 * Heuristic: a copybook is fixed-format when a healthy share of non-empty lines
 * begin with 6 digits/spaces followed by a space or level-ish content in the
 * indicator area. We look specifically for a 6-char numeric sequence area.
 */
function looksFixedFormat(lines: string[]): boolean {
  let checked = 0;
  let matched = 0;
  for (const line of lines) {
    if (line.trim() === '') continue;
    checked++;
    // A 6-digit sequence area followed by indicator col is the strong signal.
    if (/^[0-9]{6}[ \-*/]/.test(line)) matched++;
    if (checked >= 20) break;
  }
  return checked > 0 && matched / checked >= 0.5;
}

function stripFixed(line: string): string {
  // Indicator column (7). `*` or `/` mark a comment line -> drop entirely.
  const indicator = line[6];
  if (indicator === '*' || indicator === '/') return '';
  // Code area is cols 8-72 (indices 7-71). Identification area 73-80 dropped.
  return line.slice(7, 72).replace(/\s+$/, '');
}

/** Normalize raw copybook text into code-only lines with source mapping. */
export function normalize(source: string, options: NormalizeOptions = {}): NormalizedLine[] {
  const rawLines = source.split(/\r\n|\r|\n/);
  const format =
    options.format && options.format !== 'auto'
      ? options.format
      : looksFixedFormat(rawLines)
        ? 'fixed'
        : 'free';

  const out: NormalizedLine[] = [];
  rawLines.forEach((line, i) => {
    let text: string;
    let sequence = '';
    if (format === 'fixed') {
      sequence = line.slice(0, 6);
      text = stripFixed(line);
    } else {
      // Free format: still honour a leading `*` comment marker.
      const trimmed = line.replace(/\s+$/, '');
      text = /^\s*[*/]/.test(trimmed) ? '' : trimmed;
    }
    if (text.trim() !== '') {
      out.push({ text, sourceLine: i, sequence });
    }
  });
  return out;
}
