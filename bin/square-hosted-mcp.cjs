'use strict';

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { requestFetch, requestFailureCode, httpFailure } = require('./commerce-request-context.cjs');

const RESOURCE = 'https://mcp.squareup.com/mcp';
const TIMEOUT = 60_000;
const MAX_RESULT_BYTES = 2_000_000;

// Exact REST routes mapped against square/square-mcp-server b276734fe2f1e6d4990fd99c2189c5d8d280a8b8.
// Rows carry service, method, path bindings, query types, and Square's business acknowledgement keys.
const OPERATIONS = Object.freeze({
  "merchant.get": ["Merchants","get",{"merchant_id": "=me"},{},["merchant"]],
  "locations.list": ["Locations","list",{},{},["locations"]],
  "locations.get": ["Locations","get",{"location_id": "id"},{},["location"]],
  "locations.create": ["Locations","create",{},{},["location"]],
  "locations.update": ["Locations","update",{"location_id": "id"},{},["location"]],
  "catalog.list": ["Catalog","list",{},{"cursor": "string","types": "string","catalog_version": "integer"},["cursor","objects"]],
  "catalog.get": ["Catalog","getObject",{"object_id": "id"},{"include_related_objects": "boolean","catalog_version": "integer","include_category_path_to_root": "boolean"},["object","related_objects"]],
  "catalog.search": ["Catalog","searchObjects",{},{},["cursor","objects","related_objects","latest_time","included_resources"]],
  "catalog.batch_retrieve": ["Catalog","batchGetobjects",{},{},["objects","related_objects","included_resources"]],
  "catalog.upsert": ["Catalog","upsertObject",{},{},["catalog_object","id_mappings"]],
  "catalog.batch_upsert": ["Catalog","batchUpsertobjects",{},{},["objects","updated_at","id_mappings"]],
  "catalog.delete": ["Catalog","deleteObject",{"object_id": "id"},{},["deleted_object_ids","deleted_at"]],
  "catalog.batch_delete": ["Catalog","batchDeleteobjects",{},{},["deleted_object_ids","deleted_at"]],
  "inventory.counts_batch_retrieve": ["Inventory","batchGetcounts",{},{},["counts","cursor"]],
  "inventory.changes_batch_retrieve": ["Inventory","batchGetchanges",{},{},["changes","cursor"]],
  "inventory.changes_batch_create": ["Inventory","batchChange",{},{},["counts","changes"]],
  "customers.list": ["Customers","list",{},{"cursor": "string","limit": "integer","sort_field": "string","sort_order": "string","count": "boolean"},["customers","cursor","count"]],
  "customers.search": ["Customers","search",{},{},["customers","cursor","count"]],
  "customers.get": ["Customers","get",{"customer_id": "id"},{},["customer"]],
  "customers.create": ["Customers","create",{},{},["customer"]],
  "customers.update": ["Customers","update",{"customer_id": "id"},{},["customer"]],
  "customers.delete": ["Customers","delete",{"customer_id": "id"},{"version": "integer"},[]],
  "customer_groups.list": ["CustomerGroups","list",{},{"cursor": "string","limit": "integer"},["groups","cursor"]],
  "customer_groups.get": ["CustomerGroups","get",{"group_id": "id"},{},["group"]],
  "customer_groups.create": ["CustomerGroups","create",{},{},["group"]],
  "customer_groups.update": ["CustomerGroups","update",{"group_id": "id"},{},["group"]],
  "customer_groups.delete": ["CustomerGroups","delete",{"group_id": "id"},{},[]],
  "customer_segments.list": ["CustomerSegments","list",{},{"cursor": "string","limit": "integer"},["segments","cursor"]],
  "customer_segments.get": ["CustomerSegments","get",{"segment_id": "id"},{},["segment"]],
  "orders.search": ["Orders","search",{},{},["order_entries","orders","cursor"]],
  "orders.get": ["Orders","get",{"order_id": "id"},{},["order"]],
  "orders.batch_retrieve": ["Orders","batchGet",{},{},["orders"]],
  "orders.calculate": ["Orders","calculate",{},{},["order"]],
  "orders.create": ["Orders","create",{},{},["order"]],
  "orders.update": ["Orders","update",{"order_id": "id"},{},["order"]],
  "orders.pay": ["Orders","pay",{"order_id": "id"},{},["order"]],
  "payments.list": ["Payments","list",{},{"begin_time": "string","end_time": "string","sort_order": "string","cursor": "string","location_id": "string","total": "integer","last_4": "string","card_brand": "string","limit": "integer","is_offline_payment": "boolean","offline_begin_time": "string","offline_end_time": "string","updated_at_begin_time": "string","updated_at_end_time": "string","sort_field": "string"},["payments","cursor"]],
  "payments.get": ["Payments","get",{"payment_id": "id"},{},["payment"]],
  "payments.create": ["Payments","create",{},{},["payment"]],
  "payments.update": ["Payments","update",{"payment_id": "id"},{},["payment"]],
  "payments.complete": ["Payments","complete",{"payment_id": "id"},{},["payment"]],
  "payments.cancel": ["Payments","cancel",{"payment_id": "id"},{},["payment"]],
  "payments.cancel_by_idempotency_key": ["Payments","cancelByIdempotencyKey",{},{},[]],
  "refunds.list": ["Refunds","listPayment",{},{"begin_time": "string","end_time": "string","sort_order": "string","cursor": "string","location_id": "string","status": "string","source_type": "string","limit": "integer","updated_at_begin_time": "string","updated_at_end_time": "string","sort_field": "string"},["refunds","cursor"]],
  "refunds.get": ["Refunds","getPayment",{"refund_id": "id"},{},["refund"]],
  "refunds.create": ["Refunds","payment",{},{},["refund"]],
  "invoices.list": ["Invoices","list",{},{"location_id": "string","cursor": "string","limit": "integer"},["invoices","cursor"]],
  "invoices.search": ["Invoices","search",{},{},["invoices","cursor"]],
  "invoices.get": ["Invoices","get",{"invoice_id": "id"},{},["invoice"]],
  "invoices.create": ["Invoices","create",{},{},["invoice"]],
  "invoices.update": ["Invoices","update",{"invoice_id": "id"},{},["invoice"]],
  "invoices.publish": ["Invoices","publish",{"invoice_id": "id"},{},["invoice"]],
  "invoices.cancel": ["Invoices","cancel",{"invoice_id": "id"},{},["invoice"]],
  "invoices.delete": ["Invoices","delete",{"invoice_id": "id"},{"version": "integer"},[]],
  "subscriptions.search": ["Subscriptions","search",{},{},["subscriptions","cursor"]],
  "subscriptions.get": ["Subscriptions","get",{"subscription_id": "id"},{"include": "string"},["subscription"]],
  "subscriptions.events_list": ["Subscriptions","listEvents",{"subscription_id": "id"},{"cursor": "string","limit": "integer"},["subscription_events","cursor"]],
  "subscriptions.create": ["Subscriptions","create",{},{},["subscription"]],
  "subscriptions.update": ["Subscriptions","update",{"subscription_id": "id"},{},["subscription"]],
  "subscriptions.billing_anchor_change": ["Subscriptions","changeBillingAnchorDate",{"subscription_id": "id"},{},["subscription","actions"]],
  "subscriptions.pause": ["Subscriptions","pause",{"subscription_id": "id"},{},["subscription","actions"]],
  "subscriptions.resume": ["Subscriptions","resume",{"subscription_id": "id"},{},["subscription","actions"]],
  "subscriptions.swap_plan": ["Subscriptions","swapPlan",{"subscription_id": "id"},{},["subscription","actions"]],
  "subscriptions.cancel": ["Subscriptions","cancel",{"subscription_id": "id"},{},["subscription","actions"]],
  "subscriptions.action_delete": ["Subscriptions","deleteAction",{"subscription_id": "id","action_id": "action_id"},{},["subscription"]],
  "loyalty.program_get": ["Loyalty","getProgram",{"program_id": "id"},{},["program"]],
  "loyalty.accounts.search": ["Loyalty","searchAccounts",{},{},["loyalty_accounts","cursor"]],
  "loyalty.accounts.get": ["Loyalty","getAccount",{"account_id": "id"},{},["loyalty_account"]],
  "loyalty.accounts.create": ["Loyalty","createAccount",{},{},["loyalty_account"]],
  "loyalty.points.calculate": ["Loyalty","calculatePoints",{"program_id": "id"},{},["points","promotion_points"]],
  "loyalty.points.accumulate": ["Loyalty","accumulatePoints",{"account_id": "id"},{},["event","events"]],
  "loyalty.points.adjust": ["Loyalty","adjustPoints",{"account_id": "id"},{},["event"]],
  "loyalty.events.search": ["Loyalty","searchEvents",{},{},["events","cursor"]],
  "loyalty.promotions.list": ["Loyalty","listPromotions",{"program_id": "id"},{"status": "string","cursor": "string","limit": "integer"},["loyalty_promotions","cursor"]],
  "loyalty.promotions.get": ["Loyalty","getPromotion",{"promotion_id": "id","program_id": "promotion_id"},{},["loyalty_promotion"]],
  "loyalty.promotions.create": ["Loyalty","createPromotion",{"program_id": "id"},{},["loyalty_promotion"]],
  "loyalty.promotions.cancel": ["Loyalty","cancelPromotion",{"promotion_id": "id","program_id": "promotion_id"},{},["loyalty_promotion"]],
  "loyalty.rewards.search": ["Loyalty","searchRewards",{},{},["rewards","cursor"]],
  "loyalty.rewards.get": ["Loyalty","getReward",{"reward_id": "id"},{},["reward"]],
  "loyalty.rewards.create": ["Loyalty","createReward",{},{},["reward"]],
  "loyalty.rewards.redeem": ["Loyalty","redeemReward",{"reward_id": "id"},{},["event"]],
  "loyalty.rewards.delete": ["Loyalty","deleteReward",{"reward_id": "id"},{},[]],
  "gift_cards.list": ["GiftCards","list",{},{"type": "string","state": "string","limit": "integer","cursor": "string","customer_id": "string"},["gift_cards","cursor"]],
  "gift_cards.get": ["GiftCards","get",{"id": "id"},{},["gift_card"]],
  "gift_cards.get_by_gan": ["GiftCards","getFromGAN",{},{},["gift_card"]],
  "gift_cards.activities.list": ["GiftCardActivities","list",{},{"gift_card_id": "string","type": "string","location_id": "string","begin_time": "string","end_time": "string","limit": "integer","cursor": "string","sort_order": "string"},["gift_card_activities","cursor"]],
  "gift_cards.create": ["GiftCards","create",{},{},["gift_card"]],
  "gift_cards.link_customer": ["GiftCards","linkCustomerTo",{"gift_card_id": "id"},{},["gift_card"]],
  "gift_cards.unlink_customer": ["GiftCards","unlinkCustomerFrom",{"gift_card_id": "id"},{},["gift_card"]],
  "gift_cards.activities.create": ["GiftCardActivities","createGiftCardActivity",{},{},["gift_card_activity"]],
  "payment_links.list": ["Checkout","listPaymentLinks",{},{"cursor": "string","limit": "integer"},["payment_links","cursor"]],
  "payment_links.get": ["Checkout","getPaymentLink",{"id": "id"},{},["payment_link"]],
  "payment_links.create": ["Checkout","createPaymentLink",{},{},["payment_link","related_resources"]],
  "payment_links.update": ["Checkout","updatePaymentLink",{"id": "id"},{},["payment_link"]],
  "payment_links.delete": ["Checkout","deletePaymentLink",{"id": "id"},{},["id","cancelled_order_id"]],
  "disputes.list": ["Disputes","list",{},{"cursor": "string","states": "string","location_id": "string"},["disputes","cursor"]],
  "disputes.get": ["Disputes","get",{"dispute_id": "id"},{},["dispute"]],
  "disputes.evidence.list": ["Disputes","listEvidence",{"dispute_id": "id"},{"cursor": "string"},["evidence","cursor"]],
  "disputes.evidence.get": ["Disputes","getEvidence",{"dispute_id": "id","evidence_id": "evidence_id"},{},["evidence"]],
  "disputes.evidence_text.create": ["Disputes","createEvidenceText",{"dispute_id": "id"},{},["evidence"]],
  "disputes.evidence.delete": ["Disputes","deleteEvidence",{"dispute_id": "id","evidence_id": "evidence_id"},{},[]],
  "disputes.evidence.submit": ["Disputes","submitEvidence",{"dispute_id": "id"},{},["dispute"]],
  "disputes.accept": ["Disputes","accept",{"dispute_id": "id"},{},["dispute"]],
  "payouts.list": ["Payouts","list",{},{"location_id": "string","status": "string","begin_time": "string","end_time": "string","sort_order": "string","cursor": "string","limit": "integer"},["payouts","cursor"]],
  "payouts.get": ["Payouts","get",{"payout_id": "id"},{},["payout"]],
});

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function describeHostedActions(actions) {
  return Object.fromEntries(Object.entries(actions).map(([name, action]) => {
    const query = OPERATIONS[name][3];
    const input = action.input_schema;
    if (!input.properties.query) return [name, action];
    const querySchema = {
      type: 'object', additionalProperties: false,
      properties: Object.fromEntries(Object.entries(query).map(([key, type]) => [key, { type }])),
    };
    return [name, {
      ...action,
      input_schema: { ...input, properties: { ...input.properties, query: querySchema } },
    }];
  }));
}

