/**
 * Cross-session memory tool for the agent.
 *
 * Exposes a single `cross_session_memory` tool over two scopes: `user` (about
 * the user and their business, every conversation) and `project` (only the
 * conversation's project). The host renders an index of entry summaries into
 * the system prompt; `read` returns an entry by id and `search` finds folded
 * entries (2026-11-26 memory redesign, requester-confirmed wording).
 *
 * The tool delegates all IO to a `MemoryToolHandler` injected at
 * construction time — core-agent never touches business-layer files
 * directly.
 */

import type { AgentTool, ToolContext, ToolResult } from "./base.js";
import { createHash } from "node:crypto";
import { parameterError } from '../../../../bin/tool-parameter-errors.cjs';

function inputError(message: string, fields: string[], reason = 'invalid_arguments'): ToolResult {
  return parameterError(message, fields, reason, { ok: false, error: message });
}

/** Which store a memory op targets. `project` is bound by the host to the
 *  conversation's project (or, for reflection, to a project in the batch);
 *  `user` is account-wide. */
export type MemoryTier = 'project' | 'user';

/** A model-facing view of one entry. */
export interface MemoryEntryReceipt {
  id: string;
  summary?: string;
  text?: string;
}

export interface MemoryHandlerResult {
  ok: boolean; error?: string;
  changed?: boolean;
  revision?: string;
  /** The entry a write or read touched. */
  entry?: MemoryEntryReceipt;
  /** list: summaries, newest first. */
  entries?: MemoryEntryReceipt[];
  /** search: matches with a bounded snippet. */
  hits?: Array<{ id: string; summary: string; snippet: string }>;
  /** search: number of matching entries before the result limit. */
  total_matched?: number;
  /** list and search: number of entries in the selected scope. */
  total?: number;
  usage?: Record<string, unknown>;
}

/** Hosts may consolidate or publish asynchronously before completing a write.
 *  `selector` is an entry id or, for compatibility, the entry's text. The
 *  optional `projectId` is set only for a reflection's multi-project variant. */
export interface MemoryToolHandler {
  add(tier: MemoryTier, content: string, signal?: AbortSignal, projectId?: string): MemoryHandlerResult | Promise<MemoryHandlerResult>;
  replace(tier: MemoryTier, selector: string, content: string, signal?: AbortSignal, projectId?: string): MemoryHandlerResult | Promise<MemoryHandlerResult>;
  remove(tier: MemoryTier, selector: string): MemoryHandlerResult | Promise<MemoryHandlerResult>;
  batch(tier: MemoryTier, expectedRevision: unknown, operations: unknown, signal?: AbortSignal, projectId?: string): MemoryHandlerResult | Promise<MemoryHandlerResult>;
  list(tier: MemoryTier, projectId?: string): MemoryHandlerResult;
  read(tier: MemoryTier, id: string, projectId?: string): MemoryHandlerResult;
  search(tier: MemoryTier, query: string, projectId?: string): MemoryHandlerResult;
}

/** One admission rule for every memory surface (native and CLI bridge). */
const LASTING_MEMORY =
  'Entries load into later conversations. Auto-save stable facts and reusable lessons that change future decisions. Skip task state, incidents and content kept in files, tools or Skills; pointers only when hard to rediscover. Do not generalize one-off corrections. Update, do not duplicate';
export const MEMORY_ADMISSION_RULE = LASTING_MEMORY + '; remove obsolete or non-durable entries.';

/** Preserve valid lessons without treating task logs as experience. */
export const MEMORY_EXPERIENCE_RULE =
  'Keep valid lessons, not task logs; update them; delete only when the user asks.';

const SCOPE_SUMMARY = 'Manage durable memory: user (about the user and their business, true in any project) or project (this project only). ';
const USER_ONLY_SUMMARY = 'Manage durable memory about the user and their business, true in any project. ';

export const MEMORY_CONTENT_DESCRIPTION =
  'One stable fact or reusable lesson: first-line summary under 100 characters; details may follow. Task progress, temporary paths, commit/deployment status and research snapshots belong in tasks or files.';

export const MEMORY_ACTION_DESCRIPTION =
  'add: content; replace: id or old_text, content; remove: id or old_text; read: id; search: query; list: summaries and revision; batch: expected_revision, operations.';

export const MEMORY_ID_DESCRIPTION = 'Entry id from the memory index or a receipt.';
export const MEMORY_QUERY_DESCRIPTION = 'Keywords; entries matching rarer words rank first.';
export const MEMORY_PROJECT_TARGET_DESCRIPTION =
  'Defaults to project: stable project facts, decisions and reusable lessons. user: about the user and their business, true in any project.';
