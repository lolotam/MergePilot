import {
  LlmFailure,
  type LlmFailureCode,
  type ReviewAuthMethod,
  type ReviewModel,
  type ReviewModelRequest,
  type ReviewModelResponse,
} from '@mergepilot/engine';

/** Default cooldown duration after an API quota or rate-limit failure (15 minutes). */
export const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60 * 1000;
/** Cooldown duration after repeated consecutive provider timeouts (10 minutes). */
export const DEFAULT_TIMEOUT_COOLDOWN_MS = 10 * 60 * 1000;
/** Number of consecutive TIMEOUT failures required to open a cooldown window. */
export const DEFAULT_TIMEOUT_THRESHOLD = 3;
/** Upper bound on cached cooldown entries per worker process to cap memory growth. */
export const DEFAULT_MAX_COOLDOWN_ENTRIES = 1000;
/** Cap honored Retry-After headers so a malformed value cannot stall a provider indefinitely. */
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;

export interface CooldownKey {
  workspaceId: string;
  label: string;
  authMethod?: ReviewAuthMethod | undefined;
}

export interface CooldownStatus {
  code: LlmFailureCode;
  untilMs: number;
  remainingMs: number;
}

export interface ProviderCooldownOptions {
  now?: () => number;
  quotaCooldownMs?: number;
  timeoutCooldownMs?: number;
  timeoutThreshold?: number;
  maxEntries?: number;
}

export interface WrapCooldownOptions {
  tracker: ProviderCooldownTracker;
  workspaceId: string;
  force?: boolean | undefined;
  callTimeoutMs?: number | undefined;
  callerSignal?: AbortSignal | undefined;
  onCooldownSkip?: (info: { key: CooldownKey; code: LlmFailureCode; remainingMs: number }) => void;
}

interface CooldownEntry {
  code: LlmFailureCode;
  untilMs: number;
  consecutiveTimeouts: number;
}

const IMMEDIATE_COOLDOWN_CODES = new Set<LlmFailureCode>([
  'QUOTA',
  'RATE_LIMIT',
  'QUOTA_EXHAUSTED_ALL_KEYS',
]);

function formatKey(key: CooldownKey): string {
  return `${key.workspaceId}\0${key.label}\0${key.authMethod ?? 'default'}`;
}

function providerFromLabel(label: string): string {
  const colon = label.indexOf(':');
  return colon > 0 ? label.slice(0, colon) : label;
}

