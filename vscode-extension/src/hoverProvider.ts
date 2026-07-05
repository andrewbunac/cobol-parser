import * as vscode from 'vscode';
import { isCopybookDocument, parseText, fieldAtPosition } from './copybookService';

/**
 * Feature 1 (inline): hovering a field in a copybook shows its byte position,
 * length, type, and OCCURS/REDEFINES info.
 */
export class CopybookHoverProvider implements vscode.HoverProvider {
  provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.ProviderResult<vscode.Hover> {
    if (!isCopybookDocument(document)) return undefined;
    let parsed;
    try {
      parsed = parseText(document.getText());
    } catch {
      return undefined;
    }
    const field = fieldAtPosition(parsed, position.line);
    if (!field) return undefined;

    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${field.name}**  \n`);
    md.appendMarkdown(
      field.length === 1
        ? `Position **${field.start}** · length **1**  \n`
        : `Position **${field.start}–${field.end}** · length **${field.length}**  \n`,
    );
    if (field.pic) md.appendMarkdown(`PIC \`${field.pic}\` · ${field.usage}  \n`);
    else md.appendMarkdown(`Group item  \n`);
    if (field.occurs) md.appendMarkdown(`OCCURS **${field.occurs}** times  \n`);
    if (field.redefines) md.appendMarkdown(`REDEFINES **${field.redefines}**  \n`);
    return new vscode.Hover(md);
  }
}
