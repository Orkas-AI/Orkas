/** Shared discovery parameters for native tools and all external CLI bridges. */
'use strict';

const { defaultNumericRange } = require('./tool-input-compat.cjs');

exports.description = 'Discover visible connectors and their action schemas. Omit unused optional fields rather than sending empty strings or null. With connector_id, small catalogs return all schemas; large catalogs return a bounded page. query searches visible action names, descriptions and argument names with BM25 (keywords, no embeddings); omit connector_id to search across connectors. tool_name expands one exact action schema before calling the connector.';
exports.callSuitability = 'Call only when the action description supports the requested operation. Matching argument types, similar names or shared record numbers do not establish suitability.';
exports.emptySearchGuidance = 'No keyword matches in the entire visible action catalog for this scope; pagination cannot find more matches for this query. This does not prove the capability is absent. Try provider-language action terms if not tried. If those also find no action whose description supports the request, stop and explain that no suitable action was found in the current visible scope. Do not call an unrelated action.';
exports.inputSchema = {
  type: 'object',
  properties: {
    connector_id: { type: 'string', minLength: 1, description: 'Non-blank exact visible connector id; required with tool_name. Omit for inventory or cross-connector search.' },
    tool_name: { type: 'string', minLength: 1, description: 'Non-blank exact action name for full schema expansion. Supply connector_id and tool_name only; omit query, limit and offset.' },
    query: { type: 'string', minLength: 1, maxLength: 1024, description: 'Search only; omit tool_name. Find capabilities using provider-language action/argument keywords, not record ids. Put connector ids in connector_id; business ids belong in call arguments. No semantic translation.' },
    limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Page size for search or browsing only: default 8 for search, 20 for browsing; omit with tool_name.' },
    offset: { type: 'integer', minimum: 0, description: 'Continuation offset from next_offset for search or browsing; default 0. Reuse the same query and connector_id; omit with tool_name.' },
  },
  additionalProperties: false,
};
exports.shape = z => Object.fromEntries(Object.entries(exports.inputSchema.properties).map(([key, field]) => {
  let value = field.type === 'string' ? z.string() : z.number().int().safe();
  if (field.minLength !== undefined) value = value.min(field.minLength);
  if (field.maxLength !== undefined) value = value.max(field.maxLength);
  if (field.minimum !== undefined) value = value.min(field.minimum);
  if (field.maximum !== undefined) value = value.max(field.maximum);
  return [key, (key === 'limit'
    ? value.optional().catch(context => {
      // Keep the operand until host validation: JSON drops undefined, losing
      // exact-schema conflicts and the search-versus-browse default choice.
      if (context.input === undefined) return undefined;
      if (defaultNumericRange(context.input, undefined, 1, 50) !== context.input) return context.input;
      // Zod 4 catch contexts carry a plain issue object with child-local paths.
      // Preserve the previous Error envelope, field name and integer wording
      // so MCP callers receive an actionable refusal before host discovery.
      throw new z.ZodError(context.error.issues.map(issue => ({
        ...issue,
        path: [key, ...issue.path],
        ...(issue.code === 'invalid_type' && issue.expected === 'int'
          ? { message: 'Expected integer, received float' } : {}),
      })));
    })
    : value.optional()).describe(field.description)];
}));
