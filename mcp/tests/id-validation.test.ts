import { describe, expect, it } from 'vitest';
import {
  sendTask,
  getTask,
  listTasks,
  cancelTask,
  pauseTask,
  resumeTask,
  retryTask,
  connectTask,
  downloadArtifact,
  getAgentCard,
  type ToolDeps,
  type ToolResult,
} from '../src/tools.js';
import { makeFakeClient, makeFakeDeps, makeFakeSession } from './helpers.js';

type Call = (id: string, deps: ToolDeps) => Promise<ToolResult>;

const TASK_ID_TOOLS: Array<[string, Call]> = [
  ['get_task', (taskId, deps) => getTask({ taskId }, deps)],
  ['cancel_task', (taskId, deps) => cancelTask({ taskId }, deps)],
  ['pause_task', (taskId, deps) => pauseTask({ taskId }, deps)],
  ['resume_task', (taskId, deps) => resumeTask({ taskId }, deps)],
  ['retry_task', (taskId, deps) => retryTask({ taskId }, deps)],
  ['connect_task', (taskId, deps) => connectTask({ taskId }, deps)],
  ['download_artifact', (taskId, deps) => downloadArtifact({ taskId, fileName: 'out.txt' }, deps)],
];

const BAD_IDS = ['../x', 'a/b', ''];
const NON_BLANK_BAD_IDS = BAD_IDS.filter((id) => id !== '');

const AGENT_NAME_TOOLS: Array<[string, Call, string[]]> = [
  ['send_task', (agentName, deps) => sendTask({ agentName, message: 'hi' }, deps), BAD_IDS],
  ['get_agent_card', (agentName, deps) => getAgentCard({ agentName }, deps), BAD_IDS],
  ['list_tasks', (agentName, deps) => listTasks({ agentName }, deps), NON_BLANK_BAD_IDS],
];

function expectRefusedBeforeAnyCall(result: ToolResult, mocks: ReturnType<typeof makeFakeDeps>['mocks'], text: string) {
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain(text);
  expect(mocks.getTaskClient).not.toHaveBeenCalled();
  expect(mocks.getAgentByName).not.toHaveBeenCalled();
  expect(mocks.getBaseUrl).not.toHaveBeenCalled();
}

describe('ids are shape-checked before they reach the backend', () => {
  describe.each(TASK_ID_TOOLS)('%s taskId', (_tool, call) => {
    it.each([...BAD_IDS, 'x'.repeat(129)])('refuses %j', async (taskId) => {
      const { deps, mocks } = makeFakeDeps();
      expectRefusedBeforeAnyCall(await call(taskId, deps), mocks, 'Invalid taskId');
    });
  });

  describe.each(AGENT_NAME_TOOLS)('%s agentName', (_tool, call, bad) => {
    it.each([...bad, 'has-dash'])('refuses %j', async (agentName) => {
      const { deps, mocks } = makeFakeDeps();
      expectRefusedBeforeAnyCall(await call(agentName, deps), mocks, 'Invalid agentName');
    });
  });

  it.each(['', '  '])('list_tasks passes the blank agentName %j through unchecked', async (agentName) => {
    const client = makeFakeClient();
    const { deps } = makeFakeDeps({ client });

    const result = await listTasks({ agentName }, deps);

    expect(result.isError).toBeFalsy();
    expect(client.listTasksMock).toHaveBeenCalledWith(expect.objectContaining({ agentName }));
  });

  it.each(['', 'x'.repeat(513)])('download_artifact refuses the fileName %j', async (fileName) => {
    const { deps, mocks } = makeFakeDeps();
    const result = await downloadArtifact({ taskId: 't1', fileName }, deps);
    expectRefusedBeforeAnyCall(result, mocks, 'Invalid fileName');
  });

  it.each(['out/report.csv', 'x'.repeat(512)])(
    'download_artifact serves a listed artifact named %j, as the backend allows',
    async (fileName) => {
      const session = makeFakeSession({
        artifacts: [{ fileName, mimeType: 'text/plain', data: new TextEncoder().encode('hello') }],
      });
      const { deps } = makeFakeDeps({ client: makeFakeClient({ session }) });

      const result = await downloadArtifact({ taskId: 't1', fileName }, deps);

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('hello');
    },
  );

  it('passes a real task id through unchanged', async () => {
    const client = makeFakeClient();
    const { deps } = makeFakeDeps({ client });
    const taskId = '0190a000-0000-7000-8000-000000000123';

    const result = await cancelTask({ taskId }, deps);

    expect(result.isError).toBeFalsy();
    expect(client.cancelTaskMock).toHaveBeenCalledWith(taskId);
  });
});
