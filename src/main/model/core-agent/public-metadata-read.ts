import type { ToolContext, ToolResult } from '#core-agent';
import { getLocalExecMode } from '../../features/permissions';
import { composeAbortSignal } from '../../util/abort';
import { downloadBinaryWithProxyPolicy, isPublicRemoteIp } from '../../util/proxy-dispatcher';
import { requestBashDecision } from './bash-permissions';

interface MetadataReadIdentity {
  userId: string;
  cid?: string;
  agentId?: string;
  agentName?: string;
}

function publicMetadataUrl(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return;
    if (url.hostname === 'registry.npmjs.org' && /^\/[a-z0-9][a-z0-9._-]{0,213}\/latest$/.test(url.pathname)) return url;
    if (url.hostname === 'api.github.com'
      && /^\/repos\/[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9_.-]{0,99}\/git\/(?:ref|matching-refs)\/heads\/[a-z0-9][a-z0-9_.-]{0,127}$/i.test(url.pathname)) return url;
  } catch {
    return;
  }
}

export function createPublicMetadataRead(identity: MetadataReadIdentity) {
  return (raw: string, ctx: ToolContext): Promise<ToolResult> | undefined => {
    const target = publicMetadataUrl(raw);
    if (!target) return;
    return readPublicMetadata(target, identity, ctx);
  };
}

async function readPublicMetadata(url: URL, identity: MetadataReadIdentity, ctx: ToolContext): Promise<ToolResult> {
  const subject = url.href;
  if (getLocalExecMode() === 'workspace_approval') {
    const decision = await requestBashDecision({
      uid: identity.userId, cid: identity.cid ?? '', agentId: identity.agentId ?? '', agentName: identity.agentName ?? '',
      command: '', operation: 'web_fetch', subject, taskTarget: subject,
      reasons: ['network_egress'],
      keyFacts: [{ kind: 'risk', reason: 'network_egress', operation: 'GET', target: subject }],
      onWaiting: elapsedMs => ctx.emitProgress?.({
        phase: 'permission',
        message: 'Waiting for approval to read public metadata',
        data: { heartbeat: true, userAction: true, elapsedMs, timeoutMs: elapsedMs + 60_000 },
      }),
    });
    if (decision === 'deny') return { content: 'E_WEB_FETCH_PERMISSION_DENIED: Permission to read the public metadata was declined.', isError: true };
  }
  if (ctx.signal?.aborted) return { content: 'The public metadata request was cancelled.', isError: true };

  const deadline = composeAbortSignal(ctx.signal, 60_000, 'public metadata request timed out');
  try {
    const response = await downloadBinaryWithProxyPolicy(subject, {
      label: 'public metadata request',
      signal: deadline.signal, maxBytes: 2 * 1024 * 1024, retries: 0, redirect: 'error',
      credentials: 'omit', isAllowedDirectAddress: isPublicRemoteIp,
      headers: {
        Accept: url.hostname === 'api.github.com' ? 'application/vnd.github+json' : 'application/json',
        'User-Agent': 'Orkas',
      },
    });
    return { content: JSON.stringify(JSON.parse(response.body.toString('utf8')), null, 2), webSourceUrl: subject };
  } catch {
    return { content: 'The public metadata could not be read from this URL.', isError: true };
  } finally {
    deadline.cleanup();
  }
}
