import { describe, expect, it, vi } from 'vitest';
import { LlmFailure, withCallTimeout, type ReviewModel, type ReviewModelRequest } from '@mergepilot/engine';
import {
  DEFAULT_QUOTA_COOLDOWN_MS,
  DEFAULT_TIMEOUT_COOLDOWN_MS,
  ProviderCooldownTracker,
  wrapModelWithCooldown,
} from './provider-cooldown.js';

const REQUEST: ReviewModelRequest = {
  system: 'sys',
  user: 'usr',
  maxOutputTokens: 1000,
};

function stubModel(label: string, options: Partial<ReviewModel> = {}): ReviewModel {
  return {
    label,
    generate: async () => ({ text: 'ok', finishReason: 'stop' }),
    ...options,
  };
}

describe('ProviderCooldownTracker', () => {
  it('opens a 15m cooldown immediately on QUOTA, RATE_LIMIT, and QUOTA_EXHAUSTED_ALL_KEYS', () => {
    for (const code of ['QUOTA', 'RATE_LIMIT', 'QUOTA_EXHAUSTED_ALL_KEYS'] as const) {
      let clock = 1_000_000;
      const tracker = new ProviderCooldownTracker({ now: () => clock });
      const key = { workspaceId: 'ws-1', label: 'openai:gpt-5', authMethod: 'subscription' as const };

      tracker.recordFailure(key, new LlmFailure({ code, provider: 'openai', message: 'limit hit' }));

      const active = tracker.check(key);
      expect(active).toEqual({
        code,
        untilMs: clock + DEFAULT_QUOTA_COOLDOWN_MS,
        remainingMs: DEFAULT_QUOTA_COOLDOWN_MS,
      });

      clock += DEFAULT_QUOTA_COOLDOWN_MS;
      expect(tracker.check(key)).toBeNull();
    }
  });

  it('honors positive Retry-After within the safety cap', () => {
    const clock = 10_000;
    const tracker = new ProviderCooldownTracker({ now: () => clock });
    const key = { workspaceId: 'ws-1', label: 'anthropic:claude-sonnet-4' };

    tracker.recordFailure(key, new LlmFailure({ code: 'RATE_LIMIT', provider: 'anthropic', message: 'slow down', retryAfterMs: 45_000 }));
    expect(tracker.check(key)).toMatchObject({ code: 'RATE_LIMIT', remainingMs: 45_000 });
  });

  it('opens a 10m cooldown only after 3 consecutive TIMEOUT failures and resets on success', () => {
    let clock = 50_000;
    const tracker = new ProviderCooldownTracker({ now: () => clock });
    const key = { workspaceId: 'ws-1', label: 'xai:grok-4' };
    const timeout = new LlmFailure({ code: 'TIMEOUT', provider: 'xai', message: 'timed out' });

    tracker.recordFailure(key, timeout);
    expect(tracker.check(key)).toBeNull();
    tracker.recordFailure(key, timeout);
    expect(tracker.check(key)).toBeNull();

    // A success resets the timeout streak before threshold is reached.
    tracker.recordSuccess(key);
    tracker.recordFailure(key, timeout);
    tracker.recordFailure(key, timeout);
    expect(tracker.check(key)).toBeNull();

    tracker.recordFailure(key, timeout);
    expect(tracker.check(key)).toEqual({
      code: 'TIMEOUT',
      untilMs: clock + DEFAULT_TIMEOUT_COOLDOWN_MS,
      remainingMs: DEFAULT_TIMEOUT_COOLDOWN_MS,
    });

    clock += DEFAULT_TIMEOUT_COOLDOWN_MS + 1;
    expect(tracker.check(key)).toBeNull();
  });

  it('isolates keys by workspace, label, and authMethod, and ignores unrelated errors', () => {
    const tracker = new ProviderCooldownTracker({ now: () => 10_000 });
    const subKey = { workspaceId: 'ws-1', label: 'openai:gpt-5', authMethod: 'subscription' as const };
    const apiKey = { workspaceId: 'ws-1', label: 'openai:gpt-5', authMethod: 'api-key' as const };
    const otherWs = { workspaceId: 'ws-2', label: 'openai:gpt-5', authMethod: 'subscription' as const };

    tracker.recordFailure(subKey, new LlmFailure({ code: 'QUOTA', provider: 'openai', message: 'out' }));
    tracker.recordFailure(apiKey, new LlmFailure({ code: 'SERVER', provider: 'openai', message: '500' }));

    expect(tracker.check(subKey)).not.toBeNull();
    expect(tracker.check(apiKey)).toBeNull();
    expect(tracker.check(otherWs)).toBeNull();
  });

  it('bounds retained entries to maxEntries by evicting oldest entries', () => {
    const tracker = new ProviderCooldownTracker({ now: () => 1000, maxEntries: 3 });
    for (let i = 0; i < 4; i += 1) {
      tracker.recordFailure(
        { workspaceId: `ws-${i}`, label: 'openai:gpt-5' },
        new LlmFailure({ code: 'QUOTA', provider: 'openai', message: 'out' }),
      );
    }

    expect(tracker.size).toBe(3);
    expect(tracker.check({ workspaceId: 'ws-0', label: 'openai:gpt-5' })).toBeNull();
    expect(tracker.check({ workspaceId: 'ws-3', label: 'openai:gpt-5' })).not.toBeNull();
  });
});

