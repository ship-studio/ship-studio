/**
 * Tests for the logger service
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// We need to mock the Tauri invoke before importing the logger
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./errorReporting', () => ({
  reportError: vi.fn(),
}));

// Import after mocking
import { logger } from './logger';
import { invoke } from '@tauri-apps/api/core';
import { reportError } from './errorReporting';

describe('Logger', () => {
  const mockInvoke = vi.mocked(invoke);
  const mockReportError = vi.mocked(reportError);

  beforeEach(() => {
    vi.clearAllMocks();
    // Mock console methods
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'debug').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('logging methods', () => {
    it('should log info messages in development', () => {
      logger.info('Test info message');

      // In dev mode, should log to console
      // eslint-disable-next-line no-console
      expect(console.log).toHaveBeenCalledWith('[INFO]', 'Test info message');
    });

    it('should log warn messages', () => {
      logger.warn('Test warning');

      expect(console.warn).toHaveBeenCalledWith('[WARN]', 'Test warning');
    });

    it('should log error messages and send to backend', async () => {
      logger.error('Test error');

      expect(console.error).toHaveBeenCalledWith('[ERROR]', 'Test error');

      // Errors should be sent to backend immediately
      // Wait for async operations
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith('log_frontend_event', {
          level: 'error',
          message: 'Test error',
          context: null,
        });
      });
    });

    it('should log debug messages', () => {
      logger.debug('Debug message');

      // eslint-disable-next-line no-console
      expect(console.debug).toHaveBeenCalledWith('[DEBUG]', 'Debug message');
    });

    it('should include context in logs', () => {
      const context = { userId: '123', action: 'test' };
      logger.info('Message with context', context);

      // eslint-disable-next-line no-console
      expect(console.log).toHaveBeenCalledWith('[INFO]', 'Message with context', context);
    });
  });

  describe('logError', () => {
    it('should log Error objects with stack trace', () => {
      const error = new Error('Test error');
      error.stack = 'Error: Test error\n    at test.ts:1:1';

      logger.logError(error);

      expect(console.error).toHaveBeenCalledWith(
        '[ERROR]',
        'Test error',
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          stack: expect.stringContaining('Error: Test error'),
          name: 'Error',
        })
      );
    });

    it('should merge additional context with error info', () => {
      const error = new Error('Test error');
      const context = { component: 'TestComponent' };

      logger.logError(error, context);

      expect(console.error).toHaveBeenCalledWith(
        '[ERROR]',
        'Test error',
        expect.objectContaining({
          component: 'TestComponent',
          name: 'Error',
        })
      );
    });
  });

  describe('child logger', () => {
    it('should create a child logger with default context', () => {
      const childLogger = logger.child({ component: 'TestComponent' });

      childLogger.info('Child message');

      // eslint-disable-next-line no-console
      expect(console.log).toHaveBeenCalledWith(
        '[INFO]',
        'Child message',
        expect.objectContaining({
          component: 'TestComponent',
        })
      );
    });

    it('should merge child context with additional context', () => {
      const childLogger = logger.child({ component: 'TestComponent' });

      childLogger.info('Message', { action: 'click' });

      // eslint-disable-next-line no-console
      expect(console.log).toHaveBeenCalledWith(
        '[INFO]',
        'Message',
        expect.objectContaining({
          component: 'TestComponent',
          action: 'click',
        })
      );
    });

    it('should allow additional context to override default context', () => {
      const childLogger = logger.child({ component: 'Default' });

      childLogger.info('Message', { component: 'Override' });

      // eslint-disable-next-line no-console
      expect(console.log).toHaveBeenCalledWith(
        '[INFO]',
        'Message',
        expect.objectContaining({
          component: 'Override',
        })
      );
    });
  });

  describe('flush', () => {
    it('should send buffered logs to backend on flush', async () => {
      // Log some messages
      logger.info('Message 1');
      logger.warn('Message 2');

      // Flush
      await logger.flush();

      // Should have sent info and warn logs
      expect(mockInvoke).toHaveBeenCalledWith('log_frontend_event', {
        level: 'info',
        message: 'Message 1',
        context: null,
      });
      expect(mockInvoke).toHaveBeenCalledWith('log_frontend_event', {
        level: 'warn',
        message: 'Message 2',
        context: null,
      });
    });
  });

  describe('error delivery', () => {
    beforeEach(async () => {
      mockInvoke.mockResolvedValue(undefined);
      await logger.flush();
      vi.clearAllMocks();
    });

    it('sends an error once when the immediate send succeeds', async () => {
      logger.error('boom');

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledTimes(1);
      });
      await logger.flush();

      expect(mockInvoke).toHaveBeenCalledTimes(1);
      expect(mockInvoke).toHaveBeenCalledWith('log_frontend_event', {
        level: 'error',
        message: 'boom',
        context: null,
      });
      expect(mockReportError).toHaveBeenCalledTimes(1);
    });

    it('queues a failed immediate send and retries it once on flush', async () => {
      mockInvoke.mockRejectedValueOnce(new Error('backend down'));

      logger.error('retry me');

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledTimes(1);
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      await logger.flush();
      expect(mockInvoke).toHaveBeenCalledTimes(2);

      await logger.flush();
      expect(mockInvoke).toHaveBeenCalledTimes(2);
      expect(mockReportError).toHaveBeenCalledTimes(1);
    });

    it('does not duplicate an error when flush overlaps an in-flight immediate send', async () => {
      let resolveInvoke!: () => void;
      mockInvoke.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveInvoke = resolve;
          })
      );

      logger.error('in flight');
      expect(mockInvoke).toHaveBeenCalledTimes(1);

      await logger.flush();
      expect(mockInvoke).toHaveBeenCalledTimes(1);

      resolveInvoke();
      await new Promise((resolve) => setTimeout(resolve, 0));

      await logger.flush();
      expect(mockInvoke).toHaveBeenCalledTimes(1);
      expect(mockReportError).toHaveBeenCalledTimes(1);
    });

    it('does not evict buffered warnings when newer warnings arrive during a failed immediate send', async () => {
      let rejectInvoke!: (error: Error) => void;
      mockInvoke.mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectInvoke = reject;
          })
      );

      logger.error('failed immediate send');
      for (let index = 1; index <= 49; index += 1) {
        logger.warn(`warning ${index}`);
      }

      rejectInvoke(new Error('backend down'));
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledTimes(2);
      });
      logger.warn('warning 50');

      await logger.flush();

      expect(mockInvoke).toHaveBeenCalledTimes(52);
      for (let index = 1; index <= 50; index += 1) {
        expect(mockInvoke).toHaveBeenCalledWith('log_frontend_event', {
          level: 'warn',
          message: `warning ${index}`,
          context: null,
        });
      }
      expect(mockReportError).toHaveBeenCalledTimes(1);
    });

    it.each(['destroy', 'beforeunload'] as const)(
      'retries an immediate send that fails after %s',
      async (teardown) => {
        logger.init();
        await logger.flush();
        vi.clearAllMocks();

        let rejectInvoke!: (error: Error) => void;
        mockInvoke.mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectInvoke = reject;
            })
        );
        mockInvoke.mockRejectedValueOnce(new Error('backend still down'));

        logger.error('late failure');
        expect(mockInvoke).toHaveBeenCalledTimes(1);

        if (teardown === 'destroy') {
          logger.destroy();
        } else {
          window.dispatchEvent(new Event('beforeunload'));
        }
        rejectInvoke(new Error('backend down'));

        await vi.waitFor(() => {
          expect(mockInvoke).toHaveBeenCalledTimes(2);
        });
        expect(mockInvoke).toHaveBeenLastCalledWith('log_frontend_event', {
          level: 'error',
          message: 'late failure',
          context: null,
        });
        expect(mockReportError).toHaveBeenCalledTimes(1);
        await logger.flush();
        expect(mockInvoke).toHaveBeenCalledTimes(2);
        logger.destroy();
      }
    );
  });

  describe('admin agent forwarding', () => {
    it('forwards error logs to reportError with stack and context', () => {
      const err = new Error('forward me');
      logger.logError(err, { projectPath: '/tmp/x' });

      expect(mockReportError).toHaveBeenCalledTimes(1);
      const arg = mockReportError.mock.calls[0][0];
      expect(arg.message).toBe('forward me');
      expect(arg.source).toBe('frontend-log');
      expect(arg.stack).toContain('context:');
    });

    it('preserves an explicit crash source from ErrorBoundary', () => {
      logger.logError(new Error('render failed'), {}, 'frontend-crash');

      expect(mockReportError).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'frontend-crash' })
      );
    });

    it('does not forward non-error levels', () => {
      logger.warn('just a warning');
      logger.info('just info');
      expect(mockReportError).not.toHaveBeenCalled();
    });

    it('does not forward plugin (blob:) errors', () => {
      logger.error('plugin exploded', { stack: 'at blob:app://x/y:1:1' });
      expect(mockReportError).not.toHaveBeenCalled();
    });
  });
});
