/**
 * Frontend Logging Service
 *
 * Provides structured logging for the React frontend that:
 * - Logs to console in development
 * - Sends logs to the Rust backend for persistence
 * - Buffers logs to avoid overwhelming the backend
 */

import { invoke } from '@tauri-apps/api/core';
import { reportError } from './errorReporting';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

interface LogEntry {
  level: LogLevel;
  message: string;
  context?: Record<string, unknown>;
  timestamp: string;
}

class Logger {
  private buffer: LogEntry[] = [];
  private bufferGeneration = 0;
  private maxBuffer = 50;
  private flushInterval: ReturnType<typeof setInterval> | null = null;
  private lifecycleGeneration = 0;
  private isInitialized = false;
  private beforeUnloadHandler: (() => void) | null = null;

  /**
   * Initialize the logger and start periodic flushing
   */
  init() {
    if (this.isInitialized) return;
    this.isInitialized = true;

    // Clear any stale interval (defensive guard)
    if (this.flushInterval) clearInterval(this.flushInterval);

    // Flush logs to backend every 10 seconds
    this.flushInterval = setInterval(() => {
      void this.flush();
    }, 10000);

    // Flush on page unload
    this.beforeUnloadHandler = () => {
      this.lifecycleGeneration += 1;
      void this.flush();
    };
    window.addEventListener('beforeunload', this.beforeUnloadHandler);

    this.info('Frontend logger initialized');
  }

  /**
   * Clean up the logger
   */
  destroy() {
    this.lifecycleGeneration += 1;
    if (this.beforeUnloadHandler) {
      window.removeEventListener('beforeunload', this.beforeUnloadHandler);
      this.beforeUnloadHandler = null;
    }
    if (this.flushInterval) {
      clearInterval(this.flushInterval);
      this.flushInterval = null;
    }
    void this.flush();
    this.isInitialized = false;
  }

  private log(
    level: LogLevel,
    message: string,
    context?: Record<string, unknown>,
    reportSource?: string
  ) {
    const entry: LogEntry = {
      level,
      message,
      context,
      timestamp: new Date().toISOString(),
    };

    // Console output in development
    if (import.meta.env.DEV) {
      const prefix = `[${level.toUpperCase()}]`;
      if (context && Object.keys(context).length > 0) {
        if (level === 'error') {
          console.error(prefix, message, context);
        } else if (level === 'warn') {
          console.warn(prefix, message, context);
        } else if (level === 'debug') {
          // eslint-disable-next-line no-console
          console.debug(prefix, message, context);
        } else {
          // eslint-disable-next-line no-console
          console.log(prefix, message, context);
        }
      } else {
        if (level === 'error') {
          console.error(prefix, message);
        } else if (level === 'warn') {
          console.warn(prefix, message);
        } else if (level === 'debug') {
          // eslint-disable-next-line no-console
          console.debug(prefix, message);
        } else {
          // eslint-disable-next-line no-console
          console.log(prefix, message);
        }
      }
    }

    // Errors are sent immediately and only buffered if that send fails;
    // other levels are buffered for the periodic flush.
    if (level === 'error') {
      const lifecycleGeneration = this.lifecycleGeneration;
      const bufferGeneration = this.bufferGeneration;
      void this.sendToBackend(entry).then((sent) => {
        if (!sent) {
          if (
            this.lifecycleGeneration !== lifecycleGeneration ||
            this.bufferGeneration !== bufferGeneration ||
            this.buffer.length >= this.maxBuffer
          ) {
            void this.sendToBackend(entry);
          } else {
            this.enqueue(entry);
          }
        }
      });
      this.forwardToAdminAgent(entry, reportSource);
    } else {
      this.enqueue(entry);
    }
  }

  private enqueue(entry: LogEntry) {
    this.bufferGeneration += 1;
    this.buffer.push(entry);
    if (this.buffer.length > this.maxBuffer) {
      this.buffer.shift();
    }
  }

