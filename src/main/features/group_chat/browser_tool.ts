/**
 * Model contract for the shared, visible Browser tab in Task Details.
 *
 * The Electron/WebContentsView runtime remains in features/web_assist. This
 * module owns only the provider-visible schema, cross-field validation, and a
 * narrow callback boundary so Commander and in-process named Agents share the
 * same host-bound tool with external CLI Agents.
 */

import type { AgentTool, ToolResult } from '#core-agent';
import { z } from 'zod';
import { parameterErrorContent, zodParameterError, type ParameterIssue } from '../../../../bin/tool-parameter-errors.cjs';
const { schemaToJson } = require('../../../../bin/schema-to-json.cjs');
import { createLogger } from '../../logger';
import {
  withRetrievalBudget, DEFAULT_INLINE_RESULT_TOKENS, TOOL_RESULT_INLINE_LEDGER_STATE_KEY, type ToolResultInlineLedger,
} from '../../util/tool-result-cap';
import { browserTaskRunId, type BrowserTabRetention } from '../web_assist_lifecycle';

const log = createLogger('browser-tool');
const contract = require('../../../../bin/browser-tool-contract.cjs');
const schema = z.object(contract.shape(z)).strict();
const { $schema: _schemaVersion, ...inputSchema } = schemaToJson(schema);
type BrowserSnapshot = Exclude<NonNullable<ToolResult['observations']>['browserObservation'], 'reset' | undefined>;