export const MEMORY_USER_TARGET_DESCRIPTION = 'user: about the user and their business, true in any project.';

/** Appended for sub-agents: they may read project memory but not write it. */
const PROJECT_READONLY_NOTE =
  ' Project memory is read-only; Commander writes.';

export interface CrossSessionMemoryToolOptions {
  /** Offer the `project` scope (project sessions only). The host binds it to
   *  the conversation's project; outside a project the scope is absent from
   *  the schema so the model cannot select it. */
  includeProjectTier?: boolean;
  /** The `project` scope is offered but the caller may only read it. */
  projectTierReadOnly?: boolean;
  /** Only Commander may mutate account-wide user memory. */
  globalTiersReadOnly?: boolean;
  /** The caller's reply supports the native group-chat handback marker. */
  supportsCapabilityHandback?: boolean;
  /** Background reflection scopes every project operation to one of `reflectionProjectIds` with `project_id`. */
  reflectionProjectIds?: readonly string[];
}

type MemoryAction = 'add' | 'replace' | 'remove' | 'list' | 'batch' | 'read' | 'search';

const MEMORY_ACTION_FIELDS: Readonly<Record<MemoryAction, ReadonlySet<string>>> = {
  add: new Set(['action', 'target', 'content', 'project_id']),
  replace: new Set(['action', 'target', 'content', 'old_text', 'id', 'project_id']),
  remove: new Set(['action', 'target', 'old_text', 'id']),
  list: new Set(['action', 'target', 'project_id']),
  batch: new Set(['action', 'target', 'expected_revision', 'operations', 'project_id']),
  read: new Set(['action', 'target', 'id', 'project_id']),
  search: new Set(['action', 'target', 'query', 'project_id']),
};

const REFLECTION_ACTIONS: readonly MemoryAction[] = ['add', 'replace', 'read', 'search', 'list', 'batch'];
const ALL_ACTIONS: readonly MemoryAction[] = ['add', 'replace', 'remove', 'read', 'search', 'list', 'batch'];

