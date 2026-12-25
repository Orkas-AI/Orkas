import { providerErrorFacts, providerRetryAfterMs } from '../shared/provider-error-facts.js';
import { responsesRejectedInput, type ResponsesRejectedInput } from './responses-status-diagnostics.js';

// Keep stream evidence distinct: ordinary HTTP message rules do not apply to SSE.
export type ContextRejectionEvidence = string | { keepTokens: number; windowTokens: number }
  | { initialPromptExceedsWindow: true };

// Retain only the counts or the explicit comparison, never the stream text.
function initialKeepRejection(error: object, frame: Record<string, unknown>): ContextRejectionEvidence | undefined {
  const record = error as Record<string, unknown>;
  if (typeof record.message !== 'string' || record.cause || record.error) return;
  for (const key of ['status', 'statusCode', 'http_status', 'httpStatus', 'code', 'type']) {
    const field = record[key];
    if (field == null || field === 400 || field === 413 || field === '400' || field === '413') continue;
    // The adapter checks all retained string codes against its rejection list.
    if ((key === 'code' || key === 'type') && typeof field === 'string' && field.length <= 128) continue;
    return;
  }
  const message = record.message.trim();
  if (/^The number of tokens to keep from the initial prompt is greater than the context length(?:\. Try to load the model with a larger context length, or provide a shorter input)?\.?$/i.test(message)) {
    // A nested error cannot override a conflicting envelope or a requested wait.
    for (const wrapper of [frame, frame.response]) {
      if (!wrapper || wrapper === error || typeof wrapper !== 'object') continue;
      const outer = wrapper as Record<string, unknown>;
      if (outer.code != null || outer.cause || providerRetryAfterMs(outer) !== undefined
        || (outer.type != null && outer.type !== 'error' && outer.type !== 'response.failed')
        || (outer.status != null && outer.status !== 'failed') || outer.statusCode != null
        || outer.http_status != null || outer.httpStatus != null) return;
    }
    return { initialPromptExceedsWindow: true };
  }
  const match = /^Trying to keep the first (\d{1,15}) tokens when the context overflows\. However, the model is loaded with context length of only (\d{1,15}) tokens(?:, which is not enough)?\.(?: Try to load the model with a larger context length, or provide a shorter input\.)?$/i.exec(message);
  if (match) return { keepTokens: Number(match[1]), windowTokens: Number(match[2]) };
}

/** Display evidence only. Never use the service claim to resize or retry a request. */
function serviceWindow(value: unknown): { serviceContextWindow: number; serviceContextCode: string } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const error = (value as { error?: unknown }).error;
  if (!error || typeof error !== 'object' || Array.isArray(error)) return;
  const record = error as Record<string, unknown>;
  const code = [record.code, record.type].find(code => code === 'exceed_context_size_error'
    || code === 'context_length_exceeded' || code === 'CONTEXT_OVERFLOW');
  if (typeof code !== 'string') return;
  const window = record.n_ctx;
  return typeof window === 'number' && Number.isSafeInteger(window) && window > 0
    ? { serviceContextWindow: window, serviceContextCode: code } : undefined;
}

function rejectionHasOutput(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return [record, record.response].some(envelope => {
    if (!envelope || typeof envelope !== 'object') return false;
    const body = envelope as Record<string, unknown>;
    return [body.output, body.choices].some(output =>
      Array.isArray(output) ? output.length > 0 : !!output);
  });
}

export type StreamObservation = 'no_data' | 'incomplete' | 'oversized' | 'data' | 'invalid_json' | 'error_frame' | 'done' | 'read_error';

/** pi-ai flattens SDK errors into display strings. Retain request-local facts
 * before that boundary. Never retain bodies in diagnostics or shared state. */
