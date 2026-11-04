/** Supplemental, content-free model diagnostics. Never persist arbitrary error
 * prose: providers can echo prompts, tool arguments, credentials or whole request
 * bodies in error.message/metadata.raw. Keep only known labels and numbers.
 * These observations do not change requests, retries, tools or model output.
 */
type Raw = Record<string, unknown>;
const object = (value: unknown): Raw => value && typeof value === "object" && !Array.isArray(value) ? value as Raw : {};
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const codes = new Set(["invalid_request_error", "context_length_exceeded", "rate_limit_exceeded",
  "insufficient_quota", "model_not_found", "invalid_api_key", "overloaded_error", "server_error"]);
const parameters = new Set(["messages", "tools", "tool_choice", "max_tokens", "max_completion_tokens",
  "max_output_tokens", "reasoning", "reasoning_effort", "temperature", "model", "stream"]);
export interface ModelDiagnostics {
  schemaVersion: 1;
  contextWindow: number;
  compactionReserveTokens: number;
  request?: {
    bytes: number; messages: number; tools: number; toolCalls: number; toolResults: number;
    roles: Record<string, number>; outputLimits: Record<string, number>;
  };
  http?: { status: number; requestId?: string; body?: "json" | "non-json" | "truncated" | "unavailable" };
  failure?: {
    source: "http" | "stream" | "pi" | "transport";
    category: string; code?: string | number; parameter?: string;
    tokenLimits?: Record<string, number>;
  };
}

/** Observe the final payload after all hooks/cap removal. Names, text, schemas,
 * arguments, URLs, headers and image/signature data are deliberately absent. */
export function observeRequest(data: ModelDiagnostics, payload: unknown) {
  const raw = object(payload), messages = Array.isArray(raw.messages) ? raw.messages : [];
  const roles: Record<string, number> = {};
  let toolCalls = 0, toolResults = 0;
  for (const value of messages) {
    const message = object(value);
    const role = ["system", "developer", "user", "assistant", "tool"].includes(String(message.role))
      ? String(message.role) : "other";
    roles[role] = (roles[role] ?? 0) + 1;
    if (Array.isArray(message.tool_calls)) toolCalls += message.tool_calls.length;
    if (role === "tool") toolResults++;
  }
  const outputLimits: Record<string, number> = {};
  for (const name of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
    if (count(raw[name])) outputLimits[name] = raw[name];
  }
  data.request = { bytes: Buffer.byteLength(JSON.stringify(payload) ?? ""), messages: messages.length,
    tools: Array.isArray(raw.tools) ? raw.tools.length : 0, toolCalls, toolResults, roles, outputLimits };
}

function category(text: string, status?: number) {
  if (/context.{0,40}(?:length|window|limit)|too many tokens|input.{0,40}too long/i.test(text)) return "context-limit";
  if (/unsupported|not supported|unknown parameter|unrecognized parameter/i.test(text)) return "unsupported-parameter";
  if (/tool.{0,40}(?:schema|invalid|missing)|(?:invalid|missing).{0,40}tool/i.test(text)) return "tool-validation";
  if (status === 429 || /rate.limit|too many requests/i.test(text)) return "rate-limit";
  if (status === 401 || status === 403 || /invalid.api.key|unauthoriz/i.test(text)) return "authentication";
  if (status === 402 || /insufficient.(?:credit|quota)|payment required/i.test(text)) return "quota";
  if (status === 503 || /overload|no available provider/i.test(text)) return "provider-unavailable";
  if (/timeout|timed out/i.test(text)) return "timeout";
  if (status === 400 || /invalid.request|bad request/i.test(text)) return "invalid-request";
  if (status && status >= 500) return "provider-error";
  return "unknown";
}

/** Parse only recognized error fields, including OpenRouter metadata.raw. Free
 * text is used transiently for classification; it is never copied into data. */
