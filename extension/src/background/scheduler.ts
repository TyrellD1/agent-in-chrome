// Scheduled tasks: at a set time, the native host starts an agent (from the user's agents.json)
// with a prompt. The agent then drives the browser through the normal tools, in its own session.

import { bridge } from './bridge';
import { sessions } from './sessions';
import { newId } from './util';

export type Schedule =
  | { type: 'once'; at: string }
  | { type: 'daily'; time: string }
  | { type: 'weekly'; day: number; time: string }
  | { type: 'interval'; minutes: number }
  /** A shortcut: runs only when the user starts it from the toolbar popup or settings. */
  | { type: 'manual' };

export interface Task {
  id: string;
  name: string;
  agent: string;
  prompt: string;
  schedule: Schedule;
  enabled: boolean;
  lastRun?: number;
  lastResult?: string;
  nextRun?: number;
}

const PREFIX = 'task:';

export async function listTasks(): Promise<Task[]> {
  const { tasks } = await chrome.storage.local.get('tasks');
  return Array.isArray(tasks) ? tasks : [];
}

async function saveTasks(tasks: Task[]): Promise<void> {
  await chrome.storage.local.set({ tasks });
}

export function nextRun(schedule: Schedule, from = Date.now()): number | undefined {
  const now = new Date(from);
  const at = (time: string, base: Date) => {
    const [h, m] = time.split(':').map(Number);
    const d = new Date(base);
    d.setHours(h || 0, m || 0, 0, 0);
    return d;
  };
  switch (schedule.type) {
    case 'once': {
      const t = Date.parse(schedule.at);
      return Number.isFinite(t) && t > from ? t : undefined;
    }
    case 'daily': {
      const d = at(schedule.time, now);
      if (d.getTime() <= from)
        d.setDate(d.getDate() + 1);
      return d.getTime();
    }
    case 'weekly': {
      const d = at(schedule.time, now);
      const diff = (schedule.day - d.getDay() + 7) % 7;
      d.setDate(d.getDate() + diff);
      if (d.getTime() <= from)
        d.setDate(d.getDate() + 7);
      return d.getTime();
    }
    case 'interval':
      return from + Math.max(1, schedule.minutes) * 60_000;
    case 'manual':
      return undefined;
  }
}

const CATCH_UP_MS = 24 * 60 * 60 * 1000;

/**
 * Recreates the alarms from the stored tasks. Chromium may drop alarms when it restarts, so a
 * run missed while the browser was closed (within the last 24 hours) runs once now.
 */
export async function syncAlarms(options: { catchUp?: boolean } = {}): Promise<void> {
  const tasks = await listTasks();
  const alarms = await chrome.alarms.getAll();
  if (options.catchUp) {
    const now = Date.now();
    for (const task of tasks) {
      const missed = task.enabled && task.schedule.type !== 'manual' && task.nextRun && task.nextRun < now - 60_000 && task.nextRun > now - CATCH_UP_MS
        && !alarms.some(a => a.name === PREFIX + task.id);
      if (missed) {
        await runTask(task.id);
        Object.assign(task, (await listTasks()).find(t => t.id === task.id));
        task.nextRun = undefined;
        if (task.schedule.type === 'once')
          task.enabled = false;
      }
    }
    await saveTasks(tasks);
  }
  for (const alarm of alarms) {
    if (alarm.name.startsWith(PREFIX) && !tasks.some(t => t.enabled && t.schedule.type !== 'manual' && PREFIX + t.id === alarm.name))
      await chrome.alarms.clear(alarm.name);
  }
  let changed = false;
  for (const task of tasks) {
    if (!task.enabled || task.schedule.type === 'manual')
      continue;
    const existing = alarms.find(a => a.name === PREFIX + task.id);
    const when = existing?.scheduledTime ?? nextRun(task.schedule);
    if (when === undefined) {
      task.enabled = false;
      changed = true;
      continue;
    }
    if (!existing)
      await chrome.alarms.create(PREFIX + task.id, { when });
    if (task.nextRun !== when) {
      task.nextRun = when;
      changed = true;
    }
  }
  if (changed)
    await saveTasks(tasks);
}

export async function upsertTask(task: Partial<Task> & Pick<Task, 'name' | 'agent' | 'prompt' | 'schedule'>): Promise<Task> {
  const tasks = await listTasks();
  const full: Task = { enabled: true, ...task, id: task.id ?? newId('task_') } as Task;
  const index = tasks.findIndex(t => t.id === full.id);
  if (index >= 0)
    tasks[index] = { ...tasks[index], ...full };
  else
    tasks.push(full);
  await chrome.alarms.clear(PREFIX + full.id);
  await saveTasks(tasks);
  await syncAlarms();
  return full;
}

export async function deleteTask(id: string): Promise<void> {
  await chrome.alarms.clear(PREFIX + id);
  await saveTasks((await listTasks()).filter(t => t.id !== id));
}

export async function runTask(id: string): Promise<void> {
  const tasks = await listTasks();
  const task = tasks.find(t => t.id === id);
  if (!task)
    return;
  task.lastRun = Date.now();
  if (sessions.globalStop) {
    task.lastResult = `Not run: agents are stopped (${sessions.globalStop}). Resume them from the toolbar button.`;
  } else if (!bridge.connected) {
    task.lastResult = 'Not run: the native host is not connected.';
  } else {
    task.lastResult = 'Starting…';
    bridge.send({ t: 'spawn', taskId: task.id, agent: task.agent, prompt: task.prompt, session: `task ${task.name}`.slice(0, 30) });
  }
  await saveTasks(tasks);
}

export async function onAlarm(name: string): Promise<boolean> {
  if (!name.startsWith(PREFIX))
    return false;
  const id = name.slice(PREFIX.length);
  await runTask(id);
  const tasks = await listTasks();
  const task = tasks.find(t => t.id === id);
  if (task) {
    const when = nextRun(task.schedule);
    if (when === undefined || task.schedule.type === 'once') {
      task.enabled = false;
      task.nextRun = undefined;
    } else {
      task.nextRun = when;
      await chrome.alarms.create(name, { when });
    }
    await saveTasks(tasks);
  }
  return true;
}

export async function onSpawned(taskId: string, ok: boolean, detail: string): Promise<void> {
  const tasks = await listTasks();
  const task = tasks.find(t => t.id === taskId);
  if (!task)
    return;
  task.lastResult = ok ? detail : `Failed: ${detail}`;
  await saveTasks(tasks);
}