export function createProviderErrorCapture(streamProtocol?: 'openai-responses' | 'openai-completions' | 'openai-codex-responses', onStreamError?: (error: object) => void) {
  let streamState: StreamObservation | undefined;
  let original: unknown;
  let readFailureCaptured = false;
  let responseFacts: Error | undefined;
  let contextRejectionMessage: ContextRejectionEvidence | undefined;
  let rejectedInput: ResponsesRejectedInput | undefined;
  let owner: object;
  return {
    get rejectedInputIndex(): number | undefined { return rejectedInput?.index; },
    get streamState() { return streamState; },
    get rejectedInput(): ResponsesRejectedInput | undefined { return rejectedInput; },
    contextRejectionMessage(cause: Error | undefined): ContextRejectionEvidence | undefined {
      return cause === responseFacts ? contextRejectionMessage : undefined;
    },
    rethrow(error: unknown): never {
      original = error;
      throw error;
    },
    wrapFetch(next: typeof globalThis.fetch): typeof globalThis.fetch {
      return async (input, init) => {
        const requestOwner = owner = {};
        streamState = undefined;
        original = undefined;
        readFailureCaptured = false;
        responseFacts = undefined;
        contextRejectionMessage = undefined;
        rejectedInput = undefined;
        try {
          const response = await next(input, init);
          if (owner !== requestOwner) return response;
          if (response.status >= 400) {
            responseFacts = Object.assign(new Error('Provider HTTP error'), { status: response.status, retryAfterMs: providerRetryAfterMs({ headers: response.headers }), providerRequestRejected: true });
            const detail = await readErrorBody(response, init?.signal, input => {
              if (owner === requestOwner) rejectedInput = input;
            });
            if (detail && owner === requestOwner) {
              Object.assign(responseFacts, { error: detail.facts });
              if (response.status === 400 || response.status === 413) contextRejectionMessage = detail.message;
            }
          } else if (streamProtocol && response.body && (streamProtocol === 'openai-codex-responses'
            || response.headers.get('content-type')?.toLowerCase().includes('text/event-stream'))) {
            const retainReadFailure = (error: unknown) => {
              if (owner !== requestOwner || responseFacts) return;
              streamState = 'read_error';
              original = error;
              readFailureCaptured = true;
            };
            // Codex already observes native protocol errors through the SDK
            // hook. Preserve only original read failures here, even when the
            // endpoint omits Content-Type; do not parse or reclassify envelopes.
            if (streamProtocol === 'openai-codex-responses') {
              return observeResponseBody(response, undefined, retainReadFailure);
            }
            return observeStreamErrors(response, streamProtocol, (error, first, frame) => {
              if (owner !== requestOwner) return;
              try { onStreamError?.(error); } catch { /* Diagnostics cannot replace delivery. */ }
              const facts = providerErrorFacts(error, false);
              const retryAfterMs = providerRetryAfterMs(error) ?? providerRetryAfterMs({ headers: response.headers });
              if (first && response.status === 200 && retryAfterMs === undefined) {
                contextRejectionMessage = initialKeepRejection(error, frame);
              }
              if (facts.status === undefined && !facts.codes.length) return;
              let cause: object = {};
              for (const code of facts.codes.reverse()) cause = { code, cause };
              responseFacts = Object.assign(new Error('Provider stream error'), {
                status: facts.status, cause, retryAfterMs, providerRequestRejected: true, providerStreamRejection: true,
              });
            }, retainReadFailure, state => {
              // A single transport chunk can include a broken frame and a
              // later DONE. Do not let read-ahead hide the parse failure.
              if (owner !== requestOwner || streamState === 'invalid_json' || streamState === 'done') return;
              streamState = state;
            });
          }
          return response;
        } catch (error) {
          if (owner === requestOwner) original = error;
          throw error;
        }
      };
    },
    cause(sdkErrorMessage?: string): Error | undefined {
      if (original instanceof Error) return original;
      if (readFailureCaptured || original && typeof original === 'object') {
        return Object.assign(new Error('Provider transport error'), { cause: original });
      }
      if (responseFacts) return responseFacts;
      // Legacy adapters without custom fetch expose complete serialized API
      // envelopes only. Decode their machine fields at this adapter boundary;
      // arbitrary prose, partial JSON and nested message strings are not facts.
      const facts = serializedSdkFacts(sdkErrorMessage);
      if (facts.status === undefined && !facts.codes.length) return undefined;
      let cause: Error | undefined;
      for (const code of facts.codes.reverse()) cause = Object.assign(new Error('Provider error'), { code, cause });
      return Object.assign(new Error('Provider error'), { status: facts.status, cause, providerRequestRejected: true,
        ...(facts.serviceContextWindow !== undefined ? { serviceContextWindow: facts.serviceContextWindow, serviceContextCode: facts.serviceContextCode } : {}) });
    },
  };
}