describe('wrapModelWithCooldown', () => {
  it('short-circuits subsequent calls without hitting the provider, preserves metadata and fallbacks, and clears on forced success', async () => {
    const clock = 10_000;
    const tracker = new ProviderCooldownTracker({ now: () => clock });
    const primaryCalls = vi.fn<ReviewModel['generate']>()
      .mockRejectedValueOnce(new LlmFailure({ code: 'QUOTA', provider: 'openai', message: 'quota empty' }))
      .mockResolvedValueOnce({ text: 'forced ok', finishReason: 'stop' });
    const fallbackCalls = vi.fn<ReviewModel['generate']>()
      .mockResolvedValue({ text: 'fallback ok', finishReason: 'stop' });

    const fallbackModel = stubModel('anthropic:claude-sonnet-4', {
      authMethod: 'api-key',
      generate: fallbackCalls,
    });
    const primaryModel = stubModel('openai:gpt-5', {
      includedInSubscription: true,
      authMethod: 'subscription',
      fallbackTriggers: ['quota', 'rate-limit'],
      fallbacks: [fallbackModel],
      outputTokensFor: (n) => n + 100,
      answerTokensFor: (n) => n - 50,
      generate: primaryCalls,
    });

    const skipped: Array<{ label: string; code: string }> = [];
    const wrapped = wrapModelWithCooldown(primaryModel, {
      tracker,
      workspaceId: 'ws-1',
      onCooldownSkip: ({ key, code }) => skipped.push({ label: key.label, code }),
    });

    expect(wrapped.includedInSubscription).toBe(true);
    expect(wrapped.authMethod).toBe('subscription');
    expect(wrapped.fallbackTriggers).toEqual(['quota', 'rate-limit']);
    expect(wrapped.outputTokensFor?.(500)).toBe(600);
    expect(wrapped.answerTokensFor?.(500)).toBe(450);

    // First call hits primary, fails with QUOTA, and opens cooldown.
    await expect(wrapped.generate(REQUEST)).rejects.toMatchObject({ code: 'QUOTA' });
    expect(primaryCalls).toHaveBeenCalledTimes(1);

    // Second call skips primary before hitting the underlying generate function.
    await expect(wrapped.generate(REQUEST)).rejects.toMatchObject({ code: 'QUOTA', provider: 'openai' });
    expect(primaryCalls).toHaveBeenCalledTimes(1);
    expect(skipped).toEqual([{ label: 'openai:gpt-5', code: 'QUOTA' }]);

    // Fallback model was also wrapped and can still answer while primary is cooling down.
    await expect(wrapped.fallbacks?.[0]?.generate(REQUEST)).resolves.toMatchObject({ text: 'fallback ok' });
    expect(fallbackCalls).toHaveBeenCalledTimes(1);

    // Explicit `@mergepilot review` (`force: true`) bypasses cooldown and clears it on success.
    const forced = wrapModelWithCooldown(primaryModel, { tracker, workspaceId: 'ws-1', force: true });
    await expect(forced.generate(REQUEST)).resolves.toMatchObject({ text: 'forced ok' });
    expect(primaryCalls).toHaveBeenCalledTimes(2);
    expect(tracker.check({ workspaceId: 'ws-1', label: 'openai:gpt-5', authMethod: 'subscription' })).toBeNull();
  });

  it('records TIMEOUT cooldown after 3 outer withCallTimeout expirations for both aborting and hanging adapters', async () => {
    const tracker = new ProviderCooldownTracker();
    let mode: 'abort-on-signal' | 'ignore-signal' = 'abort-on-signal';
    const adapterCalls = vi.fn<ReviewModel['generate']>().mockImplementation(
      (req) =>
        new Promise((_resolve, reject) => {
          if (mode === 'abort-on-signal') {
            req.signal?.addEventListener(
              'abort',
              () => reject(new LlmFailure({ code: 'ABORTED', provider: 'openai', message: 'aborted' })),
              { once: true },
            );
          }
        }),
    );

    const baseModel = stubModel('openai:gpt-5', { authMethod: 'subscription', generate: adapterCalls });
    const cooled = wrapModelWithCooldown(baseModel, { tracker, workspaceId: 'ws-timeout', callTimeoutMs: 30 });
    const timed = withCallTimeout(cooled, 30);

    await expect(timed.generate(REQUEST)).rejects.toMatchObject({ code: 'TIMEOUT' });
    mode = 'ignore-signal';
    await expect(timed.generate(REQUEST)).rejects.toMatchObject({ code: 'TIMEOUT' });
    await expect(timed.generate(REQUEST)).rejects.toMatchObject({ code: 'TIMEOUT' });

    const key = { workspaceId: 'ws-timeout', label: 'openai:gpt-5', authMethod: 'subscription' as const };
    expect(tracker.check(key)).toMatchObject({ code: 'TIMEOUT', remainingMs: expect.any(Number) });

    // Fourth call short-circuits immediately without invoking the underlying adapter.
    await expect(timed.generate(REQUEST)).rejects.toMatchObject({ code: 'TIMEOUT', provider: 'openai' });
    expect(adapterCalls).toHaveBeenCalledTimes(3);
  });

  it('does not record TIMEOUT cooldown when the caller aborts early before callTimeoutMs', async () => {
    const tracker = new ProviderCooldownTracker();
    const adapterCalls = vi.fn<ReviewModel['generate']>().mockImplementation(
      (req) =>
        new Promise((_resolve, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => reject(new LlmFailure({ code: 'ABORTED', provider: 'openai', message: 'aborted' })),
            { once: true },
          );
        }),
    );

    for (let i = 0; i < 3; i += 1) {
      const caller = new AbortController();
      const baseModel = stubModel('openai:gpt-5', { generate: adapterCalls });
      const cooled = wrapModelWithCooldown(baseModel, {
        tracker,
        workspaceId: 'ws-cancel',
        callTimeoutMs: 80,
        callerSignal: caller.signal,
      });
      const timed = withCallTimeout(cooled, 80);
      setTimeout(() => caller.abort(), 5);
      await expect(timed.generate({ ...REQUEST, signal: caller.signal })).rejects.toMatchObject({ code: 'ABORTED' });
    }

    expect(adapterCalls).toHaveBeenCalledTimes(3);
    expect(tracker.check({ workspaceId: 'ws-cancel', label: 'openai:gpt-5' })).toBeNull();
  });
});