export function createCrossSessionMemoryTool(handler: MemoryToolHandler, opts: CrossSessionMemoryToolOptions = {}): AgentTool {
  const reflection = opts.reflectionProjectIds !== undefined;
  const reflectionProjects = new Set(opts.reflectionProjectIds ?? []);
  const includeProject = reflection ? reflectionProjects.size > 0 : !!opts.includeProjectTier;
  const tiers: MemoryTier[] = includeProject ? ['project', 'user'] : ['user'];
  const defaultTier: MemoryTier = includeProject ? 'project' : 'user';
  const projectReadOnly = includeProject && !!opts.projectTierReadOnly;
  const queryOnly = reflection && opts.globalTiersReadOnly && (!includeProject || projectReadOnly);
  const actions: readonly MemoryAction[] = queryOnly ? ['read', 'search'] : reflection ? REFLECTION_ACTIONS : ALL_ACTIONS;
  const summary = includeProject ? SCOPE_SUMMARY : USER_ONLY_SUMMARY;
  // The experience rule governs project writes: Commander and reflection read
  // it in the description; a named Agent that may write only project memory
  // reads it on the project scope; read-only callers do not need it.
  const projectWritableNamed = !!opts.globalTiersReadOnly && includeProject && !projectReadOnly;
  // A named Agent hands nothing back for user memory: Commander's reflection
  // collects what holds for every Agent from the conversation, and the Agent's
  // own reflection keeps conventions for its work (requester-confirmed
  // 2026-11-27). The sentence names the scope rule, so it replaces the
  // "Use intended scope, not write access." lead.
  const description = queryOnly ? 'Look up existing memory for evidence only. Read by id or search by query.'
    : reflection ? summary + LASTING_MEMORY + '. Batch allows adds and replacements only.'
    : opts.globalTiersReadOnly
    ? (opts.supportsCapabilityHandback ? '' : 'Use intended scope, not write access. ') + MEMORY_ADMISSION_RULE
      + (opts.supportsCapabilityHandback
        ? ' User memory is read-only: what the user tells you about themselves or how you should work is saved from this conversation later; do not hand it back or copy it into project memory.'
        : ' User writes belong to Commander: hand back those changes without substituting or duplicating them in another store.')
      + (projectReadOnly ? PROJECT_READONLY_NOTE : '')
    : summary + MEMORY_ADMISSION_RULE + ' ' + MEMORY_EXPERIENCE_RULE + (projectReadOnly ? PROJECT_READONLY_NOTE : '');
  const targetDescription = queryOnly ? 'User or a labelled project in this batch, read-only.' : (includeProject ? MEMORY_PROJECT_TARGET_DESCRIPTION : MEMORY_USER_TARGET_DESCRIPTION)
    + (opts.globalTiersReadOnly ? ' User allows read only.' : '')
    + (projectReadOnly ? ' Project is read-only.' : '')
    + (projectWritableNamed ? ' ' + MEMORY_EXPERIENCE_RULE : '')
    + (reflection && includeProject ? ' Project writes name project_id.' : '');
  const properties: Record<string, unknown> = {
    action: {
      type: 'string',
      enum: [...actions],
      description: queryOnly ? 'read: id; search: query.' : reflection
        ? 'add: content; replace: id or old_text, content; read: id; search: query; list: summaries and revision; batch: expected_revision, operations.'
        : MEMORY_ACTION_DESCRIPTION,
    },
    target: {
      type: 'string',
      enum: tiers,
      description: targetDescription,
    },
    content: {
      type: 'string',
      description: MEMORY_CONTENT_DESCRIPTION,
    },
    id: {
      type: 'string',
      description: MEMORY_ID_DESCRIPTION,
    },
    old_text: {
      type: 'string',
      description: reflection ? 'Existing entry for replace.' : 'Existing entry for replace/remove. Prefer the complete text; a substring must match exactly one entry.',
    },
    query: {
      type: 'string',
      description: MEMORY_QUERY_DESCRIPTION,
    },
  };
  if (queryOnly) {
    delete properties.content;
    delete properties.old_text;
  }
  if (reflection && includeProject) {
    properties.project_id = {
      type: 'string',
      enum: [...reflectionProjects],
      description: 'Project shown on the conversation; required for target project.',
    };
  }
  if (!queryOnly) {
    properties.expected_revision = {
      type: 'string',
      description: 'For batch: revision from a receipt for this target; stale rejects all edits.',
    };
    properties.operations = {
      type: 'array', minItems: 1, maxItems: 32,
      description: reflection
        ? 'Atomic edits. Replace each original at most once by id or complete text. The final state must fit.'
        : 'Atomic edits; final state must fit. replace/remove name one original entry once, by id or complete text. Adds append. Failure saves none.',
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: reflection ? ['add', 'replace'] : ['add', 'replace', 'remove'] },
          content: { type: 'string', description: 'Required for add/replace.' },
          id: { type: 'string', description: reflection ? 'Entry id for replace.' : 'Entry id for replace/remove.' },
          old_text: { type: 'string', description: 'Or the complete original entry.' },
        },
        required: ['action'],
      },
    };
  }
  return {
    name: 'cross_session_memory',
    description,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties,
      required: ['action'],
    },

    async execute(input: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
      const action = input.action as MemoryAction;
      const target = input.target === undefined ? defaultTier : input.target as MemoryTier;
      const content = typeof input.content === 'string' ? input.content : '';
      const oldText = typeof input.old_text === 'string' ? input.old_text : '';
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      const query = typeof input.query === 'string' ? input.query : '';
      const projectId = typeof input.project_id === 'string' ? input.project_id : '';

      if (!(actions as readonly string[]).includes(action)) {
        return inputError(`action must be one of: ${actions.map((a) => `"${a}"`).join(', ')}`, ['action'], 'invalid_value');
      }
      const allowedFields = MEMORY_ACTION_FIELDS[action];
      {
        const known = Object.keys(properties);
        const unrelated = Object.keys(input).filter((key) => !known.includes(key));
        if (unrelated.length) {
          return inputError(`fields not allowed for ${action}: ${unrelated.sort().join(', ')}`, unrelated, 'unsupported_field');
        }
      }

      if (action === 'add' && input.old_text != null && (typeof input.old_text !== 'string' || input.old_text.trim())) {
        return inputError('add cannot match old_text; use replace to change an existing entry', ['old_text'], 'conflict');
      }
      if ((action === 'replace' || action === 'remove') && id && oldText.trim()) {
        return inputError('give either id or old_text, not both', ['id', 'old_text'], 'conflict');
      }
      const ignoredFields = Object.keys(input).filter((key) => !allowedFields.has(key)).sort();

      if (!tiers.includes(target)) {
        return inputError(`target must be one of: ${tiers.map(t => `"${t}"`).join(', ')}`, ['target'], 'invalid_value');
      }

      const writing = action === 'add' || action === 'replace' || action === 'remove' || action === 'batch';
      if (writing && projectReadOnly && target === 'project') {
        return { content: JSON.stringify({ ok: false, error: 'project memory is read-only for you; only the commander can add/replace/remove project entries' }), isError: true };
      }

      if (writing && opts.globalTiersReadOnly && target === 'user') {
        // A named Agent hands nothing back for user memory: reflection saves
        // it from the conversation (requester-confirmed 2026-11-27).
        const error = opts.supportsCapabilityHandback
          ? 'user memory is read-only for you; what the user said is saved from this conversation later, so reply without handing it back'
          : 'user memory is read-only for you; only Commander may write it';
        return { content: JSON.stringify({ ok: false, error }), isError: true };
      }

      if (reflection && target === 'user' && input.project_id !== undefined) {
        return inputError('project_id requires target project', ['project_id'], 'conflict');
      }
      if (reflection && target === 'project') {
        if (!projectId) return inputError('"project_id" is required for target project', ['project_id'], 'required');
        if (!reflectionProjects.has(projectId)) {
          return inputError(`project_id must be one of: ${[...reflectionProjects].map((p) => `"${p}"`).join(', ')}`, ['project_id'], 'invalid_value');
        }
      }
      const boundProject = reflection && target === 'project' ? projectId : undefined;

      let result: MemoryHandlerResult;

      switch (action) {
        case 'batch':
          if (reflection) {
            if (typeof input.expected_revision !== 'string' || !/^[a-f0-9]{64}$/.test(input.expected_revision)) {
              return inputError('Use the revision from list for this target', ['expected_revision'], 'invalid_value');
            }
            const edits = input.operations;
            if (!Array.isArray(edits) || !edits.length || edits.length > 32
              || edits.some(op => op?.action !== 'add' && op?.action !== 'replace')) {
              return inputError('Review batches allow 1 to 32 adds or replacements', ['operations'], 'invalid_value');
            }
          }
          result = await (boundProject === undefined ? handler.batch(target, input.expected_revision, input.operations, _ctx.signal)
            : handler.batch(target, input.expected_revision, input.operations, _ctx.signal, boundProject));
          break;
        case 'add':
          if (!content.trim()) return inputError('"content" is required for add', ['content'], 'required');
          result = await (boundProject === undefined ? handler.add(target, content, _ctx.signal) : handler.add(target, content, _ctx.signal, boundProject));
          break;
        case 'replace':
          if (!id && !oldText.trim()) return inputError('"id" or "old_text" is required for replace', ['id', 'old_text'], 'required');
          if (!content.trim()) return inputError('"content" is required for replace', ['content'], 'required');
          result = await (boundProject === undefined ? handler.replace(target, id || oldText, content, _ctx.signal)
            : handler.replace(target, id || oldText, content, _ctx.signal, boundProject));
          break;
        case 'remove':
          if (!id && !oldText.trim()) return inputError('"id" or "old_text" is required for remove', ['id', 'old_text'], 'required');
          result = await handler.remove(target, id || oldText);
          break;
        case 'read':
          if (!id) return inputError('"id" is required for read', ['id'], 'required');
          result = boundProject === undefined ? handler.read(target, id) : handler.read(target, id, boundProject);
          break;
        case 'search':
          if (!query.trim()) return inputError('"query" is required for search', ['query'], 'required');
          result = boundProject === undefined ? handler.search(target, query) : handler.search(target, query, boundProject);
          break;
        case 'list':
          result = boundProject === undefined ? handler.list(target) : handler.list(target, boundProject);
          break;
        default:
          return inputError(`action must be one of: ${actions.map((a) => `"${a}"`).join(', ')}`, ['action'], 'invalid_value');
      }

      return {
        content: JSON.stringify({ ...result, ...(ignoredFields.length ? { ignored_fields: ignoredFields } : {}) }), isError: !result.ok,
        ...(result.ok && (action === 'add' || action === 'replace' || action === 'batch') && typeof result.changed === 'boolean'
          ? { observations: { stateMutation: {
              scope: target,
              version: result.revision && /^[a-f0-9]{64}$/.test(result.revision)
                ? result.revision : createHash('sha256').update(JSON.stringify(result.entry ?? null)).digest('hex'),
              changed: result.changed,
            } } } : {}),
      };
    },
  };
}