export function observeFailure(data: ModelDiagnostics, value: unknown, source: NonNullable<ModelDiagnostics["failure"]>["source"]) {
  const envelope = object(value);
  const error = envelope.error ?? value;
  const raw = object(error);
  const text = typeof error === "string" ? error : typeof raw.message === "string" ? raw.message : "";
  const metadata = object(raw.metadata);
  let nested: Raw = {};
  if (typeof metadata.raw === "string" && metadata.raw.length <= 32768) {
    try { const parsed = object(JSON.parse(metadata.raw)); nested = object(parsed.error ?? parsed); } catch { /* not JSON */ }
  }
  const upstream = typeof nested.message === "string" ? nested.message
    : typeof metadata.raw === "string" ? metadata.raw : "";
  const detail = `${text.slice(0, 32768)} ${upstream.slice(0, 32768)}`;
  const code = nested.code ?? raw.code;
  const parameter = nested.param ?? raw.param;
  const failure: NonNullable<ModelDiagnostics["failure"]> = {
    source, category: category(`${typeof code === "string" ? code.slice(0, 128) : ""} ${detail}`, data.http?.status),
  };
  if ((typeof code === "string" && codes.has(code)) || (count(code) && code <= 599)) {
    failure.code = code as string | number;
  }
  if (typeof parameter === "string" && parameters.has(parameter)) failure.parameter = parameter;
  const patterns: Record<string, RegExp> = {
    context: /(?:maximum context length|context (?:window|limit))(?:\s+(?:is|of))?\s*[:=]?\s*([\d,]+)/i,
    requested: /(?:requested|requesting)\s+([\d,]+)\s+tokens/i,
    input: /([\d,]+)\s+(?:tokens?\s+in\s+(?:the\s+)?messages|input tokens)/i,
    output: /([\d,]+)\s+(?:tokens?\s+in\s+(?:the\s+)?completion|output tokens)/i,
  };
  const tokenLimits: Record<string, number> = {};
  for (const [name, pattern] of Object.entries(patterns)) {
    const match = detail.match(pattern);
    if (match) { const number = Number(match[1].replaceAll(",", "")); if (count(number)) tokenLimits[name] = number; }
  }
  if (Object.keys(tokenLimits).length) failure.tokenLimits = tokenLimits;
  // Do not replace a detailed HTTP/stream observation with Pi's generic error.
  if (!data.failure || source !== "pi") data.failure = failure;
}

export function observeStreamFailure(data: ModelDiagnostics, event: unknown) {
  const raw = object(event);
  if (raw.error !== undefined) observeFailure(data, raw, "stream");
}

/** Clone only non-success bodies. Byte/time budgets apply solely to diagnostic
 * inspection, never to the provider's original response or agent execution. */
async function errorBody(response: Response) {
  const reader = response.clone().body?.getReader();
  if (!reader) return { text: "", truncated: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("diagnostic budget")), 250); });
  try {
    for (;;) {
      const part = await Promise.race([reader.read(), timeout]);
      if (part.done) return { text: Buffer.concat(chunks).toString("utf8"), truncated: false };
      if (bytes + part.value.length > 32768) return { text: "", truncated: true };
      bytes += part.value.length;
      chunks.push(part.value);
    }
  } finally {
    clearTimeout(timer);
    // Awaiting tee cancellation can block until the SDK consumes its branch.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function diagnosticFetch(data: ModelDiagnostics, original: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    let response: Response;
    try { response = await original(input, init); }
    catch (error) {
      observeFailure(data, error instanceof Error ? error.message : "", "transport");
      throw error;
    }
    const http: NonNullable<ModelDiagnostics["http"]> = { status: response.status };
    // Accept only recognizable request IDs, never arbitrary response headers.
    const id = response.headers.get("x-request-id") ?? response.headers.get("x-openrouter-request-id");
    if (id && /^(?:req[_-]|gen-)[A-Za-z0-9_-]{1,120}$/.test(id)) http.requestId = id;
    data.http = http;
    if (!response.ok) {
      observeFailure(data, "", "http");
      try {
        const body = await errorBody(response);
        if (body.truncated) http.body = "truncated";
        else {
          let parsed: unknown;
          try { parsed = JSON.parse(body.text); http.body = "json"; }
          catch { parsed = body.text; http.body = "non-json"; }
          observeFailure(data, parsed, "http");
        }
      } catch { http.body = "unavailable"; }
    }
    return response;
  };
}
