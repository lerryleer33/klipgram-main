/** In-memory counters: one container, so restart clears them. */
const store = new Map<string, { count: number; resetTime: number }>();

export interface RateLimitConfig {
  maxRequests: number;
  windowMs: number;
}

export interface RateLimitResult {
  success: boolean;
  remaining: number;
  /** Seconds until the window opens again; only set when blocked. */
  retryAfter?: number;
}

const isDevelopment = process.env.NODE_ENV === 'development';

export const rateLimitConfigs = {
  /**
   * Calls that carry the right secret. Every one of them arrives from the
   * mastering app, so they all share one egress IP and this budget must cover
   * many users at once. The mastering app already limits each of its own users
   * to 10 downloads per 10 minutes, so this is the outer guard for a leaked
   * secret, not a per-user limit.
   */
  youtubeAudioTrusted: {
    maxRequests: 200,
    windowMs: 10 * 60 * 1000,
  },
  /**
   * Calls without the secret (wrong or missing). They are refused anyway; this
   * only stops a flood from reaching the JSON parser and the secret compare.
   */
  youtubeAudioUntrusted: {
    maxRequests: isDevelopment ? 40 : 20,
    windowMs: 10 * 60 * 1000,
  },
} as const;

export function checkRateLimit(identifier: string, config: RateLimitConfig): RateLimitResult {
  const now = Date.now();
  const key = `${identifier}:${config.windowMs}`;

  if (store.size > 1000) {
    for (const [entryKey, entry] of store) {
      if (entry.resetTime < now) store.delete(entryKey);
    }
  }

  const entry = store.get(key);
  if (!entry || entry.resetTime < now) {
    store.set(key, { count: 1, resetTime: now + config.windowMs });
    return { success: true, remaining: config.maxRequests - 1 };
  }

  if (entry.count >= config.maxRequests) {
    return {
      success: false,
      remaining: 0,
      retryAfter: Math.ceil((entry.resetTime - now) / 1000),
    };
  }

  entry.count += 1;
  return { success: true, remaining: config.maxRequests - entry.count };
}

/** Client IP behind the Dokploy/Traefik proxy. */
export function getClientIP(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim() || 'unknown';

  return (
    request.headers.get('x-real-ip')?.trim() ||
    request.headers.get('cf-connecting-ip')?.trim() ||
    'unknown'
  );
}
