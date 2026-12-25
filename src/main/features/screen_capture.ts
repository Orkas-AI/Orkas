import type { CaptureOwner, CaptureRequest } from './screen_capture_access';
import { registerUserSwitchHook } from './user-switch-hooks';
import { pendingCapture } from './screen_capture_access';
import { getActiveUserId } from './users';
import { readProducedFileVersion } from '../model/core-agent/task-file-ownership';
import { createLogger } from '../logger';
import { logErrorRef } from '../util/log-redact';

const log = createLogger('screen-capture');

export type CaptureInput = CaptureOwner & {
  userId: string;
  op: CaptureRequest['op'] | 'check_permission' | 'status' | 'stop_recording';
  window_id?: string;
};
export type CaptureResult = {
  status?: string;
  error?: string;
  op?: string;
  path?: string;
  permission?: string;
  window_id?: string;
  orkas_window_available?: boolean;
  external_windows?: 'listed' | 'unavailable' | 'unverified';
  duration_seconds?: number;
  elapsed_seconds?: number;
};
export type Recording = {
  saving?(): boolean;
  stoppedFromPanel?(): boolean;
  stop(): void;
  done: Promise<CaptureResult>;
  deliver?(file: string, version: string): Promise<void>;
};

// A panel stop can finish after the requesting turn has ended. Keep evidence
// with the owner-scoped receipt, never in its model-visible JSON or by path alone.
const panelVersions = new WeakMap<CaptureResult, string>();
export function isPanelRecording(receipt: CaptureResult) {
  return panelVersions.has(receipt);
}
export function currentPanelRecordingVersion(receipt: CaptureResult) {
  const version = panelVersions.get(receipt);
  return version && receipt.path && readProducedFileVersion(receipt.path) === version ? version : undefined;
}

export interface CaptureHost {
  current(input: CaptureInput): boolean;
  permission(): Promise<CaptureResult>;
  pending(input: CaptureInput): string | undefined;
  selected?(input: CaptureInput): Promise<string | undefined>;
  open(input: CaptureInput, signal: AbortSignal): Promise<Recording | CaptureResult>;
}

// A single desktop, one interactive selection or recording at a time. A user's
// Stop button can complete between model calls; retain the receipt for status.
export function createCaptureService(host: CaptureHost) {
  type Slot = {
    key: string;
    controller: AbortController;
    recording?: Recording;
    started?: number;
    saving?: Promise<CaptureResult>;
  };
  let active: Slot | undefined;
  const recent = new Map<string, CaptureResult>();
  function reset() {
    // Do not unlock the shared display handler until the old panel is gone.
    recent.clear();
    active?.controller.abort();
  }
  async function call(input: CaptureInput, signal?: AbortSignal): Promise<CaptureResult> {
    if (!host.current(input) || signal?.aborted) return { error: 'unavailable' };
    const key = JSON.stringify([input.userId, input.cid, input.actor]);
    const mine = active?.key === key ? active : undefined;
    if (input.op === 'check_permission') {
      const result = await host.permission();
      return host.current(input) && !signal?.aborted ? result : { error: 'cancelled' };
    }
    if (input.op === 'status') {
      if (mine?.controller.signal.aborted) return { status: 'idle' };
      if (mine)
        return mine.started
          ? {
              status: mine.saving || mine.recording?.saving?.() ? 'saving' : 'recording',
              elapsed_seconds: Math.floor((Date.now() - mine.started) / 1000),
            }
          : { status: 'selecting' };
      const op = host.pending(input);
      if (op) return { status: 'pending', op };
      const last = recent.get(key);
      if (last) return last;
      const window_id = await host.selected?.(input);
      if (!host.current(input) || signal?.aborted) return { error: 'cancelled' };
      return window_id ? { status: 'selected', window_id } : { status: 'idle' };
    }
    if (input.op === 'stop_recording') {
      if (!mine?.recording) return { error: 'not_recording' };
      // If the panel already stopped, join its save without taking ownership.
      if (!mine.saving && !mine.recording.saving?.()) {
        mine.saving = mine.recording.done;
        mine.recording.stop();
      }
      const result = await mine.recording.done;
      return host.current(input) && !signal?.aborted ? result : { error: 'cancelled' };
    }
    if (active) return { error: 'busy' };
    const slot: Slot = { key, controller: new AbortController() };
    active = slot;
    recent.delete(key);
    const cancel = () => slot.controller.abort();
    const finish = () => {
      signal?.removeEventListener('abort', cancel);
      if (active === slot) active = undefined;
      cancel();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const opened = await host.open(input, slot.controller.signal);
      if (slot.controller.signal.aborted || !host.current(input)) return { error: 'cancelled' };
      if (!('done' in opened)) {
        if (opened.path) {
          if (recent.size >= 32) recent.delete(recent.keys().next().value);
          recent.set(key, opened);
        }
        return opened;
      }
      slot.started = Date.now();
      const done = opened.done
        .catch((): CaptureResult => ({ error: 'recording_failed' }))
        .then(async (result) => {
          if (slot.controller.signal.aborted || !host.current(input)) return { error: 'cancelled' };
          const receipt: CaptureResult =
            result.path && !result.error ? { ...result, status: 'saved' } : { error: result.error || 'recording_failed' };
          // A tool stop may arrive while the panel's final chunk is in flight.
          if (receipt.path && (!slot.saving || opened.stoppedFromPanel?.())) {
            const version = readProducedFileVersion(receipt.path);
            if (version) {
              panelVersions.set(receipt, version);
              // Only this completion owns the automatic reply. Polling status
              // and a tool-initiated stop must never append another message.
              try {
                await opened.deliver?.(receipt.path, version);
              } catch (error) {
                // A failed chat write must not invalidate the saved file.
                log.warn('panel recording delivery failed', { error: logErrorRef(error) });
              }
              if (slot.controller.signal.aborted || !host.current(input)) return { error: 'cancelled' };
            }
          }
          if (recent.size >= 32) recent.delete(recent.keys().next().value);
          recent.set(key, receipt);
          return receipt;
        })
        .finally(finish);
      slot.recording = { stop: () => opened.stop(), saving: opened.saving, done };
      return { status: 'recording' };
    } catch {
      return { error: slot.controller.signal.aborted ? 'cancelled' : 'capture_failed' };
    } finally {
      if (!slot.recording) finish();
    }
  }
  return { call, reset };
}

const service = createCaptureService({
  current: (input) => getActiveUserId() === input.userId,
  permission: async () => (await import('./screen_capture_desktop')).inspectScreenPermission(),
  pending: (input) => pendingCapture(input.userId).get(input)?.op,
  selected: async (input) => (await import('./screen_capture_desktop')).selectedWindow(input),
  open: async (input, signal) => (await import('./screen_capture_desktop')).openCapture(input, signal),
});
registerUserSwitchHook('desktop-capture', service.reset);
export const captureWindow = service.call;