function extractFailureInfo(error: unknown): { code: LlmFailureCode; retryAfterMs?: number } | null {
  if (error instanceof LlmFailure) {
    return {
      code: error.code,
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    };
  }
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    const retryAfterMs = 'retryAfterMs' in error && typeof error.retryAfterMs === 'number'
      ? error.retryAfterMs
      : undefined;
    return {
      code: error.code as LlmFailureCode,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  return null;
}

/**
 * In-memory worker tracker that short-circuits calls to provider models currently hitting
 * quota, rate-limit, or repeated timeout failures so fallbacks engage without burning retries.
 */
export class ProviderCooldownTracker {
  private readonly entries = new Map<string, CooldownEntry>();
  private readonly now: () => number;
  private readonly quotaCooldownMs: number;
  private readonly timeoutCooldownMs: number;
  private readonly timeoutThreshold: number;
  private readonly maxEntries: number;

  constructor(options: ProviderCooldownOptions = {}) {
    this.now = options.now ?? Date.now;
    this.quotaCooldownMs = options.quotaCooldownMs ?? DEFAULT_QUOTA_COOLDOWN_MS;
    this.timeoutCooldownMs = options.timeoutCooldownMs ?? DEFAULT_TIMEOUT_COOLDOWN_MS;
    this.timeoutThreshold = options.timeoutThreshold ?? DEFAULT_TIMEOUT_THRESHOLD;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_COOLDOWN_ENTRIES;
  }

  /** Returns active cooldown info for this key, or null when the target may be called. */
  check(key: CooldownKey): CooldownStatus | null {
    const cacheKey = formatKey(key);
    const entry = this.entries.get(cacheKey);
    if (!entry || entry.untilMs <= 0) return null;
    const remainingMs = entry.untilMs - this.now();
    if (remainingMs <= 0) {
      this.entries.delete(cacheKey);
      return null;
    }
    return { code: entry.code, untilMs: entry.untilMs, remainingMs };
  }

  /** Clears any cooldown window and consecutive timeout count after a successful call. */
  recordSuccess(key: CooldownKey): void {
    this.entries.delete(formatKey(key));
  }

  /** Updates cooldown state based on the failure returned by the underlying provider model. */
  recordFailure(key: CooldownKey, error: unknown): void {
    const info = extractFailureInfo(error);
    if (!info) return;

    const cacheKey = formatKey(key);
    const currentTime = this.now();

    if (IMMEDIATE_COOLDOWN_CODES.has(info.code)) {
      const durationMs = info.retryAfterMs !== undefined && info.retryAfterMs > 0
        ? Math.min(Math.max(info.retryAfterMs, 1000), MAX_RETRY_AFTER_MS)
        : this.quotaCooldownMs;
      this.setEntry(cacheKey, { code: info.code, untilMs: currentTime + durationMs, consecutiveTimeouts: 0 }, currentTime);
      return;
    }

    if (info.code === 'TIMEOUT') {
      const previous = this.entries.get(cacheKey);
      const consecutiveTimeouts = (previous?.consecutiveTimeouts ?? 0) + 1;
      const reachedThreshold = consecutiveTimeouts >= this.timeoutThreshold;
      const untilMs = reachedThreshold
        ? currentTime + this.timeoutCooldownMs
        : previous && previous.untilMs > currentTime
          ? previous.untilMs
          : 0;
      const code = reachedThreshold ? 'TIMEOUT' : previous?.code ?? 'TIMEOUT';
      this.setEntry(cacheKey, { code, untilMs, consecutiveTimeouts }, currentTime);
    }
  }

  /** Number of tracked keys currently retained (for diagnostics and tests). */
  get size(): number {
    return this.entries.size;
  }

  private setEntry(cacheKey: string, entry: CooldownEntry, currentTime: number): void {
    if (this.entries.has(cacheKey)) {
      // Refresh insertion order so active keys are not evicted before idle ones.
      this.entries.delete(cacheKey);
    } else if (this.entries.size >= this.maxEntries) {
      this.evictOldest(currentTime);
    }
    this.entries.set(cacheKey, entry);
  }

  private evictOldest(currentTime: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.untilMs > 0 && entry.untilMs <= currentTime && entry.consecutiveTimeouts === 0) {
        this.entries.delete(key);
      }
    }
    if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
  }
}

