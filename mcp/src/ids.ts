import { AGENT_NAME_PATTERN } from './agent-status.js';

/** Task ids are UUIDs; this wider rule still refuses every character that could change a URL path. */
const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_FILE_NAME_LENGTH = 512;

export interface ToolIds {
  taskId?: string;
  agentName?: string;
  fileName?: string;
}

/** Not in the zod schemas: a pattern there would change the stdio tools/list (tests/server-tools-list.test.ts). */
export function invalidIdMessage(ids: ToolIds): string | null {
  if (ids.taskId !== undefined && !TASK_ID_PATTERN.test(ids.taskId)) {
    return 'Invalid taskId: use 1-128 letters, digits, "_" or "-".';
  }
  if (ids.agentName !== undefined && !AGENT_NAME_PATTERN.test(ids.agentName)) {
    return 'Invalid agentName: use letters, digits and "_".';
  }
  // fileName reaches no URL: it only selects one of the task's listed artifacts, so the backend's own rule applies.
  const { fileName } = ids;
  if (fileName !== undefined && (fileName === '' || fileName.length > MAX_FILE_NAME_LENGTH)) {
    return `Invalid fileName: use the artifact's name as listed by get_task (at most ${MAX_FILE_NAME_LENGTH} characters).`;
  }
  return null;
}
