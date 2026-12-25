import type { AgentTool } from '#core-agent';
import { captureWindow, currentPanelRecordingVersion, isPanelRecording, type CaptureInput } from '../../features/screen_capture';
import { appConversationOwner } from '../../paths';
import { safeId } from '../../storage';
import { isToolVisibleToAgent } from './tool-catalog';

interface Options {
  userId: string;
  cid: string;
  kind: string | null;
  agentId: string;
  turnSignal?: AbortSignal;
  onFileWritten?: (file: string) => void | Promise<void>;
  onRecordingObserved?: (file: string, version: string) => void | Promise<void>;
}
const actions = [
  'check_permission',
  'list_windows',
  'screenshot',
  'start_recording',
  'stop_recording',
  'status',
] as const;

export function canCapture(opts: Options) {
  return (
    !!opts.userId &&
    safeId(opts.cid) &&
    !appConversationOwner(opts.cid) &&
    (opts.kind === 'gconv' ? opts.agentId === '' : opts.kind === 'gmember' && !!opts.agentId) &&
    isToolVisibleToAgent('screen_capture', opts.agentId)
  );
}
export function createScreenCaptureTool(opts: Options, invoke = captureWindow): AgentTool {
  return {
    name: 'screen_capture',
    description:
      'Take a PNG or record a silent MP4 of one window the user confirms on this computer. Saves to the task workspace.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['op'],
      properties: {
        op: {
          type: 'string',
          enum: [...actions],
          description:
            'check_permission checks access for other apps. Orkas can capture its own view. list_windows opens the picker. status reports pending, selected, recording or saved.',
        },
        window_id: {
          type: 'string',
          pattern: '^[a-f0-9]{32}$',
          description: 'Optional recent picker choice for screenshot or start_recording. Omit to choose now.',
        },
      },
    },
    async execute(input, ctx) {
      const fail = (content: string) => ({ content, isError: true });
      if (!canCapture(opts) || ctx.signal?.aborted || opts.turnSignal?.aborted)
        return fail('Desktop capture unavailable for this task.');
      const op = input?.op as CaptureInput['op'];
      const id = input?.window_id;
      if (
        !actions.includes(op) ||
        Object.keys(input).some((k) => k !== 'op' && k !== 'window_id') ||
        (id !== undefined &&
          ((op !== 'screenshot' && op !== 'start_recording') || typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)))
      ) {
        return fail(
          'Use op from ' +
            actions.join(', ') +
            '. Only screenshot and start_recording accept an optional window_id from list_windows.',
        );
      }
      try {
        // The per-tool timeout listener is detached once start_recording returns.
        // Keep the turn's own cancellation live for the recording as well.
        const signal =
          opts.turnSignal && ctx.signal ? AbortSignal.any([opts.turnSignal, ctx.signal]) : opts.turnSignal || ctx.signal;
        const result = await invoke(
          {
            userId: opts.userId,
            cid: opts.cid,
            actor: opts.agentId ? 'video' : 'commander',
            op,
            ...(typeof id === 'string' ? { window_id: id } : {}),
          },
          signal,
        );
        if (result.path && !result.error) {
          try {
            if (op === 'status' || (op === 'stop_recording' && isPanelRecording(result))) {
              // A stop racing a panel save is also an observation. The
              // panel already delivered this file independently of the turn.
              const version = currentPanelRecordingVersion(result);
              if (version) await opts.onRecordingObserved?.(result.path, version);
            } else {
              await opts.onFileWritten?.(result.path);
            }
          } catch {
            /* The saved file remains authoritative. */
          }
        }
        const stop = !!result.error && !['busy', 'choose_again', 'not_recording'].includes(result.error);
        return {
          content: JSON.stringify(
            result.error && stop
              ? {
                  ...result,
                  message: 'Capture not confirmed. Report what stopped the capture. Ask before using a simulation.',
                }
              : result,
          ),
          ...(result.error ? { isError: true } : {}),
          ...(stop ? { synthesizeAndEndTurn: true } : {}),
        };
      } catch {
        return fail('Desktop capture unavailable. Check the active task and permission.');
      }
    },
  };
}