export interface BrowserToolCallbacks {
  tabs: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  open: (input: { url: string; label?: string; retention?: BrowserTabRetention }) => Promise<Record<string, unknown>>;
  navigate: (input: {
    tabId?: string;
    action: 'goto' | 'back' | 'forward' | 'reload';
    url?: string;
  }) => Promise<Record<string, unknown>>;
  observe: (
    tabId?: string,
    scope?: 'full' | 'meta',
    window?: { textOffset?: number; frameId?: string; tokenBudget?: number },
    onCompleteSnapshot?: (snapshot: BrowserSnapshot) => void,
  ) => Promise<Record<string, unknown>>;
  /** pageId omitted means the tab's current read (see withModelPageId). */
  readValue: (input: { tabId?: string; pageId?: string; elementRef: string; textOffset: number; action?: 'read_value' | 'options'; optionOffset?: number }, signal?: AbortSignal) => Promise<Record<string, unknown>>;
  act: (input: {
    tabId?: string;
    pageId?: string;
    elementRef?: string;
    point?: number[];
    action: import('../web_assist_page').WebAssistPageAction;
    values?: string[];
    keys?: string;
    filePaths?: string[];
    text?: string;
    dragDeltaX?: number;
    dragDeltaY?: number;
    direction?: 'up' | 'down' | 'top' | 'bottom' | 'left' | 'right';
    /** Tokens the result may spend on the page read after a page-changing action. */
    observeBudget?: number;
  }, signal?: AbortSignal) => Promise<Record<string, unknown>>;
  /** Several acts on one read, in order; stops at the first failure. */
  actBatch?: (input: {
    tabId?: string;
    pageId?: string;
    steps: import('../web_assist').WebAssistBatchStep[];
    observeBudget?: number;
  }, signal?: AbortSignal) => Promise<Record<string, unknown>>;
  screenshot?: (input: { tabId?: string; frameId?: string; clip?: number[] }, signal?: AbortSignal) => Promise<ToolResult>;
  chooseFiles?: (directory: boolean, signal?: AbortSignal) => Promise<Record<string, unknown>>;
  wait: (input: {
    tabId?: string;
    condition: 'loaded' | 'text' | 'text_gone' | 'element_gone' | 'url' | 'idle';
    text?: string;
    /** element_gone: a ref from the current read; pageId omitted means that read. */
    elementRef?: string;
    pageId?: string;
    timeoutMs?: number;
  }, signal?: AbortSignal, onWaitBoundary?: () => void) => Promise<Record<string, unknown>>;
  close: (tabId: string) => Promise<Record<string, unknown>> | Record<string, unknown>;
  retain: (tabId: string, retention: 'deliverable' | 'handoff' | 'temporary') => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Page size for a tab (default the active one); kept until changed. */
  pageSize?: (tabId: string | undefined, size: string) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

/** Room for the page read after a page-changing act, read from this round's
 * inline ledger without reserving it; the act itself must always run. Below
 * a useful page the caller observes on its own (`page_id_expired`). */
const ACT_OBSERVE_MIN_TOKENS = 1_500;
const ACT_RESULT_MARGIN_TOKENS = 500;
function actObserveBudget(state: Record<string, unknown> | undefined): number {
  const ledger = state?.[TOOL_RESULT_INLINE_LEDGER_STATE_KEY] as ToolResultInlineLedger | undefined;
  const room = Math.min(DEFAULT_INLINE_RESULT_TOKENS, ledger?.perResultTokens ?? DEFAULT_INLINE_RESULT_TOKENS,
    ledger?.remainingTokens ?? DEFAULT_INLINE_RESULT_TOKENS) - ACT_RESULT_MARGIN_TOKENS;
  return room >= ACT_OBSERVE_MIN_TOKENS ? Math.floor(room) : 0;
}

function output(data: Record<string, unknown>, browserObservation?: BrowserSnapshot | 'reset'): ToolResult {
  return {
    content: JSON.stringify(data),
    ...(data.ok === false ? { isError: true as const } : {}),
    ...(browserObservation ? { observations: { browserObservation } } : {}),
  };
}

function error(message: string): { content: string; isError: true } {
  return output({ ok: false, error: message }) as { content: string; isError: true };
}

/** Final parameter rejection in the shared receipt. `ok`/`error` keep existing
 *  readers; each issue names the field and the operation that supplies it. */
function invalid(message: string, issues: Array<Omit<ParameterIssue, 'reason'> & { reason?: string }>): { content: string; isError: true } {
  return {
    content: parameterErrorContent(message, issues.map(issue => ({ reason: 'required', ...issue })), 'E_BAD_INPUT', { ok: false, error: message }),
    isError: true,
  };
}

const FROM_OBSERVE = 'from the latest observe';
const FROM_SCREENSHOT = 'from the latest screenshot';
const POINTER_ACTIONS = new Set(['click', 'hover', 'double_click', 'right_click', 'drag']);

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** The contract names the main frame as the default, so `main` selects it.
 *  Chromium frame ids are opaque hex tokens and never equal this name. */
function frameSelector(value: unknown): { frameId?: string } {
  const id = value === undefined || value === null ? '' : String(value).trim();
  return id && id.toLowerCase() !== 'main' ? { frameId: id } : {};
}

const OPERATIONS = new Set(['tabs', 'open', 'navigate', 'observe', 'read_value', 'options', 'screenshot', 'choose_files', 'act', 'wait', 'close', 'retain']);
const NAVIGATION_ACTIONS = new Set(['goto', 'back', 'forward', 'reload']);
const PAGE_ACTIONS = new Set(['click', 'fill', 'select', 'check', 'uncheck', 'scroll', 'drag', 'upload', 'press', 'hover', 'double_click', 'right_click']);
/** Batch steps: element or page-level actions; upload, drag and point stay single acts. */
const BATCH_ACTIONS = new Set(['click', 'fill', 'select', 'check', 'uncheck', 'press', 'hover', 'double_click', 'right_click', 'scroll']);
/** Fields a batch carries per step instead of at the top level. */
const SINGLE_ACT_FIELDS = ['page_action', 'element_ref', 'point', 'text', 'values', 'keys', 'direction', 'file_paths', 'drag_delta_x', 'drag_delta_y'] as const;
const DIRECTIONS = new Set(['up', 'down', 'top', 'bottom', 'left', 'right']);
const OBSERVE_SCOPES = new Set(['full', 'meta']);
const WAIT_CONDITIONS = new Set(['loaded', 'text', 'text_gone', 'element_gone', 'url', 'idle']);

export function buildBrowserTool(callbacks: BrowserToolCallbacks): AgentTool {
  return {
    name: 'inner_browser',
    description: contract.description,
    inputSchema: inputSchema as AgentTool['inputSchema'],
    async execute(input, context) {
      const parsed = schema.safeParse(input);
      if (!parsed.success) {
        const message = parsed.error.issues.map(issue => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ');
        return { content: JSON.stringify({ ok: false, error: message, ...JSON.parse(zodParameterError(parsed.error.issues)) }), isError: true };
      }
      input = parsed.data;
      const operation = String(input.operation || '').trim();
      if (!OPERATIONS.has(operation)) return invalid('unsupported browser operation', [{ field: 'operation', reason: 'invalid_value', expected: [...OPERATIONS].join(', ') }]);
      const tabId = optionalString(input.tab_id);
      if (tabId && !/^[0-9a-f]{12}$/u.test(tabId)) return invalid('`tab_id` is invalid', [{ field: 'tab_id', reason: 'invalid_value', expected: 'tab_id from tabs or open.' }]);
      const viewport = typeof input.viewport === 'string' ? input.viewport : undefined;
      // Applied before navigate, observe and screenshot read or load the page;
      // `open` applies it to the tab it creates.
      const applyViewport = async (target: string | undefined): Promise<ToolResult | null> => {
        if (!viewport) return null;
        if (!callbacks.pageSize) return error('Page size is unavailable');
        const applied = await callbacks.pageSize(target, viewport);
        return applied?.ok === false ? output(applied) : null;
      };
      try {
        if (operation === 'tabs') return output(await callbacks.tabs());
        if (operation === 'open') {
          const url = optionalString(input.url);
          if (!url) return invalid('`url` is required for open', [{ field: 'url', expected: 'Credential-free HTTP(S) URL to open.' }]);
          const label = optionalString(input.label);
          if (label && label.length > 120) return invalid('`label` must be at most 120 characters', [{ field: 'label', reason: 'too_big', expected: 'At most 120 characters.' }]);
          const opened = await callbacks.open({ url, ...(label ? { label } : {}),
            ...(input.retention ? { retention: input.retention as BrowserTabRetention } : {}),
          });
          // The tab is open either way; a size failure must not hide its id.
          if (viewport && opened?.ok !== false && typeof opened?.active_tab_id === 'string') {
            const applied = callbacks.pageSize
              ? await callbacks.pageSize(opened.active_tab_id, viewport)
              : { ok: false, error: 'Page size is unavailable' };
            if (applied?.ok === false) {
              return output({ ...opened, page_size_error: { ...(applied.code ? { code: applied.code } : {}), error: applied.error } }, 'reset');
            }
          }
          return output(opened, 'reset');
        }
        if (operation === 'navigate') {
          const navigation = String(input.navigation || '').trim();
          if (!NAVIGATION_ACTIONS.has(navigation)) {
            return invalid('`navigation` is required for navigate', [{ field: 'navigation', expected: 'goto (with url), back, forward or reload.' }]);
          }
          const url = optionalString(input.url);
          if (navigation === 'goto' && !url) {
            return invalid('`url` is required for navigate goto', [{ field: 'url', expected: 'Credential-free HTTP(S) URL for navigation=goto; back, forward and reload take no url.' }]);
          }
          const refused = await applyViewport(tabId);
          if (refused) return refused;
          return output(await callbacks.navigate({
            ...(tabId ? { tabId } : {}),
            action: navigation as 'goto' | 'back' | 'forward' | 'reload',
            ...(url ? { url } : {}),
          }), navigation === 'reload' ? undefined : 'reset');
        }
        if (operation === 'screenshot') {
          if (!callbacks.screenshot) return error('Screenshots are unavailable');
          const refused = await applyViewport(tabId);
          if (refused) return refused;
          return callbacks.screenshot({ ...(tabId ? { tabId } : {}), ...frameSelector(input.frame_id), ...(input.clip ? { clip: input.clip as number[] } : {}) }, context?.signal);
        }
        if (operation === 'choose_files') {
          if (!callbacks.chooseFiles) return error('File selection is unavailable');
          return output(await callbacks.chooseFiles(input.directory === true, context?.signal), 'reset');
        }
        if (operation === 'observe') {
          const scope = optionalString(input.scope) || 'full';
          if (!OBSERVE_SCOPES.has(scope)) return invalid('`scope` must be full or meta', [{ field: 'scope', reason: 'invalid_value', expected: 'full or meta.' }]);
          const refused = await applyViewport(tabId);
          if (refused) return refused;
          const offsets: { textOffset?: number; frameId?: string; tokenBudget?: number } = {
            ...frameSelector(input.frame_id),
            // A full page is sized like a read_files page so it stays inline
            // with its element refs instead of spilling to a preview.
          };
          if (input.text_offset !== undefined) {
            const parsed = Number(input.text_offset);
            if (!Number.isInteger(parsed) || parsed < 0) {
              return invalid('`text_offset` must be a non-negative integer', [{ field: 'text_offset', reason: 'invalid_value', expected: 'A non-negative integer.' }]);
            }
            offsets.textOffset = parsed;
          }
          if (scope === 'full') {
            return await withRetrievalBudget({ ...context, state: context?.state ?? {} }, async (_ctx, budget) => {
              let snapshot: BrowserSnapshot | 'reset' = 'reset';
              const data = await callbacks.observe(tabId, 'full', { ...offsets, tokenBudget: budget }, evidence => { snapshot = evidence; });
              return output(data, snapshot);
            });
          }
          return output(await callbacks.observe(tabId, 'meta', offsets));
        }
        if (operation === 'read_value' || operation === 'options') {
          const pageId = optionalString(input.page_id);
          const elementRef = optionalString(input.element_ref);
          if (!elementRef) {
            return invalid('`element_ref` is required for ' + operation, [
              { field: 'element_ref', expected: `element_ref ${FROM_OBSERVE} is required for ${operation}.` },
            ]);
          }
          if (pageId && pageId.length > 64) return invalid('`page_id` must be at most 64 characters', [{ field: 'page_id', reason: 'too_big', expected: `page_id ${FROM_OBSERVE}.` }]);
          return output(await callbacks.readValue({ ...(tabId ? { tabId } : {}), ...(pageId ? { pageId } : {}), elementRef,
            textOffset: input.text_offset === undefined ? 0 : Number(input.text_offset), ...(operation === 'options' ? { action: 'options' as const, optionOffset: Number(input.option_offset || 0) } : {}) }, context?.signal));
        }
        if (operation === 'act' && Array.isArray(input.steps)) {
          const pageId = optionalString(input.page_id);
          if (pageId && pageId.length > 64) return invalid('`page_id` must be at most 64 characters', [{ field: 'page_id', reason: 'too_big', expected: `page_id ${FROM_OBSERVE}.` }]);
          const mixed = SINGLE_ACT_FIELDS.filter(field => input[field] !== undefined);
          if (mixed.length) {
            return invalid('steps replaces page_action, element_ref and their values', mixed.map(field => ({ field, reason: 'conflict',
              expected: 'Put each action and its values inside steps, or act without steps.' })));
          }
          if (!callbacks.actBatch) return error('Batch actions are unavailable');
          const steps: import('../web_assist').WebAssistBatchStep[] = [];
          for (const [index, raw] of (input.steps as Array<Record<string, unknown>>).entries()) {
            const at = (field: string) => `steps[${index}].${field}`;
            const action = String(raw.page_action || '').trim();
            if (!BATCH_ACTIONS.has(action)) {
              return invalid(`\`${at('page_action')}\` is not a batch action`, [{ field: at('page_action'), reason: 'invalid_value',
                expected: `${[...BATCH_ACTIONS].join(', ')}; upload, drag and point are single acts.` }]);
            }
            const elementRef = optionalString(raw.element_ref);
            if (elementRef && !/^e[1-9][0-9]*$/u.test(elementRef)) return invalid(`\`${at('element_ref')}\` is invalid`, [{ field: at('element_ref'), reason: 'invalid_value', expected: `element_ref ${FROM_OBSERVE}.` }]);
            if (!['scroll', 'press'].includes(action) && !elementRef) return invalid(`\`${at('element_ref')}\` is required`, [{ field: at('element_ref'), expected: `element_ref ${FROM_OBSERVE}.` }]);
            const values = raw.values;
            if (values !== undefined && (!Array.isArray(values) || !values.length || values.some(value => typeof value !== 'string'))) {
              return invalid(`\`${at('values')}\` must be a non-empty list of option values`, [{ field: at('values'), reason: 'invalid_value', expected: 'Exact option values from options.' }]);
            }
            if ((action === 'fill' || (action === 'select' && values === undefined)) && typeof raw.text !== 'string') {
              return invalid(`\`${at('text')}\` is required for ${action}`, [{ field: at('text'),
                expected: action === 'fill' ? 'Text to enter.' : 'Option text, or values for exact option values.' }]);
            }
            if (typeof raw.text === 'string' && raw.text.length > contract.MAX_PAGE_ACTION_TEXT_LENGTH) {
              return invalid(`\`${at('text')}\` must be at most ${contract.MAX_PAGE_ACTION_TEXT_LENGTH} characters`, [{ field: at('text'), reason: 'too_big',
                expected: `At most ${contract.MAX_PAGE_ACTION_TEXT_LENGTH} characters.` }]);
            }
            if (action === 'press' && (typeof raw.keys !== 'string' || !raw.keys || raw.keys.length > 128)) {
              return invalid(`\`${at('keys')}\` is required for press`, [{ field: at('keys'), expected: 'Key or chord, e.g. Enter or Control+a.' }]);
            }
            const direction = optionalString(raw.direction);
            if (direction && !DIRECTIONS.has(direction)) return invalid(`\`${at('direction')}\` is unsupported`, [{ field: at('direction'), reason: 'invalid_value', expected: `${[...DIRECTIONS].join(', ')}.` }]);
            steps.push({
              action,
              ...(elementRef ? { elementRef } : {}),
              ...(typeof raw.text === 'string' ? { text: raw.text } : {}),
              ...(Array.isArray(values) ? { values: values as string[] } : {}),
              ...(action === 'press' ? { keys: raw.keys as string } : {}),
              ...(direction ? { direction: direction as 'up' | 'down' | 'top' | 'bottom' | 'left' | 'right' } : {}),
            });
          }
          return output(await callbacks.actBatch({
            ...(tabId ? { tabId } : {}),
            ...(pageId ? { pageId } : {}),
            steps,
            observeBudget: actObserveBudget(context?.state),
          }, context?.signal), 'reset');
        }
        if (operation === 'act') {
          const pageId = optionalString(input.page_id);
          const pageAction = String(input.page_action || '').trim();
          // An omitted page_id means the tab's current read; the host refuses
          // it when there is none (observe_required / screenshot_required).
          if (pageId && pageId.length > 64) return invalid('`page_id` must be at most 64 characters', [{ field: 'page_id', reason: 'too_big',
            expected: input.point ? `page_id ${FROM_SCREENSHOT} (point input).` : `page_id ${FROM_OBSERVE}.` }]);
          if (!PAGE_ACTIONS.has(pageAction)) return invalid('`page_action` is required for act', [{ field: 'page_action', expected: `${[...PAGE_ACTIONS].join(', ')}.` }]);
          const elementRef = optionalString(input.element_ref);
          if (input.point && (elementRef || !POINTER_ACTIONS.has(pageAction))) {
            return invalid('point replaces element_ref only for click/hover/double_click/right_click/drag', [{ field: 'point', reason: 'conflict',
              expected: 'point without element_ref, only for click, hover, double_click, right_click or drag.' }]);
          }
          if (!['scroll', 'press'].includes(pageAction) && !elementRef && !input.point) {
            return invalid('`element_ref` is required for this page action', [{ field: 'element_ref',
              expected: POINTER_ACTIONS.has(pageAction)
                ? `element_ref ${FROM_OBSERVE}, or point ${FROM_SCREENSHOT}.` : `element_ref ${FROM_OBSERVE}.` }]);
          }
          if (elementRef && !/^e[1-9][0-9]*$/u.test(elementRef)) return invalid('`element_ref` is invalid', [{ field: 'element_ref', reason: 'invalid_value', expected: `element_ref ${FROM_OBSERVE}.` }]);
          if ((pageAction === 'fill' || (pageAction === 'select' && !Array.isArray(input.values))) && typeof input.text !== 'string') {
            return invalid(`\`text\` is required for ${pageAction}`, [{ field: 'text',
              expected: pageAction === 'fill' ? 'Text to enter.' : 'Option text, or values for exact option values.' }]);
          }
          if (pageAction === 'press' && typeof input.keys !== 'string') return invalid('`keys` is required for press', [{ field: 'keys', expected: 'Key or chord, e.g. Enter or Control+a.' }]);
          if (pageAction === 'upload' && !Array.isArray(input.file_paths)) {
            return invalid('`file_paths` is required for upload', [{ field: 'file_paths', expected: 'Authorized absolute file or folder paths from the task workspace or attachments.' }]);
          }
          if (typeof input.text === 'string' && input.text.length > contract.MAX_PAGE_ACTION_TEXT_LENGTH) {
            return invalid(`\`text\` must be at most ${contract.MAX_PAGE_ACTION_TEXT_LENGTH} characters`, [{ field: 'text', reason: 'too_big',
              expected: `At most ${contract.MAX_PAGE_ACTION_TEXT_LENGTH} characters.` }]);
          }
          if (pageAction === 'drag' && (typeof input.drag_delta_x !== 'number' || typeof input.drag_delta_y !== 'number'
              || (input.drag_delta_x === 0 && input.drag_delta_y === 0))) {
            const movement = 'Both drag_delta_x and drag_delta_y, with nonzero total movement.';
            return invalid('drag requires nonzero movement and both drag_delta_x and drag_delta_y', [
              { field: 'drag_delta_x', expected: movement }, { field: 'drag_delta_y', expected: movement },
            ]);
          }
          const direction = optionalString(input.direction);
          if (direction && !DIRECTIONS.has(direction)) return invalid('unsupported scroll direction', [{ field: 'direction', reason: 'invalid_value', expected: `${[...DIRECTIONS].join(', ')}.` }]);
          return output(await callbacks.act({
            ...(tabId ? { tabId } : {}),
            ...(pageId ? { pageId } : {}),
            ...(elementRef ? { elementRef } : {}),
            ...(input.point ? { point: input.point as number[] } : {}),
            ...(pageAction === 'drag' ? { dragDeltaX: Number(input.drag_delta_x), dragDeltaY: Number(input.drag_delta_y) } : {}),
            action: pageAction as import('../web_assist_page').WebAssistPageAction,
            ...(Array.isArray(input.values) ? { values: input.values as string[] } : {}),
            ...(typeof input.keys === 'string' ? { keys: input.keys } : {}),
            ...(pageAction === 'upload' ? { filePaths: input.file_paths as string[] } : {}),
            ...(typeof input.text === 'string' ? { text: input.text } : {}),
            ...(direction ? { direction: direction as 'up' | 'down' | 'top' | 'bottom' | 'left' | 'right' } : {}),
            observeBudget: actObserveBudget(context?.state),
          }, context?.signal), 'reset');
        }
        if (operation === 'wait') {
          const condition = String(input.wait_condition || 'loaded').trim();
          if (!WAIT_CONDITIONS.has(condition)) return invalid('unsupported wait condition', [{ field: 'wait_condition', reason: 'invalid_value', expected: `${[...WAIT_CONDITIONS].join(', ')}.` }]);
          const text = optionalString(input.text);
          const takesText = condition === 'text' || condition === 'text_gone' || condition === 'url';
          if (takesText && !text) return invalid(`\`text\` is required for wait ${condition}`, [{ field: 'text',
            expected: condition === 'url' ? 'Part of the address to wait for, at most 240 characters.' : 'Text to wait for, at most 240 characters.' }]);
          if (takesText && text!.length > 240) return invalid('wait `text` must be at most 240 characters', [{ field: 'text', reason: 'too_big', expected: 'At most 240 characters.' }]);
          const elementRef = optionalString(input.element_ref);
          if (condition === 'element_gone' && !elementRef) {
            return invalid('`element_ref` is required for wait element_gone', [{ field: 'element_ref', expected: `element_ref ${FROM_OBSERVE}.` }]);
          }
          if (elementRef && !/^e[1-9][0-9]*$/u.test(elementRef)) return invalid('`element_ref` is invalid', [{ field: 'element_ref', reason: 'invalid_value', expected: `element_ref ${FROM_OBSERVE}.` }]);
          const pageId = optionalString(input.page_id);
          if (pageId && pageId.length > 64) return invalid('`page_id` must be at most 64 characters', [{ field: 'page_id', reason: 'too_big', expected: `page_id ${FROM_OBSERVE}.` }]);
          const timeout = input.timeout_ms === undefined ? undefined : Number(input.timeout_ms);
          if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 250 || timeout > 15_000)) {
            return invalid('`timeout_ms` must be an integer from 250 to 15000', [{ field: 'timeout_ms', reason: 'invalid_value', expected: 'An integer from 250 to 15000.' }]);
          }
          // Any condition but loaded waits for the page to change.
          let reset = condition !== 'loaded';
          const data = await callbacks.wait({
            ...(tabId ? { tabId } : {}),
            condition: condition as 'loaded' | 'text' | 'text_gone' | 'element_gone' | 'url' | 'idle',
            ...(takesText && text ? { text } : {}),
            ...(condition === 'element_gone' ? { elementRef, ...(pageId ? { pageId } : {}) } : {}),
            ...(timeout !== undefined ? { timeoutMs: timeout } : {}),
          }, context?.signal, () => { reset = true; });
          return output(data, reset ? 'reset' : undefined);
        }
        if (!tabId) return invalid(`\`tab_id\` is required for ${operation}`, [{ field: 'tab_id', expected: 'tab_id from tabs or open.' }]);
        if (operation === 'retain') {
          if (input.retention !== 'deliverable' && input.retention !== 'handoff' && input.retention !== 'temporary') {
            return invalid('`retention` must be deliverable, handoff or temporary', [{ field: 'retention', expected: 'deliverable, handoff or temporary.' }]);
          }
          return output(await callbacks.retain(tabId, input.retention), input.retention === 'handoff' ? 'reset' : undefined);
        }
        return output(await callbacks.close(tabId), 'reset');
      } catch {
        log.warn('browser operation failed', { operation });
        return error('The task browser operation failed');
      }
    },
  };
}