  /**
   * Forward an error-level log to the admin agent (docs/error-reporting.md).
   * Every `logger.error`/`logger.logError` call marks something not working
   * as intended, so each one becomes a report — deduped per session and
   * throttled cross-session on the Rust side. Plugin errors (blob: URLs) are
   * third-party code and excluded.
   */
  private forwardToAdminAgent(entry: LogEntry, reportSource?: string) {
    const contextText = entry.context ? JSON.stringify(entry.context) : '';
    if (entry.message.includes('blob:') || contextText.includes('blob:')) return;

    const { stack, ...rest } = entry.context ?? {};
    const parts: string[] = [];
    if (typeof stack === 'string') parts.push(stack);
    if (Object.keys(rest).length > 0) parts.push(`context: ${JSON.stringify(rest)}`);
    reportError({
      message: entry.message,
      stack: parts.length > 0 ? parts.join('\n\n') : undefined,
      source: reportSource ?? 'frontend-log',
    });
  }

  private async sendToBackend(entry: LogEntry): Promise<boolean> {
    try {
      await invoke('log_frontend_event', {
        level: entry.level,
        message: entry.message,
        context: entry.context ? JSON.stringify(entry.context) : null,
      });
      return true;
    } catch {
      // Silently fail - don't create infinite loops
      return false;
    }
  }

  /**
   * Send buffered logs to backend
   */
  async flush(): Promise<void> {
    if (this.buffer.length === 0) return;

    const logs = [...this.buffer];
    this.buffer = [];

    // Send important logs to backend
    const importantLogs = logs.filter(
      (l) => l.level === 'error' || l.level === 'warn' || l.level === 'info'
    );

    for (const log of importantLogs) {
      await this.sendToBackend(log);
    }
  }

  /**
   * Log debug message (verbose, development only)
   */
  debug(message: string, context?: Record<string, unknown>) {
    this.log('debug', message, context);
  }

  /**
   * Log info message (normal operations)
   */
  info(message: string, context?: Record<string, unknown>) {
    this.log('info', message, context);
  }

  /**
   * Log warning message (potential issues)
   */
  warn(message: string, context?: Record<string, unknown>) {
    this.log('warn', message, context);
  }

  /**
   * Log error message (failures)
   */
  error(message: string, context?: Record<string, unknown>) {
    this.log('error', message, context);
  }

  /**
   * Log an Error object with stack trace
   */
  logError(error: Error, context?: Record<string, unknown>, reportSource?: string) {
    this.log(
      'error',
      error.message,
      {
        ...context,
        stack: error.stack,
        name: error.name,
      },
      reportSource
    );
  }

  /**
   * Create a child logger with preset context
   */
  child(defaultContext: Record<string, unknown>): ChildLogger {
    return new ChildLogger(this, defaultContext);
  }
}

/**
 * Child logger with preset context
 */
class ChildLogger {
  constructor(
    private parent: Logger,
    private defaultContext: Record<string, unknown>
  ) {}

  private mergeContext(context?: Record<string, unknown>) {
    return { ...this.defaultContext, ...context };
  }

  debug(message: string, context?: Record<string, unknown>) {
    this.parent.debug(message, this.mergeContext(context));
  }

  info(message: string, context?: Record<string, unknown>) {
    this.parent.info(message, this.mergeContext(context));
  }

  warn(message: string, context?: Record<string, unknown>) {
    this.parent.warn(message, this.mergeContext(context));
  }

  error(message: string, context?: Record<string, unknown>) {
    this.parent.error(message, this.mergeContext(context));
  }

  logError(error: Error, context?: Record<string, unknown>, reportSource?: string) {
    this.parent.logError(error, this.mergeContext(context), reportSource);
  }
}

// Export singleton instance
export const logger = new Logger();

// Export types
export type { LogLevel, LogEntry, ChildLogger };
