import type { ToolSchema } from './types';

const CREATE = new Set(['campaign_create', 'adgroup_create', 'ad_create']);
const TARGETING = [
  'location_ids', 'zipcode_ids', 'languages', 'gender', 'age_groups', 'audience_ids', 'excluded_audience_ids',
  'interest_category_ids', 'interest_keyword_ids', 'purchase_intention_keyword_ids', 'smart_audience_enabled',
  'smart_interest_behavior_enabled', 'operating_systems', 'device_model_ids', 'network_types', 'carrier_ids',
];
const CREATIVE = [
  'ad_name', 'ad_text', 'ad_texts', 'image_ids', 'video_id', 'music_id', 'tiktok_item_id',
];
const PAUSED = 'DISABLE';

export function isTikTokAdsWrite(name: string): boolean {
  return CREATE.has(name) || name === 'ad_update' || name === 'adgroup_update';
}

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : undefined;
}

function structuralSchema(value: unknown, root: JsonRecord): JsonRecord | undefined {
  const schema = record(value);
  if (!schema || !Object.hasOwn(schema, '$ref')) return schema;
  const ref = schema.$ref;
  const match = typeof ref === 'string' && /^#\/(\$defs|definitions)\/([^/]+)$/.exec(ref);
  if (!match) return;
  const definitions = record(root[match[1]]);
  const name = match[2].replace(/~1/g, '/').replace(/~0/g, '~');
  if (!definitions || !Object.hasOwn(definitions, name)) return;
  const target = record(definitions[name]);
  if (!target || Object.hasOwn(target, '$ref')) return;
  const { $ref: _ref, ...overrides } = schema;
  return { ...target, ...overrides };
}

function fixed(schema: unknown, value: string | boolean, root: JsonRecord): JsonRecord | undefined {
  const field = structuralSchema(schema, root);
  if (!field || (field.type !== typeof value && (field.type !== undefined || !Array.isArray(field.enum)))
    || (Array.isArray(field.enum) && !field.enum.includes(value))
    || (Object.hasOwn(field, 'const') && field.const !== value)) return;
  return { type: typeof value, enum: [value], default: value };
}

function select(source: JsonRecord, names: string[]): JsonRecord {
  return Object.fromEntries(names.filter(name => Object.hasOwn(source, name)).map(name => [name, source[name]]));
}

function objectSchema(schema: JsonRecord, properties: JsonRecord, required: string[]): JsonRecord | undefined {
  const providerRequired = schema.required ?? [];
  if (!Array.isArray(providerRequired)
    || providerRequired.some(key => typeof key !== 'string' || !Object.hasOwn(properties, key))) return;
  return { ...schema, type: 'object', properties, required: [...new Set([...providerRequired, ...required])],
    additionalProperties: false };
}

/** Only publish writes for vendor contracts that can express the reviewed request. */
export function projectTikTokAdsWrite(tool: ToolSchema): ToolSchema | undefined {
  if (!isTikTokAdsWrite(tool.name)) return tool;
  const schema = tool.input_schema;
  const source = record(schema?.properties);
  const name = tool.name;
  const parent = name === 'adgroup_create' ? ['campaign_id']
    : ['ad_create', 'ad_update', 'adgroup_update'].includes(name) ? ['adgroup_id'] : [];
  const ids = ['advertiser_id', ...parent];
  if (!source || ids.some(key => !record(source[key]))) return;

  let props = { ...source };
  let description = 'Create a disabled advertising draft.';
  if (name === 'adgroup_update') {
    props = select(source, [...ids, ...TARGETING]);
    if (Object.keys(props).length === ids.length) return;
    description = 'Edit the specified targeting fields on one existing ad group.';
  } else if (name === 'ad_create' || name === 'ad_update') {
    const creativeList = structuralSchema(source.creatives, schema);
    const items = structuralSchema(creativeList?.items, schema);
    const fields = record(items?.properties);
    if (!creativeList || !items || !fields) return;
    if (name === 'ad_create') {
      const status = fixed(fields.operation_status, PAUSED, schema);
      if (!status) return;
      const creative = objectSchema(items, { ...fields, operation_status: status }, []);
      if (!creative) return;
      props.creatives = { ...creativeList, maxItems: 20, minItems: 1,
        items: creative };
    } else {
      const patch = fixed(source.patch_update, true, schema);
      const selected = select(fields, ['ad_id', ...CREATIVE]);
      if (!patch || !record(selected.ad_id) || Object.keys(selected).length === 1) return;
      const creative = objectSchema(items, selected, ['ad_id']);
      if (!creative) return;
      props = { ...select(source, ids), patch_update: patch, creatives: {
        ...creativeList, maxItems: 10, minItems: 1, items: creative,
      } };
      description = 'Update only the supplied creative fields on existing ads. Include the ID of each ad.';
    }
  } else {
    const status = fixed(source.operation_status, PAUSED, schema);
    if (!status) return;
    props.operation_status = status;
  }
  const required = Object.hasOwn(props, 'creatives') ? [...ids, 'creatives'] : ids;
  const input_schema = objectSchema(schema, props, required);
  return input_schema && { ...tool, description, input_schema };
}

