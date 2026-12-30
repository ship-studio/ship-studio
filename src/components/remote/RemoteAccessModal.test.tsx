import { describe, expect, it } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { mockIPC } from '@tauri-apps/api/mocks';
import { RemoteAccessModal } from './RemoteAccessModal';

describe('RemoteAccessModal initial reads', () => {
  it('loads status and audit once per open through usePolling', async () => {
    const calls: string[] = [];
    mockIPC((command) => {
      calls.push(command);
      if (command === 'get_remote_access_status') {
        return {
          supported: false,
          enabled: false,
          serverRunning: false,
          tailscale: { state: 'notInstalled' },
          funnelOn: false,
          funnelApprovalUrl: null,
          funnelError: null,
          linkMasked: null,
          reachability: null,
          publish: { sinceMs: null, autoRetried: false, gaveUp: false },
          power: { hasBattery: false, onAc: null, batteryPercent: null, charging: null },
          keepAwake: false,
          lidClosedMode: null,
          openAtLogin: false,
          openAtLoginAvailable: false,
          pushPin: 'notSet',
          projects: [],
          everConnected: false,
          activity: { lastRequestMs: null, lastClient: null, rejectedRequests: 0 },
        };
      }
      if (command === 'get_dashboard_projects' || command === 'get_remote_audit') return [];
      throw new Error(`unexpected command: ${command}`);
    });

    const modal = render(<RemoteAccessModal isOpen onClose={() => undefined} />);

    await waitFor(() => {
      expect(calls).toHaveLength(3);
    });
    expect(calls.sort()).toEqual([
      'get_dashboard_projects',
      'get_remote_access_status',
      'get_remote_audit',
    ]);

    modal.rerender(<RemoteAccessModal isOpen={false} onClose={() => undefined} />);
    modal.rerender(<RemoteAccessModal isOpen onClose={() => undefined} />);

    await waitFor(() => {
      expect(calls).toHaveLength(6);
    });
    expect(calls.filter((command) => command === 'get_remote_access_status')).toHaveLength(2);
    expect(calls.filter((command) => command === 'get_remote_audit')).toHaveLength(2);
    expect(calls.filter((command) => command === 'get_dashboard_projects')).toHaveLength(2);
  });
});
