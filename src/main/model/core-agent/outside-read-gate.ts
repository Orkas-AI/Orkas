/**
 * Check read scope and sensitive paths independently, as the ordinary file tools do.
 *
 * - `workspace_approval` keeps work to the workspace and attachments, with confirmation
 *   for sensitive paths inside that scope;
 * - `all_files_approval` (the default) reads anywhere, asking first for a sensitive path
 *   (Desktop, Documents, Downloads, keys and credentials), with the folder grant the
 *   standard prompt offers;
 * - `all_files_auto` reads anywhere without asking.
 *
 * Only the user's own files: Orkas's data folder (other conversations' attachments, other
 * projects, settings) stays outside, whatever the setting, as it was for these tools.
 * Only reads: a tool still writes inside its own roots.
 */
import type { ToolContext } from '#core-agent';
import { localAccessAllowsOutsideWorkspace, localAccessRequiresSensitiveApproval } from '../../features/permissions';
import { locationOnlyRead, sensitivePathReasons } from '../../features/local_access_policy';
import { isPathAllowed, resolveSandboxRoot } from '../../util/path-sandbox';
import { WS_ROOT } from '../../paths';
import { requestBashDecision } from './bash-permissions';

export interface OutsideReadRequest {
  userId: string;
  cid?: string;
  agentId?: string;
  agentName?: string;
  /** The tool's own readable roots; sensitive path checks still apply within them. */
  roots: readonly string[];
  abs: string;
  /** The operation the approval prompt names, as the file tools name theirs, e.g. "video.import". */
  operation: string;
  ctx?: ToolContext;
  /** Input preflight may only inspect files that need no interactive approval. */
  allowPrompt?: boolean;
}

export type OutsideReadResult =
  | { ok: true }
  | { ok: false; code: 'E_PATH_OUT_OF_SCOPE' | 'E_SENSITIVE_PATH_DENIED'; message: string };

function waitingProgress(ctx: ToolContext | undefined, operation: string): (elapsedMs: number) => void {
  return (elapsedMs: number) => {
    ctx?.emitProgress?.({
      phase: 'permission',
      message: `Waiting for user approval for ${operation}`,
      data: { heartbeat: true, userAction: true, elapsedMs, timeoutMs: elapsedMs + 60_000 },
    });
  };
}

/** The setting as it stands; when it cannot be read, the workspace-only answer. */
function accessSetting(): { outside: boolean; ask: boolean } {
  try {
    return { outside: localAccessAllowsOutsideWorkspace(), ask: localAccessRequiresSensitiveApproval() };
  } catch {
    return { outside: false, ask: true };
  }
}

export async function gateOutsideRead(request: OutsideReadRequest): Promise<OutsideReadResult> {
  const { abs, roots, operation } = request;
  const inScope = roots.length > 0 && isPathAllowed(abs, roots);
  if (!inScope && isPathAllowed(abs, [WS_ROOT])) {
    return {
      ok: false,
      code: 'E_PATH_OUT_OF_SCOPE',
      message: `${abs} is in Orkas's own data, such as another conversation or project, not in this conversation's files. Ask the user to attach it.`,
    };
  }
  const setting = accessSetting();
  if (!inScope && !setting.outside) {
    return {
      ok: false,
      code: 'E_PATH_OUT_OF_SCOPE',
      message: `${abs} is outside this conversation's files, and the access setting only allows workspace files. Ask the user to attach it, or to allow files outside the workspace in Settings.`,
    };
  }
  if (!setting.ask) return { ok: true };
  // An approved root exempts broad location rules, while intrinsic sensitive
  // patterns apply to both the supplied name and its filesystem destination.
  const resolved = resolveSandboxRoot(abs);
  const policyScope = inScope ? { trustedRoots: [abs, resolved] } : undefined;
  let subject = abs;
  let reasons = sensitivePathReasons(subject, 'read', policyScope);
  if (!reasons.length && resolved !== abs) {
    subject = resolved;
    reasons = sensitivePathReasons(subject, 'read', policyScope);
  }
  if (!reasons.length) return { ok: true };
  if (request.allowPrompt === false) {
    return { ok: false, code: 'E_SENSITIVE_PATH_DENIED', message: 'Sensitive read requires approval; not checked during input preflight.' };
  }
  const folderRead = locationOnlyRead(subject, policyScope);
  const decision = await requestBashDecision({
    uid: request.userId,
    cid: request.cid ?? '',
    agentId: request.agentId ?? '',
    agentName: request.agentName ?? request.agentId ?? '',
    command: '',
    operation,
    subject,
    taskTarget: resolved,
    reasons,
    ...(folderRead ? { folderRead } : {}),
    onWaiting: waitingProgress(request.ctx, operation),
  });
  if (decision !== 'deny') return { ok: true };
  return {
    ok: false,
    code: 'E_SENSITIVE_PATH_DENIED',
    message: `the user declined to allow ${operation} on a sensitive path: ${abs}. Do not retry or work around it.`,
  };
}
