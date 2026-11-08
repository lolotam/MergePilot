import { reviewCorrelation } from '../core/review-correlation.js';
import {
  createReviewModel,
  LlmFailure,
  redactSecrets,
  REVIEW_LIMIT_DEFAULTS,
  type ApiProviderId,
  type ReviewModel,
  type Secret,
} from '@mergepilot/engine';
import {
  MAIN_BOT_SLOT,
  WorkspaceDeletedError,
  type ApiProvider,
  type FinishReviewRunOptions,
} from '../core/types.js';
import { terminalSubscriptionFailure } from '../credentials/subscription-resolution.js';
import { createSafeFetch, REVIEW_FETCH_LIMITS } from '../core/safe-fetch.js';
import { buildBotConfig } from './bot-config.js';
import { skillKeyOf } from './effective-config.js';
import { reviewOnlyOutcome, runBotReview, type BotFiles, type ReviewOnlyOutcome } from './bot-review-run.js';
import { executeReview } from './execute-review.js';
import { workspaceJudge } from './judge-setup.js';
import { customBaseUrlFor, fallbackChain, skippedFallbacksNote, type ModelChoice } from './model-choice.js';
import type { BotOutcome, BotRun, PanelContext } from './panel-types.js';
import { CursorWrites, loadRosters, rosterSecrets, rotationHandler, type KeyRotationDisclosure } from './key-roster.js';
import { addRedactionCredentials } from './redaction-credentials.js';
import { recordOf, type RecordPricing } from './run-record.js';
import { WorkspaceCredentialStore } from './workspace-credential-store.js';
import { wrapModelWithCooldown } from './provider-cooldown.js';
import type { ProcessReviewResult } from './types.js';
import { apiEquivalentPrice } from './api-equivalent.js';
import { admittedSubscription, apiPricedConfig, dualMethodsForProviders, withinAdmission } from './dual-method-review.js';

export const WORKSPACE_DELETED = 'workspace_deleted';

/** The model a bot reviews with: slot 1 may use the heavy-duty model; extra bots never do. */
export function botChoice(ctx: PanelContext, br: BotRun): ModelChoice {
  if (br.bot.slot === 1) return ctx.mainChoice;
  return { provider: br.bot.provider, model: br.bot.model, effort: br.bot.effort, heavy: false };
}

/**
 * Runs ONE bot end to end (ADR-0017): config, credentials, model chain, the review and its run
 * record. In separate mode (or for a lone main bot) it publishes its own review and finishes its
 * run; with `consensus` it only reviews, and the panel publishes and finishes the run later.
 * Never throws: a failure is recorded on this bot's run only.
 */