function makeRequest(action, parameters) {
  if (!Object.hasOwn(OPERATIONS, action)) throw failure('E_BAD_INPUT', 'Unknown Square action');
  const [service, method, path, query] = OPERATIONS[action];
  const request = { ...parameters.body };
  for (const name of [...Object.keys(path), ...Object.keys(query)]) {
    if (Object.hasOwn(request, name)) throw failure('E_BAD_INPUT', 'Square path and query fields must be supplied separately');
  }
  for (const [name, parameter] of Object.entries(path)) {
    request[name] = parameter === '=me' ? 'me' : parameters[parameter];
  }
  for (const [name, value] of Object.entries(parameters.query || {})) {
    const type = Object.hasOwn(query, name) ? query[name] : undefined;
    if (type === 'integer' ? !Number.isSafeInteger(value) : !type || typeof value !== type) {
      throw failure('E_BAD_INPUT', 'Unsupported Square query field or type');
    }
    request[name] = value;
  }
  return { service, method, request };
}

const PRIVATE_KEYS = new Set(['accesstoken', 'refreshtoken', 'authorization', 'clientsecret', 'password', 'cookie', 'signaturekey']);

function sanitize(value, token) {
  if (typeof value === 'string') return value.split(token).join('[redacted]');
  if (Array.isArray(value)) return value.map(item => sanitize(item, token));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !PRIVATE_KEYS.has(key.replace(/[_-]/g, '').toLowerCase()))
    .map(([key, item]) => [key, sanitize(item, token)]));
}

