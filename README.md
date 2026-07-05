# COBOL Copybook Toolkit

Parse COBOL copybooks, see the exact byte position of every field, and view / edit
fixed-width COBOL data records — without doing the column arithmetic by hand.

Three npm-workspace packages share one parser:

| Package | What it is |
|---|---|
| [`core/`](core) — `@cobol-parser/core` | Framework-agnostic parser, layout engine, and data codec. All copybook logic lives here. |
| [`vscode-extension/`](vscode-extension) — **priority** | VSCode extension: layout view, hover positions, fields tree, data editor, copybook editor. |
| [`cli/`](cli) — `@cobol-parser/cli` | `cobol` command-line toolkit over the same core. |

## What it understands

- Level numbers, group vs. elementary items, `FILLER`, `88`/`66` (skipped from storage).
- PICTURE: `9`, `X`, `A`, `S`, `V` (implied decimal), `P`, and edited symbols.
- USAGE: `DISPLAY`, `COMP-3`/`PACKED-DECIMAL`, `COMP`/`BINARY`/`COMP-4`, `COMP-1`, `COMP-2`.
- `OCCURS n TIMES` (including nested) and `OCCURS DEPENDING ON` (fixed max).
- `REDEFINES` (overlays the same bytes without advancing the record cursor).
- Reference (fixed) format with sequence numbers **and** free format (auto-detected).

Data is treated as ASCII/UTF-8. Signed DISPLAY numerics use zoned overpunch by default
(or a separate sign with `SIGN SEPARATE`). The codec sits behind an interface so an
EBCDIC code-page layer can be added later without touching the parser or layout engine.

## Setup

```bash
npm install
npm run build      # builds core, cli, and bundles the extension
npm link -w @cobol-parser/cli  # make cobol command available globally (one-time)
npm test           # runs the core test suite (layout oracle + codec round-trips)
```

## CLI usage

```bash
# Feature 1 — field byte positions
cobol layout sampledata/SAMPLE/sample.cbl
cobol layout sampledata/SAMPLE/sample.cbl --json
cobol layout sampledata/SAMPLE/sample.cbl --csv > layout.csv   # every OCCURS occurrence
#   expanded with absolute Start/End — ready for Excel =MID(record, Start, Length) parsing

# Feature 2 — decode a data file to JSON
cobol read sampledata/SAMPLE/sample.cbl sampledata/SAMPLE/sampledata.dat --record 1

# Feature 3 — generate a sample record, or write edited JSON back to fixed-width
cobol gen  sampledata/SAMPLE/sample.cbl -o out.dat --random
cobol write sampledata/SAMPLE/sample.cbl values.json -o out.dat

# Feature 4 — apply structural edits and re-emit the copybook
cobol emit sampledata/SAMPLE/sample.cbl --edits edits.json --seq

# Feature 5 — migrate fixed-width data files to an edited copybook layout
cobol migrate sampledata/SAMPLE/sample.cbl sampledata/SAMPLE/sampledata.dat --edits edits.json --defaults defaults.json -o out/

# Feature 6 — compare two copybook files and migrate data between them
cobol diff sampledata/SAMPLE/sample.cbl sampledata/SAMPLE2/sample.cbl
cobol migrate sampledata/SAMPLE/sample.cbl sampledata/SAMPLE/sampledata.dat \
  --to sampledata/SAMPLE2/sample.cbl --map map.json --defaults defaults.json -o out/
```

`cobol diff` classifies every field as unchanged / changed / added / removed, flags
changes that risk data loss, and suggests likely renames (`rename of X?`). Confirm the
renames you agree with in a JSON map file (`{ "NEW-NAME": "OLD-NAME" }`) and pass it to
`cobol migrate --to` — a mapped field's values are carried instead of being dropped and
re-defaulted.

`cobol migrate` decodes each data file against the **original** copybook, carries values
across renames/inserts/deletes/retypes (matching `emit`'s edits format — a rename is
tracked, not treated as delete+insert), and writes a migrated copy per input file
(`name.migrated.ext` next to the original unless `-o` says otherwise). Truncation
warnings are printed per record when a carried value doesn't fit its new PIC. See
`sampledata/SAMPLE/sample.cbl` for a worked example of before/after copybooks.

(After rebuilding with `npm run build`, the `cobol` command automatically picks up changes.)

## VSCode extension

### Development mode

Open the `vscode-extension` folder and press **F5** ("Run Extension"). In the launched
window, open a copybook (`.cbl`/`.cpy`/`.cpb`/`.cob`) and use the **COBOL:** commands —
all four are available from the editor right-click menu, the Explorer right-click menu,
and the Command Palette (Cmd+Shift+P → type "COBOL"):

- **Show Copybook Layout** — searchable field/position table; click a row to jump to source.
- **Open Data Editor** — decode a data file (or a generated sample) into an editable form;
  edit values and **Save** a re-encoded fixed-width file.
- **Edit Copybook Layout** — change a field's type, rename, adjust OCCURS, insert/delete
  fields; positions recompute live and you can write the result back to the document.
  Also lets you **attach existing fixed-width data files** and preview them migrated
  against your live edits, then save migrated copies — so restructuring a copybook with
  thousands of fields doesn't leave your test data behind.
- **Migrate Data** — pick a FROM and a TO copybook (two existing files), review the
  field-by-field comparison, accept suggested rename mappings (or map fields manually),
  type values for added fields, attach data files, check the before/after preview, and
  approve to write `.migrated` copies. Offers a JSON migration report as an audit trail.
  `sampledata/SAMPLE/sample.cbl` → `sampledata/SAMPLE2/sample.cbl` is a ready-made demo pair.

Hovering a field in a copybook shows its position/length/type, and the Explorer gains a
**Copybook Fields** tree.

### Local installation

To package and install the extension locally:

```bash
npm install -g @vscode/vsce  # one-time setup
cd vscode-extension
vsce package                  # creates cobol-copybook-toolkit-0.1.0.vsix
```

Then in VSCode:
1. Go to Extensions (Cmd+Shift+X)
2. Click the `...` menu → "Install from VSIX..."
3. Select the `.vsix` file

For development, **F5 is faster** — no packaging needed and changes auto-reload.

Note: menu entries and other `package.json` contributions are baked into the `.vsix` at
package time — after changing them, re-run `vsce package` and reinstall (or just restart
the F5 dev host).