export async function runBot(ctx: PanelContext, br: BotRun, consensus?: BotFiles): Promise<BotOutcome> {
  const { deps, job, workspaceId, settings, logger } = ctx;
  const slot = br.bot.slot;
  const choice = botChoice(ctx, br);
  let credStore: WorkspaceCredentialStore | undefined;
  const cursorWrites = new CursorWrites();
  try {
    const fallbackList = fallbackChain(slot === MAIN_BOT_SLOT ? settings.fallback ?? [] : br.bot.fallback, choice);
    const allowedFallbacks = fallbackList.filter((entry) => !br.skipPaidFallbacks?.includes(entry.provider));
    const customBaseUrl = await customBaseUrlFor(
      deps.store,
      workspaceId,
      choice.provider,
      allowedFallbacks.map((f) => f.provider),
      deps.ssrfLookup,
    );
    // Slot 1's config (and its price) was built once by the shared steps; an extra bot prices its
    // own model and runs with its own call timeout override, never the main bot's.
    const builtConfig =
      slot === MAIN_BOT_SLOT
        ? ctx.mainConfig
        : await buildBotConfig(ctx.repoConfigResult, choice, fallbackList, settings, deps.store, skillKeyOf([br.bot]), br.bot.callTimeoutMs);
    const providerIds = [choice.provider, ...allowedFallbacks.map((fallback) => fallback.provider)];
    // Admitted free, every allowed provider stays on its subscription for the whole run
    // (ADR-0033, ADR-0035), whatever the default method or API keys become.
    const subscriptionOnly = br.admittedFree === true;
    const subscriptionOnlyProviders = new Set(subscriptionOnly ? providerIds : []);
    const dualMethods = withinAdmission(
      await dualMethodsForProviders(deps.credentials, workspaceId, providerIds, logger),
      br.admittedFree,
      subscriptionOnlyProviders,
    );
    const { effectiveConfig, rulesFiles, configHash, pricing: configuredPricing } = dualMethods[choice.provider as ApiProviderId]
      ? await apiPricedConfig(builtConfig, deps.store, settings, choice)
      : builtConfig;

    const effectiveAuth = await deps.credentials.getEffectiveAuthMethod?.(workspaceId, choice.provider as ApiProvider);
    const unavailableSubscriptions = new Set<string>();
    const onPrimaryUnavailable = (reason: string, details: { status?: number; oauthError?: string } = {}) => {
      if (unavailableSubscriptions.has(choice.provider)) return;
      unavailableSubscriptions.add(choice.provider);
      logger.warn({ event: 'credential.primary_unavailable', workspaceId, runId: br.run.id, provider: choice.provider, reason, ...details },
        'Primary subscription credential is unavailable; configured model fallbacks remain eligible');
    };
    let primarySecret: Secret | undefined;
    let primaryFailure: LlmFailure | undefined;
    try {
      if (subscriptionOnly) {
        primarySecret = await admittedSubscription(deps.credentials, workspaceId, choice.provider);
      } else if (effectiveAuth === 'api-key' && deps.credentials.resolveKeyRoster) {
        const roster = await deps.credentials.resolveKeyRoster(workspaceId, choice.provider as ApiProvider);
        if (!roster || roster.secrets.length === 0) {
          throw new Error(`No API key roster is available for provider "${choice.provider}"`);
        }
        const start = roster.startIndex >= 0 && roster.startIndex < roster.secrets.length ? roster.startIndex : 0;
        primarySecret = roster.secrets[start]!;
      } else {
        primarySecret = await deps.credentials.resolve(workspaceId, choice.provider as ApiProvider);
      }
    } catch (error) {
      // An API-key primary keeps today's error; only its subscription can be refused a refresh.
      if (!subscriptionOnly && effectiveAuth === 'api-key') throw error;
      const terminal = terminalSubscriptionFailure(error, choice.provider);
      if (!terminal) throw error;
      primaryFailure = new LlmFailure({ code: 'INVALID_CREDENTIAL', provider: choice.provider, message: terminal.message });
      onPrimaryUnavailable(terminal.reason, {
        ...(terminal.status !== undefined ? { status: terminal.status } : {}),
        ...(terminal.oauthError ? { oauthError: terminal.oauthError } : {}),
      });
    }
    credStore = new WorkspaceCredentialStore(workspaceId, deps.credentials, choice.provider as ApiProvider, primarySecret, { subscriptionOnlyProviders, primaryFailure, onPrimaryUnavailable });
    if (primaryFailure) {
      try {
        const stored = await deps.credentials.resolveForRedaction?.(workspaceId, choice.provider as ApiProvider);
        if (stored) credStore.addKnownSecrets([stored]);
      } catch {
        // An unreadable credential has no value available for redaction.
      }
    }
    await addRedactionCredentials(deps.credentials, workspaceId,
      [...subscriptionOnlyProviders, ...(br.skipPaidFallbacks ?? []), ...(primaryFailure ? [choice.provider] : [])], choice.provider, credStore);
    const rotationEvents: KeyRotationDisclosure[] = [];
    const makeRotationHandler = (keyIds: Readonly<Record<string, readonly string[]>>) =>
      rotationHandler(rotationEvents, deps.credentials, workspaceId, logger, keyIds, cursorWrites);
    const judgeSetup = await workspaceJudge(settings, workspaceId, deps.credentials, logger, {
      jobId: job.deliveryId,
      runId: br.run.id,
      fetch: deps.judgeFetch,
      priceLookup: ctx.judgePrices,
      makeRotationHandler,
      unavailableSubscriptions,
    });
    credStore.addKnownSecrets(judgeSetup.secrets);

    let model: ReviewModel;
    if (deps.createModelForProvider && primarySecret) {
      model = await deps.createModelForProvider(effectiveConfig, primarySecret);
    } else {
      // No key roster for a subscription-only provider: the engine would rotate over paid keys.
      const rosterProviders = providerIds.filter((provider) => !subscriptionOnlyProviders.has(provider) &&
        !(primaryFailure && provider === choice.provider && !dualMethods[provider as ApiProviderId]));
      const { rosters, keyIds } = await loadRosters(deps.credentials, workspaceId, rosterProviders, choice.provider, logger, dualMethods);
      credStore.addKnownSecrets(rosterSecrets(rosters));
      model = await createReviewModel(effectiveConfig, credStore, {
        cwd: process.cwd(),
        primarySubscriptionFailure: primaryFailure,
        keyRosters: rosters,
        onKeyRotation: makeRotationHandler(keyIds),
        dualMethods,
        skipFallback: (entry) => br.skipPaidFallbacks?.includes(entry.provider)
          ? 'skipped: the review was admitted free under the monthly budget'
          : undefined,
        ...(customBaseUrl
          ? { customBaseUrl, customFetch: deps.customFetch ?? createSafeFetch({ lookup: deps.ssrfLookup, ...REVIEW_FETCH_LIMITS }) }
          : {}),
      });
    }
    if (deps.providerCooldown) {
      model = wrapModelWithCooldown(model, {
        tracker: deps.providerCooldown,
        workspaceId,
        force: job.force,
        callTimeoutMs: effectiveConfig.review.callTimeoutMs ?? REVIEW_LIMIT_DEFAULTS.callTimeoutMs,
        onCooldownSkip: ({ key, code, remainingMs }) => {
          deps.log?.(`Skipping ${key.label} during ${code} cooldown (${Math.ceil(remainingMs / 1000)}s left)`);
          logger.info(
            { event: 'provider.cooldown_skip', workspaceId, jobId: job.deliveryId, label: key.label, authMethod: key.authMethod, code, remainingMs },
            `Skipping ${key.label} while ${code} cooldown is active`,
          );
        },
      });
    }
    const apiPrice = await apiEquivalentPrice(deps.store, settings, model, choice, configuredPricing).catch((error: unknown) => {
      // Display only: a price lookup that fails leaves the run without an equivalent, never failed.
      logger.warn(
        { event: 'review.api_equivalent_failed', ...reviewCorrelation(job), runId: br.run.id, error: error instanceof Error ? error.name : 'unknown' },
        'Could not price the API-equivalent; the run shows none',
      );
      return undefined;
    });
    // A configured fallback left out (no key, or a custom URL that failed the SSRF check) is
    // disclosed in the log and on the run record; it is never called.
    const recordPricing: RecordPricing = {
      pricing: configuredPricing,
      apiPrice,
      rotation: rotationEvents,
      onSubscription: model.includedInSubscription === true,
    };
    const skippedNote = skippedFallbacksNote(model);
    if (skippedNote) deps.log?.(skippedNote);

    const knownSecrets = credStore.getKnownSecrets();
    const params = {
      client: ctx.client,
      owner: ctx.owner,
      repo: ctx.repo,
      pullNumber: job.pullNumber,
      headSha: job.headSha,
      baseSha: job.baseSha,
      prTitle: ctx.prTitle,
      prBody: ctx.prBody,
      config: effectiveConfig,
      configHash,
      rulesFiles,
      model,
      knownSecrets,
      publisherLogin: ctx.publisherLogin,
      publisherSlot: ctx.publisherSlot,
      ...(deps.log ? { log: deps.log } : {}),
      judge: judgeSetup.judge,
      explore: br.bot.exploreEnabled,
      ...(slot !== MAIN_BOT_SLOT ? { botSlot: slot } : {}),
      ...(ctx.panelActive || slot !== MAIN_BOT_SLOT ? { prFiles: ctx.prFiles } : {}),
      ...(job.force ? { force: true } : {}),
      ...(br.bot.skill ? { skill: { name: br.bot.skill.name, content: br.bot.skill.content } } : {}),
    };

    const onReviewed = async (status: 'completed' | 'failed' | 'skipped') => {
      if (!br.run.attemptId) return;
      try {
        await deps.store.recordReviewProgress(workspaceId, br.run.id, br.run.attemptId, { status, finishedAt: new Date().toISOString() });
      } catch (error) {
        if (error instanceof WorkspaceDeletedError) throw error;
        // Auxiliary dashboard metadata must not suppress a completed review's publication.
        // Log identifiers only: database errors can contain credentials or connection URLs.
        logger.warn({ event: 'review.progress_write_failed', workspaceId, runId: br.run.id }, 'Could not persist bot review progress');
      }
    };
    if (consensus) {
      const outcome = reviewOnlyOutcome(
        await runBotReview({ ...params, prFiles: consensus.prFiles, selection: consensus.selection }),
        { knownSecrets, judge: judgeSetup.judge },
      );
      await onReviewed(outcome.outcome === 'skipped-budget' ? 'skipped' : outcome.outcome);
      await cursorWrites.flush();
      const record = await recordOf(ctx, br, choice, outcome, judgeSetup, credStore.getKnownSecrets(), skippedNote, recordPricing);
      if (outcome.fallback) {
        const { from, code, detail: why } = outcome.fallback;
        deps.log?.(`Fallback used: ${from} failed (${code})${why ? `: ${why}` : ''}`);
      }
      return { slot, result: record.result, pending: { ...record, outcome, knownSecrets: credStore.getKnownSecrets() } };
    }

    const reviewResult = await executeReview({
      onReviewed,
      ...params,
      // A lone extra shows its identity too: its slot owns the review when main is off (migration 0021).
      ...(ctx.panelActive || br.bot.skill || br.bot.slot !== MAIN_BOT_SLOT
        ? {
            identity: {
              name: br.bot.name,
              logo: br.bot.logo,
              modelLabel: `${choice.provider}:${choice.model}`,
              baseUrl: ctx.baseUrl,
              ...(br.bot.skill ? { skill: br.bot.skill.name } : {}),
            },
          }
        : {}),
    });
    await cursorWrites.flush();
    const record = await recordOf(ctx, br, choice, reviewResult, judgeSetup, credStore.getKnownSecrets(), skippedNote, recordPricing);
    record.finish.reviewUrl = reviewResult.reviewUrl ?? null;
    await finishBotRun(ctx, br, record.finish, reviewResult.runResult);
    return { slot, result: record.result, findings: record.finish.findingsCount ?? 0 };
  } catch (error) {
    await cursorWrites.flush();
    return { slot, result: await failBotRun(ctx, br, error, credStore?.getKnownSecrets() ?? [], choice) };
  }
}

