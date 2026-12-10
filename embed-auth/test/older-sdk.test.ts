/**
 * The peer range is `*`, so a page may pair this widget with an SDK released before the sessions
 * preview, which exports `TaskClient` but no `BlocksClient`.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@blocks-network/sdk', () => ({
  TaskClient: { create: vi.fn(async () => ({ task: true })) },
}));

describe('with an SDK that has no BlocksClient', () => {
  it('still loads, and the session sign-in says what it needs', async () => {
    const { signInAndGetSessionClient, signInAndGetClient } = await import('../src/api.js');
    expect(typeof signInAndGetClient).toBe('function');
    await expect(
      signInAndGetSessionClient({ agent: 'translator', backendBaseUrl: 'https://blocks.example.test' }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('exports BlocksClient'),
    });
  });
});
