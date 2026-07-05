# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A COBOL copybook toolkit: parse copybooks, compute the byte position of every field, and
view/edit fixed-width COBOL data. Three npm-workspace packages share one parser.

## Layout

- `core/` (`@cobol-parser/core`) — framework-agnostic parser, layout engine, and codec.
  **All copybook logic lives here**; the CLI and extension are thin shells over it.
  - `reference-format.ts` strips fixed-format columns → `parser.ts` builds a `CobolNode` tree →
    `picture.ts`/`usage.ts` size fields → `layout.ts` assigns 1-based byte positions →
    `codec.ts`/`record.ts` decode/encode data → `copybook-model.ts`/`emit.ts` edit & re-emit →
    `migrate.ts` carries decoded data from an old layout to a structurally edited one.
- `cli/` (`@cobol-parser/cli`) — `commander` CLI, bin `cobol` (`layout`/`read`/`write`/`gen`/`emit`/`migrate`).
- `vscode-extension/` (`cobol-copybook-toolkit`) — **priority deliverable**. esbuild-bundled;
  panels in `src/*Panel.ts`, providers in `src/*Provider.ts`, wired in `src/extension.ts`.

## Commands

```bash
npm install
npm run build      # core (tsc) + cli (tsc) + extension (esbuild bundle)
npm link -w @cobol-parser/cli  # Make cobol command available globally (one-time setup)
npm test           # core Vitest suite (npm test -w @cobol-parser/core)
```

- Reference workspaces by **package name** (`-w @cobol-parser/core`), not folder.
- The extension is bundled with `node vscode-extension/esbuild.js`; esbuild does **not**
  typecheck — run `tsc -p vscode-extension/tsconfig.json --noEmit` to check types.
- Run the extension with **F5** ("Run Extension" launch config).
- All four **COBOL:** commands are contributed to the editor & Explorer right-click menus
  (plus the Command Palette). Menu contributions live in `vscode-extension/package.json`;
  changing them requires restarting the F5 host (or repackaging the `.vsix`).
- After rebuilding the CLI, the `cobol` command automatically picks up changes (symlink points to rebuilt output).

## Conventions

- TypeScript, strict mode (`tsconfig.base.json`), `noUnusedLocals` on — no dead code.
- Numeric field values are decimal **strings** end-to-end (preserve 18-digit precision).
- Byte positions are **1-based inclusive** (`{ start, end, length }`).
- Data is ASCII/UTF-8; the codec is behind an interface so EBCDIC can be added later.
- `CopybookModel.update()` renaming a field records the rename in `model.renames`
  (current name → original name, chains collapsed). Data migration (`migrate.ts`) relies
  on this to carry a value across a rename instead of treating it as delete+insert.

## Test oracle

`sampledata/SAMPLE/sample.cbl` + `sampledata/SAMPLE/sampledata.dat` are the fixtures. The hand-verified
layout (record length **279**, e.g. `CUSTOMER-ID` = 1–8, each `GACCOUNTS` occurrence = 77 bytes,
`REDEFINES` starts at 116, `FILLER` = 270–279) is asserted in `core/src/layout.test.ts`.
Note: the `.dat` is hand-typed and not rigorously padded past the first record's leading fields.
