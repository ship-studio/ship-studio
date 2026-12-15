import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getSnapshot } from '../../commands/registry';
import { matchesContext } from '../../commands/types';
import type { PomodoroState } from '../../hooks/usePomodoroTimer';
import { PomodoroTimer } from './PomodoroTimer';

const actions = {
  start: vi.fn(),
  pause: vi.fn(),
  reset: vi.fn(),
  startNext: vi.fn(),
  updateSettings: vi.fn(),
  acknowledgeAttention: vi.fn(),
};
const initial: PomodoroState = {
  phase: 'focus',
  status: 'idle',
  remainingSeconds: 1500,
  targetTimestamp: null,
  completedFocusCount: 0,
  settings: {
    focusMinutes: 25,
    shortBreakMinutes: 5,
    longBreakMinutes: 15,
    sessionsBeforeLongBreak: 4,
  },
  needsAttention: false,
};
let timer = { state: initial, remainingSeconds: 1500, ...actions };

vi.mock('../../hooks/usePomodoroTimer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/usePomodoroTimer')>();
  return { ...actual, usePomodoroTimer: () => timer };
});
describe('PomodoroTimer', () => {
  beforeEach(() => {
    timer = { state: initial, remainingSeconds: 1500, ...actions };
  });

  it('opens an accessible timer popover and starts focus', async () => {
    const user = userEvent.setup();
    render(<PomodoroTimer />);
    const trigger = screen.getByRole('button', { name: 'Open Pomodoro timer' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await user.click(trigger);
    expect(screen.getByRole('dialog', { name: 'Pomodoro timer' })).toBeVisible();
    expect(screen.getByText('25:00')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Start focus' }));
    expect(actions.start).toHaveBeenCalledOnce();
    expect(actions.acknowledgeAttention).toHaveBeenCalledOnce();
  });

  it('offers pause and reset while running', async () => {
    timer = { ...timer, state: { ...initial, status: 'running' }, remainingSeconds: 1219 };
    const user = userEvent.setup();
    render(<PomodoroTimer />);
    expect(screen.getByText('20:19')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Open Pomodoro timer' }));
    await user.click(screen.getByRole('button', { name: 'Pause' }));
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    expect(actions.pause).toHaveBeenCalledOnce();
    expect(actions.reset).toHaveBeenCalledOnce();
  });

  it.each([
    ['focus', 'Focus complete', 'Start break'],
    ['shortBreak', 'Break complete', 'Start next session'],
  ] as const)('renders completion action for %s', async (phase, copy, action) => {
    timer = {
      ...timer,
      state: { ...initial, phase, status: 'complete', needsAttention: true },
      remainingSeconds: 0,
    };
    const user = userEvent.setup();
    render(<PomodoroTimer />);
    expect(screen.getByRole('button', { name: 'Open Pomodoro timer' })).toHaveClass(
      'needs-attention'
    );
    await user.click(screen.getByRole('button', { name: 'Open Pomodoro timer' }));
    expect(screen.getByText(copy)).toBeVisible();
    await user.click(screen.getByRole('button', { name: action }));
    expect(actions.startNext).toHaveBeenCalled();
  });

  it.each([
    ['100', '10'],
    ['1e2', '1e1'],
  ])('saves duration %s and cycle length %s', async (duration, cycleLength) => {
    const user = userEvent.setup();
    render(<PomodoroTimer />);
    await user.click(screen.getByRole('button', { name: 'Open Pomodoro timer' }));
    await user.click(screen.getByRole('button', { name: 'Timer settings' }));
    for (const label of ['Focus minutes', 'Short break minutes', 'Long break minutes']) {
      fireEvent.change(screen.getByLabelText(label), { target: { value: duration } });
    }
    fireEvent.change(screen.getByLabelText('Sessions before long break'), {
      target: { value: cycleLength },
    });
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(actions.updateSettings).toHaveBeenCalledWith({
      focusMinutes: 100,
      shortBreakMinutes: 100,
      longBreakMinutes: 100,
      sessionsBeforeLongBreak: 10,
    });
  });

  it('updates the project palette as the timer state changes', async () => {
    const { rerender } = render(<PomodoroTimer />);
    const project = { kind: 'project', currentProjectName: 'Example' } as const;
    const home = { kind: 'home', currentProjectName: null } as const;

    for (const [status, action, handler, canReset] of [
      ['idle', 'start', actions.start, false],
      ['running', 'pause', actions.pause, true],
      ['paused', 'resume', actions.start, true],
      ['complete', 'startNext', actions.startNext, false],
    ] as const) {
      timer = { ...timer, state: { ...initial, status } };
      rerender(<PomodoroTimer />);

      const commands = getSnapshot().filter(({ id }) => id.startsWith('pomodoro.'));
      expect(commands.some(({ when }) => matchesContext(when, home))).toBe(false);
      const available = commands.filter(({ when }) => matchesContext(when, project));
      expect(available.map(({ id }) => id)).toEqual([
        'pomodoro.open',
        `pomodoro.${action}`,
        ...(canReset ? ['pomodoro.reset'] : []),
      ]);
      await available.find(({ id }) => id === `pomodoro.${action}`)?.run();
      expect(handler).toHaveBeenCalledOnce();
      handler.mockClear();
    }
  });

  it('closes on Escape and restores focus', async () => {
    const user = userEvent.setup();
    render(<PomodoroTimer />);
    const trigger = screen.getByRole('button', { name: 'Open Pomodoro timer' });
    await user.click(trigger);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('closes on an outside click', async () => {
    const user = userEvent.setup();
    render(
      <>
        <PomodoroTimer />
        <button>Outside</button>
      </>
    );
    await user.click(screen.getByRole('button', { name: 'Open Pomodoro timer' }));
    await user.click(screen.getByRole('button', { name: 'Outside' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('closes when focus moves into the preview iframe, including after reopening', async () => {
    const user = userEvent.setup();
    render(
      <>
        <PomodoroTimer />
        <iframe title="Project preview" />
      </>
    );
    const preview = screen.getByTitle('Project preview');
    for (let attempt = 0; attempt < 2; attempt++) {
      await user.click(screen.getByRole('button', { name: 'Open Pomodoro timer' }));
      preview.focus();
      fireEvent(window, new Event('blur'));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(preview).toHaveFocus();
    }
  });
});
