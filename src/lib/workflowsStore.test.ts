import { describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { getSnapshot, refresh } from './workflowsStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));

describe('workflowsStore refresh', () => {
  it('loads workflows and inbox with one snapshot request', async () => {
    vi.mocked(invoke).mockResolvedValue({ workflows: [], inbox: [] });

    await refresh();

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('list_workflows_snapshot');
    expect(getSnapshot()).toMatchObject({ workflows: [], inbox: [], loaded: true, error: null });
  });
});