function parseResult(result, token, receiptKeys, write) {
  const response = result?.structuredContent;
  const text = result?.content?.length === 1 && result.content[0].type === 'text' ? result.content[0].text : undefined;
  let data = response;
  try {
    if (response === undefined && typeof text === 'string' && Buffer.byteLength(text) <= MAX_RESULT_BYTES) data = JSON.parse(text);
    if (data?.error && typeof data.error === 'string') data = JSON.parse(data.error);
  } catch {
    data = undefined;
  }
  const errors = Array.isArray(data?.errors) ? data.errors : [];
  if (errors.some(error => error?.category === 'AUTHENTICATION_ERROR')) {
    throw httpFailure(403, 'Square authorization or merchant permission was rejected');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)
      || Buffer.byteLength(JSON.stringify(data)) > MAX_RESULT_BYTES
      || (result?.isError && !errors.length)
      || (write && !errors.length && receiptKeys.length && !receiptKeys.some(key => data[key] != null))) {
    throw failure('E_TOOL_CALL_UPSTREAM', 'Square did not return a verified response; inspect the resource before retrying an uncertain write');
  }
  const clean = sanitize(data, token);
  if (errors.length) {
    clean.errors = errors.map(error => ({ category: error?.category, code: error?.code }));
  }
  return clean;
}