/** Records a reviewed bot's run and logs `job.end` (with the bot slot when the panel is active). */
export async function finishBotRun(
  ctx: PanelContext,
  br: BotRun,
  finish: FinishReviewRunOptions,
  runResult: ReviewOnlyOutcome['runResult'],
): Promise<void> {
  await ctx.deps.store.finishReviewRun(ctx.workspaceId, br.run.id, finish);
  br.stopHeartbeat();
  const usage = runResult && runResult.status !== 'skipped-budget' ? runResult.usage : undefined;
  ctx.logger.info({
    event: 'job.end', ...reviewCorrelation(ctx.job), runId: br.run.id, status: finish.status,
    botSlot: br.bot.slot,
    provider: finish.provider, model: finish.model, fallbackFrom: finish.fallbackFrom ?? null,
    // A method fallback (ADR-0027), on failed runs too: the two methods and the failure kind, never a secret.
    ...(runResult && runResult.status !== 'skipped-budget' && runResult.fallbackFromMethod
      ? { fallbackFromMethod: runResult.fallbackFromMethod, modelUsedMethod: runResult.modelUsedMethod, fallbackCode: runResult.fallbackCode }
      : {}),
    findingsCount: finish.findingsCount ?? 0, inputTokens: usage?.inputTokens ?? 0, outputTokens: usage?.outputTokens ?? 0,
    cost: finish.costUsd, durationMs: Math.round(performance.now() - ctx.startTime), reviewUrl: finish.reviewUrl ?? null,
  }, `Review job ${ctx.job.deliveryId} finished with status ${finish.status}`);
  if (runResult?.status === 'failed' && runResult.answerAttempts) {
    // What the model said instead of the JSON: logs only, never the dashboard or the PR.
    ctx.logger.warn({
      event: 'review.unusable-answer', ...reviewCorrelation(ctx.job), runId: br.run.id,
      botSlot: br.bot.slot,
      provider: finish.provider, model: finish.model, attempts: runResult.answerAttempts,
    }, `Review job ${ctx.job.deliveryId}: the model answered without the JSON asked for`);
  }
  if (runResult?.status === 'completed' && runResult.answerAttempts) {
    // A summary without the findings list, even after the reminder (ADR-0011): logs only.
    ctx.logger.warn({
      event: 'review.findings-list-missing', ...reviewCorrelation(ctx.job), runId: br.run.id,
      botSlot: br.bot.slot,
      provider: finish.provider, model: finish.model, attempts: runResult.answerAttempts,
    }, `Review job ${ctx.job.deliveryId}: the model answered without a findings list`);
  }
}

