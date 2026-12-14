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
   * YouTube audio downloads are heavy: each one spawns yt-dlp, moves several MB
   * and talks to YouTube. The budget is shared per IP, and every call from the
   * mastering app arrives from the same egress IP, so it must stay well above
   * one user's session.
   */
  youtubeAudio: {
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