async function callSquareHosted(token, action, parameters, risk) {
  const args = makeRequest(action, parameters);
  const deadline = AbortSignal.timeout(TIMEOUT);
  const client = new Client({ name: 'Orkas', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), {
    requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
    fetch: (url, init) => {
      if (String(url) !== RESOURCE) throw failure('E_TOOL_CALL_UPSTREAM', 'Square returned an unexpected connection endpoint');
      return requestFetch(url, { ...init, redirect: 'error', signal: AbortSignal.any([deadline, ...(init?.signal ? [init.signal] : [])]) });
    },
  });
  let result;
  try {
    await client.connect(transport, { signal: deadline });
    result = await client.callTool({ name: 'make_api_request', arguments: args }, undefined, { signal: deadline });
  } catch (error) {
    if (error?.code === 401 || error?.name === 'UnauthorizedError') throw httpFailure(401, 'Square authorization expired');
    if (error?.code === 403 || error?.code === 429) throw httpFailure(error.code, 'Square rejected the request');
    throw failure(requestFailureCode(error, deadline), 'Square request could not be completed; inspect the resource before retrying an uncertain write');
  } finally {
    await client.close();
  }
  return parseResult(result, token, OPERATIONS[action][4], risk !== 'R');
}

module.exports = { describeHostedActions, callSquareHosted };