/** Bounded inspection of rejected HTTP JSON. */
async function readErrorBody(response: Response, signal?: AbortSignal | null, observeInput?: (input: ResponsesRejectedInput) => void): Promise<{ facts: object; message?: string } | undefined> {
  const limit = 16 * 1024;
  const mime = response.headers.get('content-type')?.split(';', 1)[0].trim() ?? '';
  if (signal?.aborted || !/^application\/(?:[a-z0-9!#$&^_.+-]+\+)?json$/i.test(mime)
    || Number(response.headers.get('content-length')) > limit) return;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try { reader = response.clone().body?.getReader(); } catch { return; }
  if (!reader) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop = () => {};
  const stopped = new Promise<undefined>(resolve => {
    stop = () => resolve(undefined);
    timer = setTimeout(stop, 2000);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
  });
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const part = await Promise.race([reader.read(), stopped]);
      if (!part) return;
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > limit) return;
      chunks.push(part.value);
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const envelope = body && typeof body === 'object' ? body as Record<string, unknown> : undefined;
    const error = envelope?.error;
    const param = error && typeof error === 'object' ? (error as { param?: unknown }).param : undefined;
    const rejected = responsesRejectedInput(param);
    if (rejected) observeInput?.(rejected);
    const { codes } = providerErrorFacts(body, false);
    if (rejectionHasOutput(body)) codes.push('PROVIDER_OUTPUT_UNCERTAIN');
    const window = serviceWindow(body);
    let detail: object = { retryAfterMs: providerRetryAfterMs(body) };
    for (const code of codes.reverse()) detail = { code, cause: detail };
    if (window) Object.assign(detail, window);
    // Keep the explicit message separate from codes, telemetry, and SDK-formatted text.
    const message = error && typeof error === 'object'
      ? (error as { message?: unknown }).message : envelope?.message;
    return { facts: detail, message: typeof message === 'string' ? message : undefined };
  } catch { return; }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    void reader.cancel().catch(() => {});
  }
}

/** Observe protocol error envelopes before the SDK flattens them. One reader,
 * unchanged bytes/backpressure, no tee or prefetch. The SDK still owns parsing
 * model output and terminal/cancellation behavior. Oversized frames are unknown. */
