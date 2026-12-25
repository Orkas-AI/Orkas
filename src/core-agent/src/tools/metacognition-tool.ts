/**
 * Metacognition tool for background reflection.
 *
 * Exposes `metacognition`, which replaces this agent's experience note
 * (EXPERIENCE.md) as a whole. The note is already in the reflection prompt,
 * so there is no read action (2026-11-26: the two notes became one and the
 * `target` selector was removed).
 *
 * Follows the same handler-injection pattern as `memory-tool.ts` —
 * core-agent never touches business-layer files directly.
 */

import type { AgentTool, ToolContext, ToolResult } from "./base.js";
import { parameterError } from '../../../../bin/tool-parameter-errors.cjs';

function inputError(message: string, fields: string[], reason = 'invalid_arguments'): ToolResult {
  return parameterError(message, fields, reason, { ok: false, error: message });
}

/** Handler interface implemented by the features layer. */
type WriteReceipt = {
  ok: boolean; error?: string;
  usage: { current: number; limit: number };
};

export interface MetacognitionToolHandler {
  write(content: string, signal?: AbortSignal): WriteReceipt | Promise<WriteReceipt>;
}

export const METACOGNITION_DESCRIPTION =
  "Replace this agent's experience note (methods, tool pitfalls, limits) with the complete updated note.";

/** Fields of the two-note tool, kept only to reject them. */
const RETIRED_FIELDS = ['action', 'target'] as const;

export function createMetacognitionTool(
  handler: MetacognitionToolHandler,
  limit?: number,
): AgentTool {
  return {
    name: 'metacognition',
    description: METACOGNITION_DESCRIPTION,
    compatibilityInputFields: RETIRED_FIELDS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        content: {
          type: 'string',
          description: 'Complete replacement, a living summary rather than a log'
            + (limit ? `; at most ${limit.toLocaleString('en-US')} characters.` : '.'),
        },
      },
      required: ['content'],
    },

    async execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      const retired = RETIRED_FIELDS.filter((key) => Object.hasOwn(input, key));
      if (retired.length) {
        return inputError(
          `${retired.join(' and ')} ${retired.length > 1 ? 'were' : 'was'} removed: this agent has one experience note; send only content`,
          [...retired], 'unsupported_field',
        );
      }
      const unknownFields = Object.keys(input).filter((key) => key !== 'content').sort();
      if (unknownFields.length) {
        return inputError(`unknown fields: ${unknownFields.join(', ')}`, unknownFields, 'unsupported_field');
      }
      const content = typeof input.content === 'string' ? input.content : '';
      if (!content.trim()) return inputError('"content" is required', ['content'], 'required');
      const result = await (ctx.signal ? handler.write(content, ctx.signal) : handler.write(content));
      return {
        content: JSON.stringify({ ok: result.ok, ...(result.error ? { error: result.error } : {}), usage: result.usage }),
        isError: !result.ok,
      };
    },
  };
}
