/**
 * IPC handlers for the cross-session memory UI. Renderer reaches these via
 * `window.orkas.invoke('memory.*', …)` (see preload's generic invoke).
 *
 *   memory.list        → { entries, items, usage, entryCharLimit, path }   (one scope)
 *   memory.add         → MemoryOpResult                               (scanned + deduped)
 *   memory.replace     → MemoryOpResult                               (by `id` or `oldText`)
 *   memory.remove      → MemoryOpResult                               (by `id` or `oldText`)
 *   memory.experience.list  → { agents:[{ agentId, name, content, legacy }] }
 *   memory.experience.clear → { ok }
 *   memory.exportInfo  → { dir, files:{ user, agents:[{agentId,…}] } }
 *   memory.reveal      → { ok }                                       (path resolved server-side from scope)
 *   memory.importParse → { items:[{ text, target, kind, threat }] }   (advisory classifier; user confirms before merge)
 *
 * Scope payload: `{ target: 'user' | 'project' | 'agent', projectId?, agentId? }`.
 * Since 2026-11-26 the old shared facts are part of "about the user", so the
 * legacy `shared` and `memory` targets map to `user`. The renderer never supplies
 * a filesystem path (reveal resolves from scope; user scoping comes from
 * `ctx.userId`). This is a VIEW over `features/memory.ts` — it never
 * re-implements limits/separator/scanner/dedup. See PC/CLAUDE.md §3.
 */
import { logErrorSummary } from '../util/log-redact';
import { addMemoryEntry, replaceMemoryEntry, removeMemoryEntry } from '../features/memory-writes';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { shell } from 'electron';
import * as memory from '../features/memory';
import * as projects from '../features/projects';
import { localCliSupportsAgentMemory } from '../features/local_agents/registry';
import type { MemoryScope } from '../features/memory';
import { userMemoryDir, agentMemoryFile, projectMemoryFile, userAboutMemoryDir, projectMemoryEntriesDir } from '../paths';
import * as metacognition from '../features/metacognition';
import { ENTRY_CHAR_LIMIT, withLegacyEntryAuthors } from '../features/memory-store';
import { createLogger } from '../logger';

const log = createLogger('ipc:memory');

/** Build a MemoryScope from the renderer payload. 'user', 'shared' and the
 *  legacy 'memory' all name "about the user"; 'agent' needs an agentId and
 *  'project' a projectId. */
function normScope(payload: any): MemoryScope {
  const tier = payload?.target;
  if (tier === 'agent') {
    const agentId = String(payload?.agentId || '').trim();
    if (!agentId) throw new Error('agentId is required for an agent-scoped memory op');
    return { agent: agentId };
  }
  if (tier === 'project') {
    const projectId = String(payload?.projectId || '').trim();
    if (!projectId) throw new Error('projectId is required for a project-scoped memory op');
    return { project: projectId };
  }
  return 'user'; // 'user' | 'shared' | 'memory' | default
}

/** Where a scope's entries live: a folder of entry files, or a `§` file for a
 *  shared project and the old per-Agent notes. */
function fileForScope(userId: string, scope: MemoryScope): string {
  if (typeof scope === 'string') return userAboutMemoryDir(userId);
  if ('project' in scope) {
    return memory.usesEntryFiles(userId, scope) ? projectMemoryEntriesDir(userId, scope.project) : projectMemoryFile(userId, scope.project);
  }
  return agentMemoryFile(userId, scope.agent);
}

function selectorOf(payload: any): string {
  return String(payload?.id || payload?.oldText || '');
}

/** Resolve and authorize a renderer-supplied scope before any memory read or
 * write. Path construction performs segment validation. Project ownership and
 * Agent capability checks prevent valid-looking stale ids or unsupported CLI
 * runtimes from bypassing their ordinary detail-page contracts. */
async function resolveScope(userId: string, payload: any): Promise<MemoryScope> {
  const scope = normScope(payload);
  fileForScope(userId, scope);
  if (typeof scope === 'object' && 'project' in scope
      && !(await projects.projectExists(userId, scope.project))) {
    throw new Error('project_not_found');
  }
  if (typeof scope === 'object' && 'agent' in scope) {
    // Commander is a host-owned synthetic Agent with no agent.json. Its
    // private memory uses the same scoped file and detail-page controls.
    if (scope.agent === 'commander') return scope;
    // IPC requests are bound to the active account by the central dispatcher;
    // use the Agent feature as the source of truth for custom + marketplace
    // resolution instead of treating a memory directory as proof of an Agent.
    const agents = await import('../features/agents');
    const agent = await agents.getAgent(scope.agent);
    if (!agent) throw new Error('agent_not_found');
    if (agent.runtime?.kind === 'cli' && !localCliSupportsAgentMemory(agent.runtime.cli)) {
      throw new Error('agent memory is supported only for Claude and Codex CLI agents');
    }
  }
  return scope;
}

function exportFileInfo(userId: string, scope: MemoryScope) {
  const filePath = fileForScope(userId, scope);
  const { entries } = memory.listEntries(userId, scope);
  const copyText = entries.join('\n\n');
  // A folder of entry files has no single size; report the text's.
  const size = Buffer.byteLength(entries.join(memory.ENTRY_SEPARATOR), 'utf8');
  return { path: filePath, count: entries.length, size, raw: copyText };
}