export function buildConversationBrowserTool(uid: string, cid: string, isActive: () => boolean = () => true): AgentTool {
  const runId = browserTaskRunId(uid, cid);
  const ended = () => !isActive() || !runId || browserTaskRunId(uid, cid) !== runId;
  async function withBrowser(
    run: (web: typeof import('../web_assist')) => Record<string, unknown> | Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const endedResult = { ok: false, code: 'task_run_ended', error: 'This browser task turn has ended.' };
    if (ended()) return endedResult;
    const web = await import('../web_assist');
    if (ended()) return endedResult;
    return run(web);
  }
  return buildBrowserTool({
    tabs: () => withBrowser(web => web.listModelWebAssistTabs(uid, cid)),
    open: input => withBrowser(web => web.openModelWebAssist(uid, cid, input)),
    navigate: input => withBrowser(web => web.navigateModelWebAssist(uid, cid, input)),
    observe: (tabId, scope, window, onCompleteSnapshot) =>
      withBrowser(web => web.observeModelWebAssist(uid, cid, tabId, scope, window, onCompleteSnapshot)),
    screenshot: async (input, signal) => {
      const endedResult = { ok: false, code: 'task_run_ended', error: 'This browser task turn has ended.' };
      if (ended()) return output(endedResult);
      const web = await import('../web_assist');
      if (ended()) return output(endedResult);
      return web.screenshotModelWebAssist(uid, cid, input, { signal, isActive: () => !ended() });
    },
    chooseFiles: (directory, signal) => withBrowser(web => web.chooseModelWebAssistFiles(uid, cid, directory, { signal, isActive: () => !ended() })),
    readValue: (input, signal) => withBrowser(web => web.readModelWebAssistValue(uid, cid, input, {
      signal, isActive: () => !ended(),
    })),
    act: (input, signal) => withBrowser(web => web.actOnModelWebAssist(uid, cid, input, {
      signal, isActive: () => !ended(),
    })),
    actBatch: (input, signal) => withBrowser(web => web.actBatchOnModelWebAssist(uid, cid, input, {
      signal, isActive: () => !ended(),
    })),
    wait: (input, signal, onWaitBoundary) => withBrowser(web => web.waitForModelWebAssist(uid, cid, input, {
      signal, isActive: () => !ended(),
    }, onWaitBoundary)),
    close: tabId => withBrowser(web => web.closeModelWebAssistTab(uid, cid, tabId)),
    retain: (tabId, retention) => withBrowser(web => web.retainModelWebAssistTab(uid, cid, tabId, retention)),
    pageSize: (tabId, size) => withBrowser(web => web.setModelWebAssistPageSize(uid, cid, tabId, size)),
  });
}
