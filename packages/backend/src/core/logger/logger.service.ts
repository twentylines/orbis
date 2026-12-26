import { privateOutput } from '@/common/private-output';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Injectable } from '@nestjs/common';
import { type Logger, createLogger, format, transports } from 'winston';
import { type } from 'arktype';

export const LOG_LEVEL_ENUM = {
  debug: 'debug',
  info: 'info',
  warn: 'warn',
  error: 'error',
} as const;
export type LogLevel = (typeof LOG_LEVEL_ENUM)[keyof typeof LOG_LEVEL_ENUM];

const { printf, timestamp, combine, colorize, align } = format;

const printFile = printf((info) => `${info.timestamp} - ${info.level} > ${info.message}`);
const printConsole = printf((info) => `${info.timestamp} - ${info.level} > ${info.message}`);

const fileFormat = combine(format.uncolorize(), timestamp(), align(), printFile);
const consoleFormat = combine(colorize(), timestamp({ format: 'HH:mm:ss' }), align(), printConsole);

const limits = { maxsize: 10_000_000, maxFiles: 3, tailable: true };

const REDACTED = '[REDACTED]';
const SENSITIVE_KEY_PATTERN = /authorization|cookie|password|secret|token|private.?key|api.?key|dsn/i;

type Transports = transports.ConsoleTransportInstance | transports.FileTransportInstance;

/**
 * Given an id and a logs folder, creates a new winston logger
 *
 * @param {string} id - The id of the logger, used to identify the logger in the logs
 * @param {string} logsFolder - The folder where the logs will be stored
 */
export const newLogger = (_: string, logsFolder: string, logLevel: LogLevel = LOG_LEVEL_ENUM.info) => {
  const tr: Transports[] = [];
  const exceptionHandlers: Transports[] = [new transports.Console()];

  try {
    tr.push(
      new transports.File({
        filename: path.join(logsFolder, 'error.log'),
        ...limits,
        format: fileFormat,
        level: 'error',
      }),
    );
    tr.push(
      new transports.File({
        filename: path.join(logsFolder, 'app.log'),
        ...limits,
        format: fileFormat,
        level: logLevel,
      }),
    );

    tr.push(new transports.Console({ level: logLevel, format: consoleFormat }));
  } catch {
    // no-op
  }

  return createLogger({
    level: logLevel,
    transports: tr,
    exceptionHandlers,
    exitOnError: false,
  });
};

export const redactSensitiveData: (value: unknown, visited?: WeakSet<object>) => unknown = (value, visited = new WeakSet<object>()) => {
  if (!value || typeof value !== 'object') {
    return value;
  }

  if (value instanceof type.errors) return { validationErrors: value.length };

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item, visited));
  }

  if ((value as object).constructor !== Object) {
    return value;
  }

  if (visited.has(value)) {
    return value;
  }

  visited.add(value);

  const redacted: Record<string, unknown> = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    redacted[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED : redactSensitiveData(nestedValue, visited);
  }

  return redacted;
};

@Injectable()
export class LoggerService {
  private winstonLogger: Logger;

  private logsFolder: string;

  constructor(id: string, folder: string, logLevel: LogLevel) {
    this.winstonLogger = newLogger(id, folder, logLevel);
    this.logsFolder = folder;
  }

  /** Moves what the last run wrote behind the end of the older lines. */
  private async keepHistory(logFile: string) {
    const file = path.join(this.logsFolder, logFile);
    if (!fs.existsSync(file) || fs.statSync(file).size === 0) return;
    const history = `${file}.history`;
    const older = fs.existsSync(history) ? (await fs.promises.readFile(history, 'utf-8')).split('\n').slice(-10_001).join('\n') : '';
    await fs.promises.writeFile(`${history}.tmp`, older);
    await pipeline(fs.createReadStream(file), fs.createWriteStream(`${history}.tmp`, { flags: 'a' }));
    await fs.promises.rename(`${history}.tmp`, history);
    await fs.promises.truncate(file);
  }

  public flush = async () => {
    try {
      await this.keepHistory('app.log');
      await this.keepHistory('error.log');
      this.winstonLogger.info('Logs flushed');
    } catch (error) {
      this.winstonLogger.error('Error flushing logs', error);
    }
  };

  private log = (level: string, messages: unknown[]) => {
    const stringMessages = messages.flatMap((m) => {
      if (m instanceof Error) {
        return m.stack?.includes(m.message) ? m.stack : [m.message, m.stack];
      }

      if (typeof m === 'object') {
        return JSON.stringify(redactSensitiveData(m), null, 2);
      }

      return m;
    });

    this.winstonLogger.log(level, privateOutput(stringMessages.join(' ')));
  };

  public error = (...message: unknown[]) => {
    this.log('error', message);
  };

  public info = (...message: unknown[]) => {
    this.log('info', message);
  };

  public warn = (...message: unknown[]) => {
    this.log('warn', message);
  };

  public debug = (...message: unknown[]) => {
    this.log('debug', message);
  };
}
