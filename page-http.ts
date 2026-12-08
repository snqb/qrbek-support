export { HttpError, RateWindow, securityHeaders, jsonResponse, notFound, methodNotAllowed, errorResponse };

export async function readJsonBody(request: Request, maxBytes: number): Promise<unknown> {
  const type = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (type !== "application/json") {
    throw new HttpError(415, "invalid_content_type", "Ожидается Content-Type application/json.");
  }
  const raw = await readBoundedBody(request, maxBytes);
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "invalid_json", "Некорректный JSON.");
  }
}
class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

class RateWindow {
  private readonly events: number[] = [];
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number,
  ) {}

  allow(): boolean {
    const cutoff = this.now() - this.windowMs;
    while (this.events.length && this.events[0] <= cutoff) this.events.shift();
    if (this.events.length >= this.limit) return false;
    this.events.push(this.now());
    return true;
  }
}

const securityHeaders = (contentType?: string): Record<string, string> => ({
  ...(contentType ? { "Content-Type": contentType } : {}),
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cache-Control": "no-store",
});

const jsonResponse = (
  value: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: {
      ...securityHeaders("application/json; charset=utf-8"),
      ...extraHeaders,
    },
  });

const notFound = (): Response =>
  new Response("Not found", { status: 404, headers: securityHeaders() });

const methodNotAllowed = (allow: string): Response =>
  new Response("Method not allowed", {
    status: 405,
    headers: { ...securityHeaders(), Allow: allow },
  });

const errorResponse = (error: HttpError): Response =>
  jsonResponse(
    { error: error.code, message: error.message },
    error.status,
    error.headers,
  );

const readBoundedBody = async (
  request: Request,
  maxBytes: number,
): Promise<string> => {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new HttpError(
        400,
        "invalid_request",
        "Некорректная длина запроса.",
      );
    }
    if (length > maxBytes) {
      throw new HttpError(413, "request_too_large", "Запрос слишком большой.");
    }
  }
  if (!request.body) {
    throw new HttpError(400, "invalid_json", "Некорректный JSON.");
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new HttpError(
          413,
          "request_too_large",
          "Запрос слишком большой.",
        );
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw new HttpError(400, "invalid_json", "Некорректный JSON.");
  }
};

