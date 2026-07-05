/** Shared webview helpers: nonce generation and a VSCode-themed base stylesheet. */

export function getNonce(): string {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) text += chars.charAt(Math.floor(Math.random() * chars.length));
  return text;
}

/** Base CSS that inherits VSCode theme variables. */
export const BASE_CSS = `
  * { box-sizing: border-box; }
  body {
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
    padding: 12px;
  }
  h1, h2 { font-weight: 600; }
  h1 { font-size: 1.15em; margin: 0 0 4px; }
  .muted { color: var(--vscode-descriptionForeground); }
  table { border-collapse: collapse; width: 100%; font-size: 0.92em; }
  th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); }
  th { position: sticky; top: 0; background: var(--vscode-editor-background); }
  td.num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
  code, .mono { font-family: var(--vscode-editor-font-family, monospace); }
  input, select, button {
    font-family: inherit; font-size: inherit; color: var(--vscode-input-foreground);
    background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent);
    padding: 3px 6px; border-radius: 3px;
  }
  button {
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    border: none; cursor: pointer; padding: 5px 12px;
  }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button:hover { background: var(--vscode-button-hoverBackground); }
  .toolbar { display: flex; gap: 8px; align-items: center; margin-bottom: 10px; flex-wrap: wrap; }
  .group-row { background: var(--vscode-editorWidget-background); font-weight: 600; }
  .search { flex: 1; min-width: 160px; }
  .scroll { overflow-x: auto; }
`;
