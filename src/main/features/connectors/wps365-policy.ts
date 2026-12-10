import type { ConnectorActionPolicy } from './types';

export const WPS365_EXPORT_FORMATS = ['docx', 'pdf', 'json'];

// Exact tool identifiers from wps365-cli 0.3.6 mcp tools --json. Each endpoint
// must also declare delegated authorization in the official OpenAPI contract.
const read = [
  'user_me', 'user_get', 'user_search', 'user_dept_list',
  'calendar_list', 'calendar_get', 'calendar_event_list', 'calendar_event_get', 'calendar_event_search',
  'calendar_event_instance_list', 'calendar_event_instance_get', 'calendar_event_attendee_list',
  'calendar_event_room_list', 'calendar_free_busy_list', 'calendar_primary_batch_get',
  'im_chat_list', 'im_unread_chat_count',
  'mail_mailbox_list', 'mail_mailbox_folder_list', 'mail_mailbox_subfolder_list', 'mail_message_list',
  'mail_message_get', 'mail_message_search',
  'drive_list', 'drive_get', 'drive_file_list', 'drive_file_get', 'drive_file_content_get',
  'drive_file_download', 'drive_file_path_get', 'drive_file_search', 'drive_recent_file_list', 'drive_starred_file_list',
  'drive_frequent_file_list', 'drive_file_version_list', 'drive_file_version_get', 'drive_doclib_list', 'drive_doclib_get',
  'dbsheet_schema_get', 'dbsheet_record_list', 'dbsheet_record_page_list', 'dbsheet_record_get', 'dbsheet_record_search',
  'meeting_list', 'meeting_get', 'meeting_participant_list', 'meeting_minute_list', 'meeting_minute_summary_get',
  'meeting_minute_transcript_get', 'meeting_recording_list', 'meeting_recording_summary_get', 'meeting_recording_transcript_get',
  'airpage_get', 'airpage_block_get', 'airpage_export_get', 'airsheet_worksheet_list', 'airsheet_data_get', 'airsheet_data_find',
];
const write = [
  'calendar_create', 'calendar_update', 'calendar_subscribe', 'calendar_unsubscribe', 'calendar_event_minutes_create',
  'mail_draft_create', 'drive_create', 'drive_file_create', 'drive_file_rename',
  'dbsheet_sheet_create', 'dbsheet_sheet_update', 'dbsheet_field_create', 'dbsheet_field_update',
  'dbsheet_record_create', 'dbsheet_record_update', 'airpage_create', 'airpage_block_create',
  'airpage_block_update', 'airpage_export_create', 'airsheet_file_create', 'airsheet_worksheet_create',
  'airsheet_data_update', 'airsheet_row_create',
];
const highImpact = [
  'calendar_event_create', 'calendar_event_update', 'calendar_event_respond', 'calendar_event_room_add',
  'calendar_event_room_remove', 'calendar_event_attendee_add', 'calendar_event_attendee_remove',
  'im_chat_member_add', 'im_chat_member_remove',
  'im_chat_message_reply', 'mail_draft_send', 'drive_file_batch_copy', 'drive_file_batch_move',
  'drive_link_open', 'drive_link_close',
  'meeting_set_host', 'meeting_participant_invite',
];
const destructive = [
  'calendar_delete', 'calendar_event_delete', 'drive_file_delete',
  'dbsheet_sheet_delete', 'dbsheet_field_delete', 'dbsheet_record_delete', 'meeting_end',
  'airpage_block_delete', 'airpage_import_create', 'airsheet_data_delete',
];

const policies: Array<[string[], ConnectorActionPolicy]> = [
  [read, { risk: 'R', confirmation: 'none', max_batch_size: 100 }],
  [write, { risk: 'W', confirmation: 'preview', max_batch_size: 25 }],
  [highImpact, { risk: 'H', confirmation: 'fresh', max_batch_size: 10, sensitive_operation: 'external_or_workflow_change' }],
  [destructive, { risk: 'D', confirmation: 'destructive', max_batch_size: 10, sensitive_operation: 'destructive' }],
];

export const WPS365_TOOL_POLICIES = Object.fromEntries(policies.flatMap(([names, policy]) =>
  names.map(name => [name, policy])));

export function wps365McpSchema(schema: Record<string, unknown>, name?: string): Record<string, unknown> | undefined {
  const { properties } = schema;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return undefined;
  const { token_type: identity, ...businessFields } = properties as Record<string, unknown>;
  if (!identity || typeof identity !== 'object' || !('enum' in identity)
    || !Array.isArray(identity.enum) || !identity.enum.includes('delegated')) return undefined;
  const hostFields = ['token_type'];
  if (name === 'airpage_export_get' || name === 'airpage_export_create') {
    if (businessFields.format && typeof businessFields.format === 'object') {
      businessFields.format = { ...businessFields.format, enum: WPS365_EXPORT_FORMATS };
    }
    delete businessFields['internal-link'];
    hostFields.push('internal-link');
  }
  const required = Array.isArray(schema.required) ? schema.required.filter(field => !hostFields.includes(field)) : undefined;
  return { ...schema, properties: businessFields, ...(required ? { required } : {}) };
}

export function wps365McpArguments(args: Record<string, unknown>): Record<string, unknown> {
  if (Object.hasOwn(args, 'token_type') && args.token_type !== 'delegated') {
    throw new Error('wps365_requires_delegated_identity');
  }
  return { ...args, token_type: 'delegated' };
}
