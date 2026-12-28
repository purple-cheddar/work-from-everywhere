// What each session knows about its tasks, kept in <data>/sessions/<session id>.json.
//
// A task can move between sessions: one queues it, another does it, a third opens its pull request.
// So a task is always looked up across every session's file, and the newest record wins.

import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './files.mjs';

const folder = (data) => path.join(data, 'sessions');
const fileName = (session) => `${String(session).replace(/[^\w-]/g, '') || 'no-session'}.json`;
const same = (a, b) => a.module === b.module && a.taskNo === b.taskNo;

export const sessionTasks = (data, session) => readJson(path.join(folder(data), fileName(session)))?.tasks || [];

// Every record of every task, oldest first, each with the name of the session file it came from.
function records(data) {
  let files = [];
  try {
    files = fs.readdirSync(folder(data)).filter((f) => f.endsWith('.json'));
  } catch {
    // no session has tracked a task yet
  }
  return files
    .flatMap((file) => (readJson(path.join(folder(data), file))?.tasks || []).map((t) => ({ ...t, sessionFile: file })))
    .sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
}

// One entry per task. Newer records win, and fill in from older ones what they lack, such as the
// title. `sessionFile` is the session that touched the task last.
export function allTasks(data) {
  const tasks = new Map();
  for (const record of records(data)) {
    const key = JSON.stringify([record.module, record.taskNo]);
    tasks.set(key, { ...tasks.get(key), ...record });
  }
  return [...tasks.values()];
}

export const findTask = (data, task) => allTasks(data).find((t) => same(t, task));

// This session's tasks with what other sessions did to them since. `mine` is false once another
// session has taken a task over.
export function currentTasks(data, session) {
  const own = sessionTasks(data, session);
  if (!own.length) return [];
  const all = allTasks(data);
  return own.map((t) => {
    const latest = all.find((x) => same(x, t)) || t;
    return { ...latest, mine: latest.sessionFile === fileName(session) };
  });
}

export function rememberTask(data, session, { sessionFile, mine, ...task }) {
  const tasks = sessionTasks(data, session);
  const i = tasks.findIndex((t) => same(t, task));
  const merged = { ...tasks[i], ...task, updatedAt: new Date().toISOString() };
  if (i >= 0) tasks[i] = merged;
  else tasks.push(merged);
  writeJson(path.join(folder(data), fileName(session)), { tasks });
}
