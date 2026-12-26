import { NextResponse } from "next/server";

const JSON_LIMIT_BYTES = 8 * 1024; // 8 KB is plenty for these forms

type RateBucket = { count: number; resetAt: number };
const rateBuckets = new Map<string, RateBucket>();
let lastSweep = 0;

export function getClientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

/** Simple in-memory fixed-window rate limiter. */
export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number
): { allowed: boolean; retryAfter: number } {
  const now = Date.now();

  if (now - lastSweep > 60_000 || rateBuckets.size > 10_000) {
    for (const [k, bucket] of rateBuckets) {
      if (bucket.resetAt <= now) rateBuckets.delete(k);
    }
    // Hard cap to prevent unbounded memory growth under IP-spoofing floods.
    if (rateBuckets.size > 10_000) rateBuckets.clear();
    lastSweep = now;
  }

  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfter: 0 };
  }

  bucket.count += 1;
  if (bucket.count > limit) {
    return {
      allowed: false,
      retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
    };
  }
  return { allowed: true, retryAfter: 0 };
}

/** Rejects cross-site browser requests when an Origin header is present. */
export function isSameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  const host = req.headers.get("host");
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function requireJsonRequest(req: Request): NextResponse | null {
  const contentType = (req.headers.get("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (contentType !== "application/json") {
    return NextResponse.json(
      { error: "Unsupported content type" },
      { status: 415 }
    );
  }
  return null;
}

type JsonReadResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; response: NextResponse };

/** Reads a bounded, plain-object JSON body from the request. */
export async function readJsonBody(
  req: Request,
  maxBytes: number = JSON_LIMIT_BYTES
): Promise<JsonReadResult> {
  const lengthHeader = req.headers.get("content-length");
  if (lengthHeader) {
    const length = Number(lengthHeader);
    if (!Number.isFinite(length) || length < 0) {
      return {
        ok: false,
        response: NextResponse.json({ error: "Invalid request" }, { status: 400 }),
      };
    }
    if (length > maxBytes) {
      return {
        ok: false,
        response: NextResponse.json({ error: "Payload too large" }, { status: 413 }),
      };
    }
  }

  if (!req.body) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Invalid request" }, { status: 400 }),
    };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          response: NextResponse.json(
            { error: "Payload too large" },
            { status: 413 }
          ),
        };
      }
      chunks.push(value);
    }
  } catch {
    return {
      ok: false,
      response: NextResponse.json({ error: "Invalid request" }, { status: 400 }),
    };
  }

  let parsed: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks)
    );
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      response: NextResponse.json({ error: "Invalid JSON" }, { status: 400 }),
    };
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed)
  ) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Invalid request" }, { status: 400 }),
    };
  }

  return { ok: true, value: parsed as Record<string, unknown> };
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function isPlainString(
  value: unknown,
  opts: { min?: number; max: number }
): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length < (opts.min ?? 0) || trimmed.length > opts.max) return false;
  // Reject control characters (including CR/LF used in header injection).
  return !/[\u0000-\u001F\u007F]/.test(trimmed);
}
