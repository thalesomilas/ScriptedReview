import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';
import { continuePrompt } from '../core/playbook';

/** Opens Copilot Chat in agent mode with a prompt; falls back to the clipboard. */
export async function openChat(deps: ExtensionDeps, query: string): Promise<void> {
  try {
    await vscode.commands.executeCommand('workbench.action.chat.open', { query, mode: 'agent' });
    return;
  } catch (e) { deps.log.debug(`chat.open with options failed: ${String(e)}`); }
  try {
    await vscode.commands.executeCommand('workbench.action.chat.open', query);
    return;
  } catch (e) { deps.log.debug(`chat.open with string failed: ${String(e)}`); }
  await vscode.env.clipboard.writeText(query);
  void vscode.window.showInformationMessage('ScriptedReview: could not open Copilot Chat. The prompt was copied to the clipboard; paste it into agent mode.');
}

/** DD-29: asking is the only thing that calls Copilot. With no agent waiting, the chat opens with the continue prompt. */
export function callCopilot(deps: ExtensionDeps): void {
  vscode.window.setStatusBarMessage('$(comment-discussion) Sent to Copilot', 3000);
  if (!deps.session.agentWaiting) void openChat(deps, continuePrompt());
}
