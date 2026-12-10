const ERROR_BYTES = 16 * 1024;
const ERROR_READ_MS = 2000;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Inspect only a bounded clone of a JSON rejection. A slow/malformed body
 * remains the SDK's original response; inspection cannot extend indefinitely. */
export async function readRejectedProviderParameter(response: Response, signal?: AbortSignal | null): Promise<{ code: string; param: string } | undefined> {
  if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')
    || Number(response.headers.get('content-length')) > ERROR_BYTES || signal?.aborted) return undefined;
  const reader = response.clone().body?.getReader();
  if (!reader) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: () => void = () => {};
  const stopped = new Promise<undefined>(resolve => {
    stop = () => resolve(undefined);
    timer = setTimeout(stop, ERROR_READ_MS);
    signal?.addEventListener('abort', stop, { once: true });
  });
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const part = await Promise.race([reader.read(), stopped]);
      if (!part) return undefined;
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > ERROR_BYTES) return undefined;
      chunks.push(part.value);
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (record(parsed) && record(parsed.error) && typeof parsed.error.code === 'string' && typeof parsed.error.param === 'string') {
      return { code: parsed.error.code, param: parsed.error.param };
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    // Awaiting cancellation of a tee branch can wait for the original SDK
    // branch to finish. It has not been handed to the SDK yet.
    void reader.cancel().catch(() => {});
  }
}