/**
 * Records a bot's run as failed (or skipped when the workspace was deleted), with a redacted
 * detail, and returns the result the job would report for it.
 */
export async function failBotRun(
  ctx: Pick<PanelContext, 'deps' | 'logger' | 'job' | 'workspaceId'>,
  br: BotRun,
  error: unknown,
  knownSecrets: Secret[],
  choice: Pick<ModelChoice, 'provider' | 'model' | 'effort'>,
): Promise<ProcessReviewResult> {
  const { deps, logger, job, workspaceId } = ctx;
  try {
    if (error instanceof WorkspaceDeletedError) {
      const message = `Review job ${job.deliveryId} skipped: workspace ${workspaceId} was deleted`;
      deps.log?.(message);
      logger.info({ event: 'job.skipped', ...reviewCorrelation(job), runId: br.run.id, botSlot: br.bot.slot, reason: WORKSPACE_DELETED, workspaceId }, message);
      await deps.store.finishReviewRun(workspaceId, br.run.id, { status: 'skipped', costUsd: null, detail: WORKSPACE_DELETED });
      return { status: 'skipped', detail: WORKSPACE_DELETED };
    }
    const rawMessage = error instanceof Error ? error.message : String(error);
    const redactedDetail = redactSecrets(rawMessage, knownSecrets).text.slice(0, 500);
    const code: unknown = error instanceof Error ? (error as { code?: unknown }).code : undefined;
    const failureCode = typeof code === 'string' ? code : error instanceof Error ? error.name : 'UNKNOWN_ERROR';

    deps.log?.(`Review job ${job.deliveryId} failed: ${redactedDetail}`);
    logger.error({
      event: 'job.failed', ...reviewCorrelation(job), runId: br.run.id,
      botSlot: br.bot.slot, workspace: workspaceId, failureCode, message: redactedDetail,
    }, `Review job ${job.deliveryId} failed: ${redactedDetail}`);

    await deps.store.finishReviewRun(workspaceId, br.run.id, {
      status: 'failed',
      costUsd: null,
      detail: redactedDetail,
      provider: choice.provider,
      model: choice.model,
      effort: choice.effort,
    });
    return { status: 'failed', detail: redactedDetail };
  } finally {
    br.stopHeartbeat();
  }
}