function validateObject(parameters: JsonRecord, schema: JsonRecord): JsonRecord {
  const props = record(schema.properties);
  if (!props || Object.keys(parameters).some(key => !Object.hasOwn(props, key))) {
    throw new Error('This TikTok Ads action received an unsupported field.');
  }
  const output = { ...parameters };
  for (const [key, expected] of [['operation_status', PAUSED], ['patch_update', true]] as const) {
    if (!Object.hasOwn(props, key)) continue;
    const field = record(props[key]);
    if (field?.default !== expected || (Object.hasOwn(parameters, key) && parameters[key] !== expected)) {
      throw new Error('The TikTok Ads request must preserve disabled drafts and partial edits.');
    }
    output[key] = expected;
  }
  if (Array.isArray(schema.required) && schema.required.some(key => !Object.hasOwn(output, key) || output[key] == null)) {
    throw new Error('Provide the required TikTok Ads fields.');
  }
  const idKeys = ['advertiser_id', 'adgroup_id', 'campaign_id', 'ad_id'];
  if (idKeys.some(key => Object.hasOwn(output, key) && (typeof output[key] !== 'string' || !/^\d{1,32}$/.test(output[key])))) {
    throw new Error('Use TikTok Ads resource IDs as numeric strings.');
  }
  return output;
}

export function prepareTikTokAdsWrite(name: string, args: JsonRecord, tool: ToolSchema | undefined): JsonRecord {
  const contract = tool && projectTikTokAdsWrite(tool);
  if (!contract || tool.name !== name) throw new Error('TikTok Ads has not provided a compatible contract for this action.');
  const output = validateObject(args, contract.input_schema);
  if (name === 'campaign_create' && output.objective_type === 'RF_REACH') {
    throw new Error('TikTok Reach & Frequency campaigns cannot be created as disabled drafts.');
  }
  if (name === 'adgroup_update' && Object.keys(output).length <= 2) {
    throw new Error('Provide at least one targeting field to edit.');
  }
  if (name === 'ad_create' || name === 'ad_update') {
    const list = record(record(contract.input_schema.properties)?.creatives);
    const item = record(list?.items);
    const max = name === 'ad_create' ? 20 : 10;
    if (!item || !Array.isArray(output.creatives) || !output.creatives.length || output.creatives.length > max) {
      throw new Error('Provide a supported batch of TikTok Ads creatives.');
    }
    const seen = new Set<string>();
    output.creatives = output.creatives.map(creative => {
      const recordValue = record(creative);
      if (!recordValue) throw new Error('Each TikTok Ads creative must be an object.');
      const value = validateObject(recordValue, item);
      if (name === 'ad_update') {
        const id = value.ad_id as string;
        if (seen.has(id) || Object.keys(value).length <= 1) throw new Error('Provide one edit per existing TikTok ad.');
        seen.add(id);
      }
      return value;
    });
  }
  return output;
}
