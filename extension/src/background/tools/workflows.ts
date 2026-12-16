import { callFrame } from '../page';
import { text, ToolError } from '../util';
import { describeStep, describeWorkflow, findWorkflow, listWorkflows } from '../workflows';
import { useTab, type Ctx, type ToolFn } from './common';

export const workflowsList: ToolFn = async () => {
  const all = await listWorkflows();
  if (!all.length)
    return text('No workflows saved yet. The user can record one from the Agent in Chrome toolbar button (Record a workflow) or with Alt+Shift+R.', { workflows: [] });
  const lines = all.map(w => `- ${w.id}: "${w.name}"${w.steps.length ? `, ${w.steps.length} steps` : ', saved prompt'}${w.startUrl ? `, starts on ${w.startUrl}` : ''}${w.description ? ` — ${w.description}` : ''}`);
  return text(`${all.length} workflow(s):\n${lines.join('\n')}`, { workflows: all.map(w => ({ id: w.id, name: w.name, steps: w.steps.length, description: w.description })) });
};

export const workflowGet: ToolFn = async (_ctx, args) => {
  const w = await findWorkflow(String(args.id ?? ''));
  return text(describeWorkflow(w), w);
};

type Runner = (ctx: Ctx, name: string, args: Record<string, any>) => Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>;

export function makeWorkflowRun(run: Runner): ToolFn {
  return async (ctx, args) => {
    const w = await findWorkflow(String(args.id ?? ''));
    if (!w.steps.length)
      return text(`"${w.name}" is a saved prompt with no recorded steps. Follow it yourself:\n\n${describeWorkflow(w)}`);
    const params: Record<string, string> = args.params && typeof args.params === 'object' ? args.params : {};
    const tabId = await useTab(ctx, args, { allowRestricted: true });
    const log: string[] = [];
    // Start where the recording started, unless the first step navigates anyway.
    const current = (await chrome.tabs.get(tabId)).url;
    if (w.startUrl && /^https?:/.test(w.startUrl) && w.steps[0]?.kind !== 'navigate' && current !== w.startUrl && args.fromStart !== false) {
      const r = await run(ctx, 'navigate', { url: w.startUrl, tabId });
      if (r.isError)
        return { content: [{ type: 'text', text: `Could not open the workflow's start page ${w.startUrl}:` }, ...r.content.map(c => ({ type: 'text' as const, text: c.text ?? '' }))], isError: true };
      log.push(`0. Opened the start page ${w.startUrl}`);
    }
    for (let i = 0; i < w.steps.length; i++) {
      const step = w.steps[i];
      const label = `${i + 1}/${w.steps.length} ${describeStep(step)}`;
      let call: [string, Record<string, any>];
      try {
        if (step.kind === 'navigate') {
          call = ['navigate', { url: step.url, tabId }];
        } else {
          const ref = step.target ? await locateWithRetry(tabId, { ...step.target }) : undefined;
          const value = step.field && params[step.field] !== undefined ? params[step.field] : step.value;
          if (step.kind === 'click')
            call = ['computer', { action: 'left_click', ref, tabId, action_summary: describeStep(step) }];
          else if (step.kind === 'key')
            call = ['computer', { action: 'key', text: step.key, tabId }];
          else
            call = ['form_input', { ref, value, tabId }];
        }
      } catch (error: any) {
        log.push(`${label}: FAILED — ${error.message}`);
        return { content: [{ type: 'text', text: `Workflow "${w.name}" stopped at step ${i + 1}.\n${log.join('\n')}` }], isError: true };
      }
      const r = await run(ctx, call[0], call[1]);
      const message = r.content.filter(c => c.type === 'text').map(c => c.text).join(' ');
      if (r.isError) {
        log.push(`${label}: FAILED — ${message}`);
        return { content: [{ type: 'text', text: `Workflow "${w.name}" stopped at step ${i + 1}.\n${log.join('\n')}` }], isError: true };
      }
      log.push(`${label}: ok`);
    }
    return text(`Workflow "${w.name}" finished (${w.steps.length} steps).\n${log.join('\n')}`);
  };
}

async function locateWithRetry(tabId: number, target: Record<string, unknown>): Promise<string> {
  let lastError: unknown;
  for (let i = 0; i < 6; i++) {
    try {
      return await callFrame<string>(tabId, 0, 'locate', target);
    } catch (error) {
      lastError = error;
      await new Promise(r => setTimeout(r, 500));
    }
  }
  throw lastError instanceof Error ? lastError : new ToolError(String(lastError));
}
