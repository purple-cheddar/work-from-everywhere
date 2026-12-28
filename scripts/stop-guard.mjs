#!/usr/bin/env node
// Stop hook for the /work-from-everywhere workflow.
//
// If a task this session started is still In Progress, or queued as To Do, when Claude is about
// to stop, block the stop once (exit code 2) and tell Claude to update it, so the Ai Tasks sheet
// never shows stale work. The task list is the session files tracker.mjs keeps in the plugin's data
// folder. A task that another session has finished or taken over since isn't this session's to update.

import path from 'node:path';
import { alive, readJson } from './lib/files.mjs';
import { currentTasks } from './lib/tasks.mjs';

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
  let event;
  try {
    event = JSON.parse(input);
  } catch {
    process.exit(0); // unreadable input: never block
  }
  // stop_hook_active means this stop was already blocked once: let Claude stop instead of looping.
  const data = process.env.CLAUDE_PLUGIN_DATA;
  if (event.stop_hook_active || !event.session_id || !data) process.exit(0);

  // Waiting for the user to approve a Google sign-in: the sheet can't be updated until they do.
  // After an hour the link is forgotten, and its process ID may belong to another program.
  const login = readJson(path.join(data, 'signin', 'login.json'));
  if (alive(login?.pid) && Date.now() - Date.parse(login.startedAt) < 3600000) process.exit(0);

  let tasks;
  try {
    tasks = currentTasks(data, event.session_id).filter((t) => t.mine);
  } catch {
    process.exit(0); // unreadable task list: never block
  }

  const active = tasks.filter((t) => t.status === 'In Progress');
  const queued = tasks.filter((t) => t.status === 'To Do');
  if (!active.length && !queued.length) process.exit(0);

  const name = (t) => `#${t.taskNo}${t.title ? ` "${t.title}"` : ''} (${t.module})`;
  const lines = [];
  if (active.length) {
    lines.push(
      `${active.map(name).join(', ')} is still In Progress in the Ai Tasks sheet. Before you stop, update it:`,
      '- Finished: run the task-proof skill, then the task-done skill.',
      '- Waiting on the user: run the task-status skill with Pending, and put what you need in the remark.',
      "- Can't continue: run the task-status skill with Blocked, and put what happened in the remark.",
    );
  }
  if (queued.length) {
    lines.push(`Queued as To Do: ${queued.map(name).join(', ')}. Set the next one to In Progress with the task-status skill, give it its branch and work on it, unless the user asked to leave it for later.`);
  }
  process.stderr.write(lines.join('\n'));
  process.exit(2);
});