async function runWithTimeoutTracking(
  model: ReviewModel,
  request: ReviewModelRequest,
  key: CooldownKey,
  options: WrapCooldownOptions,
  callTimeoutMs: number,
): Promise<ReviewModelResponse> {
  const { tracker, callerSignal } = options;
  const provider = providerFromLabel(model.label);
  const startedAt = performance.now();
  let outcomeRecorded = false;
  let settled = false;
  const recordOnce = (fn: () => void) => {
    if (!outcomeRecorded) {
      outcomeRecorded = true;
      fn();
    }
  };
  const makeTimeoutError = () =>
    new LlmFailure({
      code: 'TIMEOUT',
      provider,
      message: `${model.label} did not answer within ${Math.round(callTimeoutMs / 1000)}s (review.callTimeoutMs)`,
    });

  const outerSignal = request.signal;
  const innerTimer = new AbortController();
  const combinedSignal = outerSignal ? AbortSignal.any([outerSignal, innerTimer.signal]) : innerTimer.signal;

  let rejectTimeout!: (error: LlmFailure) => void;
  const timedOut = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  const timeoutHandle = setTimeout(() => {
    innerTimer.abort();
    const err = makeTimeoutError();
    if (!callerSignal?.aborted) recordOnce(() => tracker.recordFailure(key, err));
    if (!settled) rejectTimeout(err);
  }, callTimeoutMs);

  let rejectOuterAbort!: (error: LlmFailure) => void;
  const outerAborted = new Promise<never>((_resolve, reject) => {
    rejectOuterAbort = reject;
  });
  const onOuterAbort = () => {
    if (settled) return;
    const elapsed = performance.now() - startedAt;
    innerTimer.abort();
    // Distinguish outer `withCallTimeout` aborts from an earlier caller cancellation.
    if (!callerSignal?.aborted && elapsed >= Math.max(1, callTimeoutMs - 2)) {
      const err = makeTimeoutError();
      recordOnce(() => tracker.recordFailure(key, err));
      rejectOuterAbort(err);
    } else {
      outcomeRecorded = true;
      rejectOuterAbort(new LlmFailure({ code: 'ABORTED', provider, message: 'review cancelled' }));
    }
  };
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

  const callPromise = model.generate({ ...request, signal: combinedSignal });
  // Prevent late adapter rejections after a timeout race has already settled.
  void callPromise.catch(() => {});

  try {
    const response = await Promise.race([
      callPromise,
      timedOut,
      ...(outerSignal ? [outerAborted] : []),
    ]);
    settled = true;
    recordOnce(() => tracker.recordSuccess(key));
    return response;
  } catch (error) {
    settled = true;
    if (!outcomeRecorded && !outerSignal?.aborted && !callerSignal?.aborted) {
      recordOnce(() => tracker.recordFailure(key, error));
    }
    throw error;
  } finally {
    clearTimeout(timeoutHandle);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Wraps a `ReviewModel` and its configured `fallbacks` so every model call consults
 * `tracker` before invoking the provider and records quota/timeout outcomes afterward.
 */
export function wrapModelWithCooldown(model: ReviewModel, options: WrapCooldownOptions): ReviewModel {
  const { tracker, workspaceId, force, callTimeoutMs, callerSignal, onCooldownSkip } = options;

  return {
    label: model.label,
    ...(model.includedInSubscription !== undefined ? { includedInSubscription: model.includedInSubscription } : {}),
    ...(model.authMethod !== undefined ? { authMethod: model.authMethod } : {}),
    ...(model.fallbackTriggers !== undefined ? { fallbackTriggers: model.fallbackTriggers } : {}),
    ...(model.secrets !== undefined ? { secrets: model.secrets } : {}),
    ...(model.skippedFallbacks !== undefined ? { skippedFallbacks: model.skippedFallbacks } : {}),
    ...(model.outputTokensFor ? { outputTokensFor: (maxOutputTokens: number) => model.outputTokensFor!(maxOutputTokens) } : {}),
    ...(model.answerTokensFor
      ? { answerTokensFor: (maxOutputTokens: number, thinking?: 'off') => model.answerTokensFor!(maxOutputTokens, thinking) }
      : {}),
    ...(model.fallbacks
      ? { fallbacks: model.fallbacks.map((fallback) => wrapModelWithCooldown(fallback, options)) }
      : {}),
    async generate(request: ReviewModelRequest): Promise<ReviewModelResponse> {
      const provider = providerFromLabel(model.label);
      if (request.signal?.aborted || callerSignal?.aborted) {
        throw new LlmFailure({ code: 'ABORTED', provider, message: 'review cancelled' });
      }

      const key: CooldownKey = { workspaceId, label: model.label, authMethod: model.authMethod };
      if (!force) {
        const active = tracker.check(key);
        if (active) {
          onCooldownSkip?.({ key, code: active.code, remainingMs: active.remainingMs });
          throw new LlmFailure({
            code: active.code,
            provider,
            retryAfterMs: active.remainingMs,
            message: `Provider ${model.label} is in cooldown for ${Math.ceil(active.remainingMs / 1000)}s after ${active.code}`,
          });
        }
      }

      if (callTimeoutMs !== undefined && callTimeoutMs > 0) {
        return runWithTimeoutTracking(model, request, key, options, callTimeoutMs);
      }

      try {
        const response = await model.generate(request);
        tracker.recordSuccess(key);
        return response;
      } catch (error) {
        tracker.recordFailure(key, error);
        throw error;
      }
    },
  };
}