function observeStreamErrors(response: Response, protocol: 'openai-responses' | 'openai-completions',
  observe: (error: object, first: boolean, frame: Record<string, unknown>) => void,
  observeReadFailure: (error: unknown) => void, noteState: (state: StreamObservation) => void): Response {
  const limit = 16 * 1024;
  const frame = new Uint8Array(limit);
  const decoder = new TextDecoder();
  let size = 0, lineHasData = false, dropped = false, afterCR = false, terminal = false;
  let seenData = false;
  const dispatch = () => {
    if (dropped) { seenData = true; noteState('oversized'); }
    if (dropped || terminal) return;
    let event = '';
    const data: string[] = [];
    for (const line of decoder.decode(frame.subarray(0, size)).split('\n')) {
      if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
      else if (line.startsWith('event:')) event = line.slice(line[6] === ' ' ? 7 : 6);
    }
    if (!data.length) return;
    // A previous frame may have carried output, even if we could not decode it.
    const first = !seenData;
    seenData = true;
    if (first) noteState('data');
    if (event && event !== 'error' && event !== 'response.failed') return;
    const payload = data.join('\n');
    if (payload === '[DONE]') { noteState('done'); return; }
    let value: unknown;
    try { value = JSON.parse(payload); }
    catch { noteState('invalid_json'); return; }
    try {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return;
      const record = value as Record<string, unknown>;
      let error: unknown;
      if (protocol === 'openai-responses' && record.type === 'error') error = record;
      else if (protocol === 'openai-responses' && record.type === 'response.failed') {
        error = (record.response as { error?: unknown } | undefined)?.error;
      } else if (protocol === 'openai-completions') error = record.error;
      if (error && typeof error === 'object' && !Array.isArray(error)) {
        terminal = true;
        noteState('error_frame');
        observe(rejectionHasOutput(record)
          ? { code: 'PROVIDER_OUTPUT_UNCERTAIN', error } : error, first, record);
      }
    } catch { /* Invalid or incomplete protocol envelopes provide no facts. */ }
  };
  const inspect = (bytes: Uint8Array) => {
    // Scan bytes without decoding/copying an unbounded transport chunk. The
    // bounded observer never consumes prose nested inside ordinary model output.
    for (let i = 0; i < bytes.length && !terminal; i++) {
      const byte = bytes[i];
      if (byte === 10 && afterCR) { afterCR = false; continue; }
      afterCR = byte === 13;
      if (byte === 13 || byte === 10) {
        if (!lineHasData) {
          dispatch(); size = 0; dropped = false;
        } else if (size < limit) frame[size++] = 10;
        else dropped = true;
        lineHasData = false;
      } else {
        lineHasData = true;
        if (size < limit) frame[size++] = byte;
        else dropped = true;
      }
    }
  };
  return observeResponseBody(response, inspect, observeReadFailure, () => {
    if (terminal) return;
    if (dropped) noteState('oversized');
    else if (size) noteState('incomplete');
    else if (!seenData) noteState('no_data');
  });
}

/** One demand-driven reader. Keep the original exception in memory for the
 * caller's typed error chain; diagnostics still emit only closed machine fields. */
function observeResponseBody(response: Response, inspect: ((bytes: Uint8Array) => void) | undefined,
  observeReadFailure: (error: unknown) => void, onEnd?: () => void): Response {
  const reader = response.body!.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const part = await reader.read().catch(error => { observeReadFailure(error); throw error; });
        if (part.done) { onEnd?.(); controller.close(); reader.releaseLock(); return; }
        inspect?.(part.value);
        controller.enqueue(part.value);
      } catch (error) { controller.error(error); reader.releaseLock(); }
    },
    async cancel(reason) { try { await reader.cancel(reason); } finally { reader.releaseLock(); } },
  }, { highWaterMark: 0 });
  const observed = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  for (const name of ['url', 'redirected', 'type'] as const) Object.defineProperty(observed, name, { value: response[name] });
  return observed;
}

/** Decode one complete SDK protocol envelope, never JSON inside its message. */
function serializedSdkFacts(message?: string): { status?: number; codes: string[]; serviceContextWindow?: number; serviceContextCode?: string } {
  if (!message || message.length > 65_536) return { codes: [] };
  const text = message.trim();
  const prefix = /^(?:HTTP\s+)?([45]\d\d)(?::\s*|\s+)(\{[\s\S]*\})$/.exec(text)
    || /^OpenAI API error \(([45]\d\d)\):\s*(\{[\s\S]*\})$/.exec(text);
  try {
    const body: unknown = JSON.parse(prefix ? prefix[2] : text);
    const facts = providerErrorFacts(body, false);
    if (rejectionHasOutput(body)) facts.codes.push('PROVIDER_OUTPUT_UNCERTAIN');
    const window = serviceWindow(body);
    return { ...facts, status: prefix ? Number(prefix[1]) : facts.status,
      ...window };
  } catch { return { codes: [] }; }
}