/** Agent ids with an old per-Agent memory directory. */
function listAgentScopes(userId: string): string[] {
  try {
    return fs.readdirSync(path.join(userMemoryDir(userId), 'agents'), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

export const invokeHandlers = {
  'memory.list': async (payload: any, ctx: any) => {
    const scope = await resolveScope(ctx.userId, payload);
    const res = memory.listEntries(ctx.userId, scope);
    const entryFiles = memory.usesEntryFiles(ctx.userId, scope);
    const ref = typeof scope === 'string' ? { kind: 'user' as const }
      : 'project' in scope ? { kind: 'project' as const, projectId: scope.project } : null;
    return {
      ...res,
      ...(entryFiles && ref && res.items ? { items: withLegacyEntryAuthors(ctx.userId, ref, res.items) } : {}),
      entryCharLimit: entryFiles ? ENTRY_CHAR_LIMIT : res.usage.limit,
      path: fileForScope(ctx.userId, scope),
    };
  },

  'memory.add': async (payload: any, ctx: any) => {
    return addMemoryEntry(ctx.userId, await resolveScope(ctx.userId, payload), String(payload?.content || ''));
  },

  'memory.replace': async (payload: any, ctx: any) => {
    return replaceMemoryEntry(
      ctx.userId,
      await resolveScope(ctx.userId, payload),
      selectorOf(payload),
      String(payload?.content || ''),
    );
  },

  'memory.remove': async (payload: any, ctx: any) => {
    return removeMemoryEntry(ctx.userId, await resolveScope(ctx.userId, payload), selectorOf(payload));
  },

  // Each Agent's experience note and its old per-Agent memory (read-only to
  // the model since 2026-11-26), shown so the user can review and remove them.
  'memory.experience.list': async (_payload: any, ctx: any) => {
    const ids = new Set<string>([
      ...metacognition.listExperienceCandidateIdsForUser(ctx.userId).map((id) => (id === metacognition.DEFAULT_AGENT_ID ? 'commander' : id)),
      ...listAgentScopes(ctx.userId),
    ]);
    if (!ids.size) return { agents: [] };
    const names = new Map<string, string>();
    try {
      const agents = await import('../features/agents');
      for (const agent of await agents.listAgentSummaries()) {
        names.set(agent.agent_id, agent.name || '');
      }
    } catch (err) {
      log.warn('experience agent inventory unavailable', { error: logErrorSummary(err, { closed: true }) });
      return { ok: false };
    }
    const rows = [...ids].filter((agentId) => agentId === 'commander' || names.has(agentId)).map((agentId) => ({
      agentId,
      name: names.get(agentId) || '',
      content: metacognition.readExperienceForUser(ctx.userId, agentId === 'commander' ? metacognition.DEFAULT_AGENT_ID : agentId).content,
      legacy: memory.listAgentEntryTexts(ctx.userId, agentId),
    })).filter((row) => row.content || row.legacy.length);
    // Commander first, then by display name.
    rows.sort((a, b) => Number(b.agentId === 'commander') - Number(a.agentId === 'commander')
      || (a.name || a.agentId).localeCompare(b.name || b.agentId));
    return { agents: rows };
  },

  'memory.experience.clear': async (payload: any, ctx: any) => {
    const agentId = String(payload?.agentId || '').trim();
    if (!/^[A-Za-z0-9_-]+$/.test(agentId)) throw new Error('agentId is required');
    const ok = metacognition.clearExperienceForUser(ctx.userId, agentId === 'commander' ? metacognition.DEFAULT_AGENT_ID : agentId);
    return { ok };
  },

  'memory.exportInfo': async (_payload: any, ctx: any) => ({
    dir: userMemoryDir(ctx.userId),
    files: {
      user: exportFileInfo(ctx.userId, 'user'),
      agents: listAgentScopes(ctx.userId).map((agentId) => ({
        agentId,
        ...exportFileInfo(ctx.userId, { agent: agentId }),
      })),
    },
  }),

  'memory.reveal': async (payload: any, ctx: any) => {
    // Path is resolved here from the scope — the renderer never supplies a
    // path, so there's no arbitrary-reveal surface.
    const filePath = fileForScope(ctx.userId, await resolveScope(ctx.userId, payload));
    let isDir = false;
    try {
      isDir = fs.statSync(filePath).isDirectory();
    } catch {
      // Nothing written yet — reveal the containing dir instead of a dead path.
      const err = await shell.openPath(userMemoryDir(ctx.userId));
      if (err) { log.warn('memory reveal failed', { error: logErrorSummary(err, { closed: true }) }); return { ok: false, error: err }; }
      return { ok: true };
    }
    if (isDir) {
      const err = await shell.openPath(filePath);
      if (err) { log.warn('memory reveal failed', { error: logErrorSummary(err, { closed: true }) }); return { ok: false, error: err }; }
      return { ok: true };
    }
    shell.showItemInFolder(filePath);
    return { ok: true };
  },

  'memory.importParse': async (payload: any) => ({
    items: memory.parseImportText(String(payload?.text || '')),
  }),
};
