export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  POCKET_BUCKET: R2Bucket;
  ASSETS: Fetcher;
  LOGIN_RATE_LIMITER: RateLimiter;
  PASSWORD_PEPPER: string;
  SESSION_HMAC_KEY: string;
  SETUP_TOKEN_HASH?: string;
}
