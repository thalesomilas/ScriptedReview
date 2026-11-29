import * as vscode from 'vscode';
import type { ExtensionDeps } from '../extension';
import * as awaitHuman from './awaitHuman';
import * as editTour from './editTour';
import * as getDiff from './getDiff';
import * as loadPR from './loadPR';
import * as reply from './reply';
import * as startTour from './startTour';
import { textResult, type Handler, type Prepare } from './common';

interface ToolModule { handler: Handler; prepareInvocation: Prepare }

const TOOLS: Record<string, ToolModule> = {
  scriptedreview_loadPR: loadPR,
  scriptedreview_getDiff: getDiff,
  scriptedreview_startTour: startTour,
  scriptedreview_editTour: editTour,
  scriptedreview_reply: reply,
  scriptedreview_awaitHuman: awaitHuman,
};

export function registerTools(deps: ExtensionDeps): void {
  for (const [name, mod] of Object.entries(TOOLS)) {
    const tool: vscode.LanguageModelTool<object> = {
      async invoke(options, token) {
        deps.log.debug(`tool ${name}`);
        return textResult(await mod.handler(deps, options.input, token));
      },
      prepareInvocation(options) {
        return mod.prepareInvocation(options.input);
      },
    };
    deps.context.subscriptions.push(vscode.lm.registerTool(name, tool));
  }
}
