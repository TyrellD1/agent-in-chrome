// Teach mode: the user records a workflow in a tab (clicks, typing, choices, page visits), and
// agents can read it (workflow_get), follow it, or replay it (workflow_run). Workflows can also be
// plain saved prompts ("shortcuts") with no steps.

import { newId, ToolError } from './util';

export interface Target { role: string; name: string; selector?: string; id?: string; testid?: string; fieldName?: string; tag?: string }
export interface Step { kind: 'navigate' | 'click' | 'fill' | 'select' | 'check' | 'key'; url?: string; target?: Target; value?: string | boolean; key?: string; field?: string; pageUrl?: string; time: number }
export interface Workflow { id: string; name: string; description: string; prompt?: string; startUrl?: string; steps: Step[]; createdAt: number; updatedAt: number }

interface Recording { tabId: number; workflow: Workflow }
let recording: Recording | undefined;

export async function listWorkflows(): Promise<Workflow[]> {
  const { workflows } = await chrome.storage.local.get('workflows');
  return Array.isArray(workflows) ? workflows : [];
}

export async function saveWorkflow(workflow: Workflow): Promise<void> {
  const all = await listWorkflows();
  const index = all.findIndex(w => w.id === workflow.id);
  workflow.updatedAt = Date.now();
  if (index >= 0)
    all[index] = workflow;
  else
    all.push(workflow);
  await chrome.storage.local.set({ workflows: all });
}

export async function deleteWorkflow(id: string): Promise<void> {
  await chrome.storage.local.set({ workflows: (await listWorkflows()).filter(w => w.id !== id) });
}

export async function findWorkflow(idOrName: string): Promise<Workflow> {
  const all = await listWorkflows();
  const key = idOrName.trim().toLowerCase();
  const match = all.find(w => w.id === idOrName) ?? all.find(w => w.name.toLowerCase() === key) ?? all.find(w => w.name.toLowerCase().includes(key));
  if (!match)
    throw new ToolError(`No workflow "${idOrName}". Call workflows_list to see the saved ones.`, 'not_found');
  return match;
}

export function recordingState(): { tabId: number; name: string; steps: number } | undefined {
  return recording ? { tabId: recording.tabId, name: recording.workflow.name, steps: recording.workflow.steps.length } : undefined;
}

export async function startRecording(tabId: number, name?: string): Promise<void> {
  if (recording)
    await stopRecording();
  const tab = await chrome.tabs.get(tabId);
  recording = {
    tabId,
    workflow: {
      id: newId('wf_'),
      name: name || `Workflow ${new Date().toLocaleString()}`,
      description: '',
      startUrl: tab.url,
      steps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  };
  await injectRecorder(tabId);
  void chrome.storage.session.set({ recording: recordingState() });
}

export async function stopRecording(): Promise<Workflow | undefined> {
  const r = recording;
  recording = undefined;
  void chrome.storage.session.remove('recording');
  if (!r)
    return undefined;
  chrome.tabs.sendMessage(r.tabId, { type: 'aic-recorder', op: 'stop' }).catch(() => {});
  if (r.workflow.steps.length)
    await saveWorkflow(r.workflow);
  return r.workflow;
}

async function injectRecorder(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['content/recorder.js'] }).catch(() => {});
  chrome.tabs.sendMessage(tabId, { type: 'aic-recorder', op: 'start', name: recording?.workflow.name, steps: recording?.workflow.steps.length ?? 0 }, { frameId: 0 }).catch(() => {});
}

export function addRecordedStep(tabId: number, step: Step): void {
  if (!recording || recording.tabId !== tabId)
    return;
  const steps = recording.workflow.steps;
  const last = steps[steps.length - 1];
  // Typing in the same field again replaces the earlier value.
  if (last && step.kind === 'fill' && last.kind === 'fill' && sameTarget(last.target, step.target)) {
    last.value = step.value;
    return;
  }
  steps.push(step);
  chrome.tabs.sendMessage(tabId, { type: 'aic-recorder', op: 'count', steps: steps.length }, { frameId: 0 }).catch(() => {});
}

function sameTarget(a?: Target, b?: Target): boolean {
  return !!a && !!b && a.role === b.role && a.name === b.name && a.selector === b.selector;
}

chrome.webNavigation.onCommitted.addListener(details => {
  if (!recording || details.tabId !== recording.tabId || details.frameId !== 0)
    return;
  const typed = ['typed', 'auto_bookmark', 'generated', 'keyword', 'start_page'].includes(details.transitionType) || details.transitionQualifiers.includes('from_address_bar');
  if (typed)
    recording.workflow.steps.push({ kind: 'navigate', url: details.url, time: Date.now() });
});

chrome.webNavigation.onCompleted.addListener(details => {
  if (recording && details.tabId === recording.tabId && details.frameId === 0)
    void injectRecorder(details.tabId);
});

chrome.tabs.onRemoved.addListener(tabId => {
  if (recording?.tabId === tabId)
    void stopRecording();
});

export function describeTarget(t?: Target): string {
  if (!t)
    return 'the page';
  return `${t.role || t.tag || 'element'}${t.name ? ` "${t.name}"` : ''}`;
}

export function describeWorkflow(w: Workflow): string {
  const lines = [`Workflow "${w.name}" (id ${w.id}), recorded ${new Date(w.createdAt).toISOString().slice(0, 10)}${w.startUrl ? `, started on ${w.startUrl}` : ''}.`];
  if (w.description)
    lines.push(w.description);
  if (w.prompt)
    lines.push(`Instructions from the user:\n${w.prompt}`);
  if (w.steps.length) {
    lines.push('Steps:');
    w.steps.forEach((s, i) => lines.push(`${i + 1}. ${describeStep(s)}`));
  }
  return lines.join('\n');
}

export function describeStep(s: Step): string {
  const field = s.field ? ` (field: ${s.field})` : '';
  switch (s.kind) {
    case 'navigate': return `Go to ${s.url}`;
    case 'click': return `Click ${describeTarget(s.target)}`;
    case 'fill': return `Type ${JSON.stringify(s.value)} into ${describeTarget(s.target)}${field}`;
    case 'select': return `Choose ${JSON.stringify(s.value)} in ${describeTarget(s.target)}${field}`;
    case 'check': return `${s.value ? 'Check' : 'Uncheck'} ${describeTarget(s.target)}`;
    case 'key': return `Press ${s.key}${s.target ? ` in ${describeTarget(s.target)}` : ''}`;
  }
}
