import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useCommands } from '../../commands/useCommands';
import { useClickOutside } from '../../hooks/useClickOutside';
import {
  formatPomodoroTime,
  getPomodoroCompletionMessage,
  type PomodoroPhase,
  type PomodoroSettings,
  usePomodoroTimer,
} from '../../hooks/usePomodoroTimer';
import { TimerIcon } from '@/components/icons';
import { Button } from '../primitives/Button';

const PHASE_NAMES: Record<PomodoroPhase, string> = {
  focus: 'Focus',
  shortBreak: 'Short break',
  longBreak: 'Long break',
};

type SettingsDraft = Record<keyof PomodoroSettings, string>;

function makeDraft(settings: PomodoroSettings): SettingsDraft {
  return {
    focusMinutes: String(settings.focusMinutes),
    shortBreakMinutes: String(settings.shortBreakMinutes),
    longBreakMinutes: String(settings.longBreakMinutes),
    sessionsBeforeLongBreak: String(settings.sessionsBeforeLongBreak),
  };
}

function clampDraft(value: string, maximum: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.min(maximum, Math.max(1, parsed)) : 1;
}

export function PomodoroTimer() {
  const {
    state,
    remainingSeconds,
    start,
    pause,
    reset,
    startNext,
    updateSettings,
    acknowledgeAttention,
  } = usePomodoroTimer();
  const [isOpen, setIsOpen] = useState(false);
  const [isEditingSettings, setIsEditingSettings] = useState(false);
  const [draft, setDraft] = useState(() => makeDraft(state.settings));
  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const close = useCallback(() => {
    setIsOpen(false);
    setIsEditingSettings(false);
  }, []);
  useClickOutside(wrapperRef, close, isOpen);

  useEffect(() => {
    if (!isOpen) return;
    headingRef.current?.focus();
  }, [isOpen, isEditingSettings]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      close();
      triggerRef.current?.focus();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [close, isOpen]);

  const openTimer = useCallback(() => {
    setDraft(makeDraft(state.settings));
    setIsEditingSettings(false);
    setIsOpen(true);
    acknowledgeAttention();
  }, [state.settings, acknowledgeAttention]);

  const openSettings = () => {
    setDraft(makeDraft(state.settings));
    setIsEditingSettings(true);
  };

  const saveSettings = (event: FormEvent) => {
    event.preventDefault();
    updateSettings({
      focusMinutes: clampDraft(draft.focusMinutes, 180),
      shortBreakMinutes: clampDraft(draft.shortBreakMinutes, 180),
      longBreakMinutes: clampDraft(draft.longBreakMinutes, 180),
      sessionsBeforeLongBreak: clampDraft(draft.sessionsBeforeLongBreak, 12),
    });
    setIsEditingSettings(false);
  };

  const sessionNumber = Math.min(
    state.settings.sessionsBeforeLongBreak,
    state.completedFocusCount + (state.phase === 'focus' && state.status !== 'complete' ? 1 : 0)
  );
  const completeTitle = state.phase === 'focus' ? 'Focus complete' : 'Break complete';
  const completeAction = state.phase === 'focus' ? 'Start break' : 'Start next session';
  const idleAction = state.phase === 'focus' ? 'Start focus' : 'Start break';
  const triggerClassName = state.needsAttention
    ? 'pomodoro-trigger needs-attention'
    : 'pomodoro-trigger';

  useCommands(
    () => [
      {
        id: 'pomodoro.open',
        title: 'Open Pomodoro timer',
        icon: <TimerIcon />,
        category: 'action',
        when: 'project',
        run: openTimer,
      },
      {
        id: 'pomodoro.start',
        title: `${idleAction} (Pomodoro)`,
        category: 'action',
        when: ({ kind }) => kind === 'project' && state.status === 'idle',
        run: start,
      },
      {
        id: 'pomodoro.pause',
        title: 'Pause Pomodoro timer',
        category: 'action',
        when: ({ kind }) => kind === 'project' && state.status === 'running',
        run: pause,
      },
      {
        id: 'pomodoro.resume',
        title: 'Resume Pomodoro timer',
        category: 'action',
        when: ({ kind }) => kind === 'project' && state.status === 'paused',
        run: start,
      },
      {
        id: 'pomodoro.startNext',
        title: `${completeAction} (Pomodoro)`,
        category: 'action',
        when: ({ kind }) => kind === 'project' && state.status === 'complete',
        run: startNext,
      },
      {
        id: 'pomodoro.reset',
        title: 'Reset Pomodoro timer',
        category: 'action',
        when: ({ kind }) =>
          kind === 'project' && (state.status === 'running' || state.status === 'paused'),
        run: reset,
      },
    ],
    [state.status, idleAction, completeAction, openTimer, start, pause, startNext, reset]
  );

  return (
    <div className="pomodoro" ref={wrapperRef}>
      <Button
        ref={triggerRef}
        className={triggerClassName}
        aria-label="Open Pomodoro timer"
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        title="Pomodoro timer"
        leftIcon={<TimerIcon />}
        onClick={isOpen ? close : openTimer}
      >
        {state.status === 'running' && (
          <span className="pomodoro-trigger-time">{formatPomodoroTime(remainingSeconds)}</span>
        )}
      </Button>

      {isOpen && (
        <section className="pomodoro-popover" role="dialog" aria-label="Pomodoro timer">
          {isEditingSettings ? (
            <form className="pomodoro-settings" onSubmit={saveSettings}>
              <h2 ref={headingRef} tabIndex={-1} className="pomodoro-heading">
                Timer settings
              </h2>
              {(
                [
                  ['focusMinutes', 'Focus minutes', 180],
                  ['shortBreakMinutes', 'Short break minutes', 180],
                  ['longBreakMinutes', 'Long break minutes', 180],
                  ['sessionsBeforeLongBreak', 'Sessions before long break', 12],
                ] as const
              ).map(([name, label, max]) => (
                <label className="pomodoro-field" key={name}>
                  <span>{label}</span>
                  <input
                    type="number"
                    min="1"
                    max={max}
                    step="1"
                    required
                    value={draft[name]}
                    onChange={(event) => setDraft({ ...draft, [name]: event.target.value })}
                  />
                </label>
              ))}
              <div className="pomodoro-actions">
                <Button type="submit" variant="primary" size="medium" aria-label="Save settings">
                  Save settings
                </Button>
                <Button
                  variant="ghost"
                  size="medium"
                  onClick={() => {
                    setDraft(makeDraft(state.settings));
                    setIsEditingSettings(false);
                  }}
                >
                  Cancel
                </Button>
              </div>
            </form>
          ) : (
            <div className="pomodoro-timer-view">
              <div className="pomodoro-heading-row">
                <h2 ref={headingRef} tabIndex={-1} className="pomodoro-heading" aria-live="polite">
                  {state.status === 'complete' ? completeTitle : PHASE_NAMES[state.phase]}
                </h2>
                <Button
                  variant="ghost"
                  size="medium"
                  aria-label="Timer settings"
                  onClick={openSettings}
                >
                  Settings
                </Button>
              </div>
              <div className="pomodoro-time">{formatPomodoroTime(remainingSeconds)}</div>
              <p className="pomodoro-session">
                Session {Math.max(1, sessionNumber)} of {state.settings.sessionsBeforeLongBreak}
              </p>
              {state.status === 'complete' && (
                <p className="pomodoro-completion-copy">{getPomodoroCompletionMessage(state)}</p>
              )}
              <div className="pomodoro-actions">
                {state.status === 'idle' && (
                  <Button variant="primary" size="medium" onClick={start} aria-label={idleAction}>
                    {idleAction}
                  </Button>
                )}
                {state.status === 'paused' && (
                  <Button variant="primary" size="medium" onClick={start} aria-label="Resume">
                    Resume
                  </Button>
                )}
                {state.status === 'running' && (
                  <Button variant="primary" size="medium" onClick={pause} aria-label="Pause">
                    Pause
                  </Button>
                )}
                {state.status === 'complete' && (
                  <Button
                    variant="primary"
                    size="medium"
                    onClick={startNext}
                    aria-label={completeAction}
                  >
                    {completeAction}
                  </Button>
                )}
                {(state.status === 'running' || state.status === 'paused') && (
                  <Button variant="ghost" size="medium" onClick={reset} aria-label="Reset">
                    Reset
                  </Button>
                )}
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
