/**
 * Codex Computer Use turn-end delivery.
 *
 * Codex's bundled Computer Use service (`SkyComputerUseService`, reached through
 * the `cua_repl` / `computer-use` MCP servers) keeps a "stopped by the user"
 * latch. Its tool error says the stop lasts "for this turn" and that Computer
 * Use "can be used again in the next assistant turn": the service learns that a
 * turn ended from the Codex `notify` hook, which the Computer Use installer
 * registers in `~/.codex/config.toml` as `SkyComputerUseClient turn-ended`.
 *
 * Codex 0.163 `app-server` starts that hook about 20 ms after it emits
 * `turn/completed`. Orkas settles the run on `turn/completed` and reaps the
 * whole Codex process tree, so the hook never starts and the service never
 * hears that the turn ended. Once a stop is latched, every later Orkas turn is
 * refused with "explicitly stopped by the user for this turn" until the service
 * restarts.
 *
 * After a Codex turn that called Computer Use, Orkas therefore delivers the same
 * turn-ended notification itself, outside the reaped Codex tree. The payload is
 * the documented Codex `notify` shape minus conversation content. The service
 * ignores repeated notifications for the same thread and turn, so an occasional
 * delivery by Codex itself is harmless. Verified against Computer Use
 * 26.1016.62342 (`cua turn-ended [--previous-notify <cmd>] <payload>`).
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createLogger } from '../../../logger.js';

const log = createLogger('local-agents:codex-computer-use');

/** MCP servers through which Codex drives Computer Use: the unified
 *  `cua_repl` plugin server and the older standalone `computer-use` server. */
export const CODEX_COMPUTER_USE_MCP_SERVERS: ReadonlySet<string> = new Set(['cua_repl', 'computer-use']);

/** A turn-ended client that never exits must not linger after the run. */
const TURN_ENDED_CLIENT_TIMEOUT_MS = 15_000;

/** True for an app-server item that is a Computer Use MCP tool call. */
export function isCodexComputerUseItem(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const item = raw as Record<string, unknown>;
  return item.type === 'mcpToolCall'
    && typeof item.server === 'string'
    && CODEX_COMPUTER_USE_MCP_SERVERS.has(item.server);
}

/** Path of the installed turn-ended client, or null when Computer Use is not
 *  installed for this Codex home (it ships for macOS only). */
export function codexComputerUseClientPath(opts: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
} = {}): string | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin') return null;
  const env = opts.env ?? process.env;
  const configuredHome = typeof env.CODEX_HOME === 'string' ? env.CODEX_HOME.trim() : '';
  const codexHome = configuredHome || path.join(opts.homeDir ?? os.homedir(), '.codex');
  const client = path.join(
    codexHome,
    'computer-use',
    'Codex Computer Use.app',
    'Contents',
    'SharedSupport',
    'SkyComputerUseClient.app',
    'Contents',
    'MacOS',
    'SkyComputerUseClient',
  );
  return fs.existsSync(client) ? client : null;
}

export interface CodexTurnIdentity {
  threadId: string;
  turnId: string;
  cwd: string;
}

/** The Codex `notify` payload the client parses. Conversation content
 *  (`input-messages`, `last-assistant-message`) is deliberately omitted. */
export function codexComputerUseTurnEndedPayload(turn: CodexTurnIdentity): string {
  return JSON.stringify({
    type: 'agent-turn-complete',
    'thread-id': turn.threadId,
    'turn-id': turn.turnId,
    cwd: turn.cwd,
  });
}

/**
 * Tell Computer Use that a Codex turn ended. Fire-and-forget: the run outcome
 * never waits for or depends on it. Returns whether a client was launched.
 */
export function notifyCodexComputerUseTurnEnded(
  turn: CodexTurnIdentity,
  opts: { clientPath?: string | null; timeoutMs?: number } = {},
): boolean {
  if (!turn.threadId || !turn.turnId) return false;
  const client = opts.clientPath === undefined ? codexComputerUseClientPath() : opts.clientPath;
  if (!client) return false;
  try {
    // Own process group and no pipes: Orkas reaping or exiting cannot cut the
    // notification short, and the client cannot hold the run open.
    const child = spawn(client, ['turn-ended', codexComputerUseTurnEndedPayload(turn)], {
      cwd: turn.cwd,
      detached: true,
      stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    }, opts.timeoutMs ?? TURN_ENDED_CLIENT_TIMEOUT_MS);
    timer.unref?.();
    child.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      log.warn('codex computer-use turn-ended delivery failed', { code: error.code || 'spawn_error' });
    });
    child.once('exit', () => clearTimeout(timer));
    child.unref();
    return true;
  } catch (error) {
    log.warn('codex computer-use turn-ended delivery failed', {
      code: (error as NodeJS.ErrnoException)?.code || 'spawn_error',
    });
    return false;
  }
}
