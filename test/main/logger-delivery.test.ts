import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

it('main and renderer records bypass direct file/console sinks and snapshot once before the worker', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'orkas-main-log-'));
  const workspace = process.env.ORKAS_WORKSPACE_ROOT;
  const level = process.env.ORKAS_LOG_LEVEL;
  const devtools = process.env.ORKAS_DEVTOOLS;
  const disableDelivery = process.env.ORKAS_TEST_DISABLE_LOG_DELIVERY;
  const originalConsole = { info: console.info, warn: console.warn, error: console.error };
  process.env.ORKAS_WORKSPACE_ROOT = directory;
  process.env.ORKAS_LOG_LEVEL = 'info';
  process.env.ORKAS_TEST_DISABLE_LOG_DELIVERY = '0';
  delete process.env.ORKAS_DEVTOOLS;
  const send = vi.fn(), canAccept = vi.fn(() => true), noteDrop = vi.fn();
  const deliveryOptions: Record<string, unknown>[] = [];
  vi.doMock('../../src/main/util/log-delivery', () => ({ createLogDelivery: (options: Record<string, unknown>) => {
    deliveryOptions.push(options);
    return { send, canAccept, noteDrop };
  } }));
  vi.resetModules();
  const { default: electronLog } = await import('electron-log/main');
  const originalFile = electronLog.transports.file;
  const originalTransportConsole = electronLog.transports.console;
  const originalIpcLevel = electronLog.transports.ipc?.level;
  const fileSink: any = Object.assign(vi.fn(() => { throw new Error('disk must not run here'); }), { level: 'silly' });
  const consoleSink: any = Object.assign(vi.fn(), { level: 'silly' });
  electronLog.transports.file = fileSink;
  electronLog.transports.console = consoleSink;
  try {
    const { initLogger, createLogger, logFromRenderer } = await import('../../src/main/logger');
    initLogger();
    const logger = createLogger('business');
    const getter = vi.fn(() => { throw new Error('diagnostic accessor'); });
    const data = { result: 'success', token: 'private-canary',
      'Proxy-Authorization': 'Basic incomplete', get details() { return getter(); } };
    logger.debug('disabled', data);
    expect(send).not.toHaveBeenCalled();
    logger.info('completed', data);
    data.result = 'later';
    expect(send.mock.calls[0][0]).toMatchObject({ scope: 'business', data: ['completed', { result: 'success', token: '***REDACTED***',
      'Proxy-Authorization': '***REDACTED***', details: '[accessor]' }] });
    const error = Object.assign(new Error('failed Authorization: Basic incomplete'), { code: 'ECONNRESET', token: 'private-canary' });
    logger.error('request failed', error);
    expect(structuredClone(send.mock.calls[1][0]).data[1]).toMatchObject({ message: 'failed Authorization: Basic ***', code: 'ECONNRESET', token: '***REDACTED***' });
    logFromRenderer({ level: 'warn', module: 'ui', message: 'renderer result' });
    expect(send.mock.calls[2][0].scope).toBe('renderer/ui');
    // Desktop delivery keeps the text console and its record shape.
    expect(deliveryOptions).toHaveLength(1);
    expect(deliveryOptions[0]).not.toHaveProperty('consoleFormat');
    expect(send.mock.calls.every(([record]) => !('engineScope' in record) && !('runId' in record))).toBe(true);
    canAccept.mockReturnValue(false);
    logger.info('saturated', data);
    expect(noteDrop).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(3);
    expect(getter).not.toHaveBeenCalled();
    expect(fileSink).not.toHaveBeenCalled();
    expect(consoleSink).not.toHaveBeenCalled();
  } finally {
    electronLog.errorHandler.stopCatching();
    Object.assign(console, originalConsole);
    electronLog.transports.file = originalFile;
    electronLog.transports.console = originalTransportConsole;
    if (electronLog.transports.ipc) electronLog.transports.ipc.level = originalIpcLevel;
    delete (electronLog.transports as any).background;
    if (workspace === undefined) delete process.env.ORKAS_WORKSPACE_ROOT; else process.env.ORKAS_WORKSPACE_ROOT = workspace;
    if (level === undefined) delete process.env.ORKAS_LOG_LEVEL; else process.env.ORKAS_LOG_LEVEL = level;
    if (devtools === undefined) delete process.env.ORKAS_DEVTOOLS; else process.env.ORKAS_DEVTOOLS = devtools;
    if (disableDelivery === undefined) delete process.env.ORKAS_TEST_DISABLE_LOG_DELIVERY;
    else process.env.ORKAS_TEST_DISABLE_LOG_DELIVERY = disableDelivery;
    vi.doUnmock('../../src/main/util/log-delivery');
    vi.resetModules();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('does not start a background delivery worker for ordinary resettable Vitest cases', async () => {
  const previousDisable = process.env.ORKAS_TEST_DISABLE_LOG_DELIVERY;
  process.env.ORKAS_TEST_DISABLE_LOG_DELIVERY = '1';
  const createLogDelivery = vi.fn();
  vi.doMock('../../src/main/util/log-delivery', () => ({ createLogDelivery }));
  vi.resetModules();
  try {
    const logger = await import('../../src/main/logger');
    logger.initLogger();
    logger.createLogger('ordinary-test').info('no worker');
    expect(createLogDelivery).not.toHaveBeenCalled();
  } finally {
    if (previousDisable === undefined) delete process.env.ORKAS_TEST_DISABLE_LOG_DELIVERY;
    else process.env.ORKAS_TEST_DISABLE_LOG_DELIVERY = previousDisable;
    vi.doUnmock('../../src/main/util/log-delivery');
    vi.resetModules();
  }
});
