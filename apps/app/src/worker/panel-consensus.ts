import { reviewCorrelation } from '../core/review-correlation.js';
import {
  describeAnsweredBy,
  hasJudgeUse,
  notShownArtifactLabels,
  type VerifyRejectedFinding,
} from '@mergepilot/engine';
import {
  botFindingsFates,
  capConsensusClusters,
  dedupeJudgeOf,
  deduplicateFindings,
  judgeBudgetLeft,
  mergeContextDisclosures,
  mergePanelFindings,
  promoteSurvivingCluster,
  publishReview,
  renderPanelSummary,
  reviewScopeOf,
  withFoundBy,
  type ConsensusCluster,
  type PanelBotFindings,
  type PanelBotRow,
} from '@mergepilot/github';
import { MAIN_BOT_SLOT } from '../core/types.js';
import type { BotFiles } from './bot-review-run.js';
import { capturingReviewUrl, reviewUrlOf } from './execute-review.js';
import { workspaceJudge } from './judge-setup.js';
import type { BotOutcome, BotRun, PanelBot, PanelContext } from './panel-types.js';

export interface ConsensusPublish {
  /** The merged review's link; null when nothing was published. */
  reviewUrl: string | null;
}

/**
 * Consensus mode (ADR-0017): merges the findings of every bot that completed, drops what is
 * below the minimum agreement (except critical and high, and listed in the summary), keeps at
 * most `review.maxFindings` of the rest (the others are listed too; ADR-0033), and publishes one
 * review as slot 1 under «Review panel». Publishes nothing when no bot completed.
 * The judge's same-issue cost is added to the record of the bot whose run carries the review
 * (slot 1 when it completed, otherwise the lowest completed slot).
 */
export async function publishConsensus(
  ctx: PanelContext,
  runs: BotRun[],
  outcomes: BotOutcome[],
  noKey: PanelBot[],
  files: BotFiles,
): Promise<ConsensusPublish> {
  const { settings, logger, job } = ctx;
  const language = settings.language;
  const completed = runs.flatMap((br) => {
    const pending = outcomes.find((o) => o.slot === br.bot.slot)?.pending;
    const rr = pending?.outcome.runResult;
    return pending && pending.finish.status === 'completed' && rr?.status === 'completed' ? [{ br, pending, rr }] : [];
  });
  if (completed.length === 0) {
    logger.info({ event: 'panel.publish', ...reviewCorrelation(job), mode: 'consensus', publicationStatus: 'not-attempted', findings: 0 }, 'Reviewer panel: no bot completed; nothing published');
    return { reviewUrl: null };
  }

  const knownSecrets = completed.flatMap((c) => c.pending.knownSecrets);
  const holder = completed.find((c) => c.br.bot.slot === MAIN_BOT_SLOT) ?? completed[0]!;
  // The job fixes the publication slot before any bot runs: even when that bot fails and another
  // completes, the review keeps its identity (migration 0021).
  const publisherSlot = ctx.publisherSlot;
  const judgeSetup = await workspaceJudge(settings, ctx.workspaceId, ctx.deps.credentials, logger, {
    jobId: job.deliveryId,
    runId: holder.br.run.id,
    fetch: ctx.deps.judgeFetch,
    priceLookup: ctx.judgePrices,
  });
  knownSecrets.push(...judgeSetup.secrets);
  const judge = judgeSetup.judge;
  const budget = () => judgeBudgetLeft(ctx.mainConfig.effectiveConfig, undefined, judge);
  // Each judge use is opt-in (ADR-0015 multi-use): "same issue?" across bots needs `consensus`,
  // the check against slot 1's earlier comments needs `dedupe`.
  const consensusJudge = judge && hasJudgeUse(judge.uses, 'consensus') ? judge.judge : undefined;
  const dedupeJudge = dedupeJudgeOf(judge);

  const botFindings: PanelBotFindings[] = completed.map(({ br, rr }) => ({
    slot: br.bot.slot,
    name: br.bot.name,
    inline: rr.inline,
    summaryOnly: rr.summaryOnly,
    rejected: rr.verifyRejectedFindings ?? [],
  }));
  const merge = await mergePanelFindings({
    bots: botFindings,
    minAgreement: settings.panelMinAgreement ?? 1,
    // The findings limit is applied below, after the clusters already published are dropped.
    judge: consensusJudge,
    knownSecrets,
    maxUsd: consensusJudge ? budget() : undefined,
  });
  // Taken before the dedupe: each answered request replaces `answeredBy`, and the summary line is
  // about the merge's own same-issue question only.
  const mergeAnsweredBy = merge.semantic && merge.semantic.checked > 0 ? judge?.judge.report().answeredBy : undefined;
  const inlineClusters = merge.kept.filter((c) => c.kind === 'inline');
  const inlineOf = new Map(
    inlineClusters.map((c) => [c, withFoundBy(c, merge.total, language)] as const),
  );
  // Check all representatives ahead of distant fallback members so fallbacks cannot consume
  // semantic-dedupe judge slots before later representatives.
  const dedupeInputs = [
    ...inlineClusters.map((c) => inlineOf.get(c)!),
    ...inlineClusters.flatMap((c) => (c.distantMembers ?? []).map((member) => member.finding)),
  ];
  const deduped = await deduplicateFindings(ctx.client, {
    owner: ctx.owner,
    repo: ctx.repo,
    pull_number: job.pullNumber,
    headSha: job.headSha,
    publisherLogin: ctx.publisherLogin,
    findings: dedupeInputs,
    judge: dedupeJudge,
    knownSecrets,
    maxUsd: dedupeJudge ? budget() : undefined,
    botSlot: publisherSlot,
  });
  const judgeReport = judge?.judge.report();
  // The dedupe's request was the last one, so the final report names the entry that answered it.
  // `checked` counts answered pairs: the check is one all-or-nothing request, and a failed one
  // reports 0 with its `unavailable` code (`judgeSameIssue`).
  const dedupeAnsweredBy = deduped.semantic && deduped.semantic.checked > 0 ? judgeReport?.answeredBy : undefined;
  addJudgeUsage(holder.pending, judgeReport);
  // One published review: the findings limit is for the merged total, not each bot (ADR-0033). It
  // is applied to what survives the dedupe, so no slot goes to a finding already on the PR.
  const notYetPosted = new Set(deduped.kept);
  const survivors: ConsensusCluster[] = [];
  const alreadyPosted: ConsensusCluster[] = [];
  for (const cluster of merge.kept) {
    if (cluster.kind === 'summaryOnly' || notYetPosted.has(inlineOf.get(cluster)!)) {
      survivors.push(cluster);
      continue;
    }
    const promoted = promoteSurvivingCluster(cluster, notYetPosted);
    if (promoted) {
      inlineOf.set(promoted, withFoundBy(promoted, merge.total, language));
      survivors.push(promoted);
    } else {
      alreadyPosted.push(cluster);
    }
  }
  const capped = capConsensusClusters(survivors, ctx.mainConfig.effectiveConfig.review.maxFindings);
  const published = { ...merge, kept: capped.kept, overLimit: capped.overLimit };
  // Where each bot's table count went, so a count above what it published is explained.
  const findingsFates = botFindingsFates(botFindings, {
    published: capped.kept,
    below: merge.below,
    overLimit: capped.overLimit,
    alreadyPosted,
  });
  const inline = capped.kept.flatMap((c) => (c.kind === 'inline' ? [inlineOf.get(c)!] : []));

  const rows: PanelBotRow[] = [
    ...runs.map((br) => row(br.bot, outcomes.find((o) => o.slot === br.bot.slot))),
    ...noKey.map((bot) => ({
      slot: bot.slot, name: bot.name, logo: bot.logo, modelLabel: `${bot.provider}:${bot.model}`, status: 'skipped' as const,
      ...(bot.skill ? { skill: bot.skill.name } : {}),
    })),
  ].sort((a, b) => a.slot - b.slot);
  // The panel's review is complete only when every bot that ran completed: a bot that failed
  // never looked at these changes, so the head must not count as reviewed for the whole panel.
  const incompleteReasons = [
    ...completed.flatMap(({ br, rr }) =>
      rr.complete ? [] : [`${br.bot.name}: ${rr.result.incompleteReasons.join('; ') || 'incomplete'}`],
    ),
    ...rows
      .filter((r) => r.status === 'failed')
      .map((r) => (r.failureCode ? `${r.name}: did not complete (${r.failureCode})` : `${r.name}: did not complete`)),
  ];
  const explorations = runs.flatMap(({ bot }) => {
    const exploration = outcomes.find((outcome) => outcome.slot === bot.slot)?.pending?.outcome.exploration;
    return exploration ? [{ ...exploration, bot: bot.name }] : [];
  });
  // Rejected copies a cluster took in are disclosed with that cluster, not as rejections (ADR-0050).
  const incorporated = [...merge.kept, ...merge.below, ...merge.overLimit].flatMap((cluster) => cluster.rejectedBy ?? []);
  const summaryMarkdown = renderPanelSummary({
    language,
    baseUrl: ctx.baseUrl,
    bots: rows,
    merge: published,
    minAgreement: settings.panelMinAgreement ?? 1,
    inlineCount: inline.length,
    scope: reviewScopeOf(files.selection),
    incompleteReasons,
    judgeUnavailable: merge.semantic?.unavailable,
    // Which judge entry answered the merge's question, so a fallback that answered is disclosed (ADR-0015).
    judgeAnsweredBy: mergeAnsweredBy ? describeAnsweredBy(mergeAnsweredBy) : undefined,
    dedupeJudgeAnsweredBy: dedupeAnsweredBy ? describeAnsweredBy(dedupeAnsweredBy) : undefined,
    dedupeJudgeUnavailable: deduped.semantic?.unavailable,
    verifyRejected: completed.flatMap(({ br, rr }) =>
      (rr.verifyRejected ?? []).filter((f) => !isIncorporated(f, br.bot.slot, incorporated)).map((f) => ({ ...f, bot: br.bot.name })),
    ),
    rulesLeftOut: [...new Set(completed.flatMap(({ pending }) => pending.outcome.rulesLeftOut ?? []))],
    notShownArtifacts: notShownArtifactLabels(files.selection.files, {
      exclude: ctx.mainConfig.effectiveConfig.review.exclude,
      knownSecrets,
    }),
    context: mergeContextDisclosures(completed.map(({ pending }) => pending.outcome.context)),
    explorations,
    outputLimits: completed.flatMap(({ br, rr }) => (rr.outputLimit ? [{ ...rr.outputLimit, bot: br.bot.name }] : [])),
    findingsFates,
  });

  const capture = capturingReviewUrl(ctx.client);
  const publish = await publishReview(capture.client, {
    owner: ctx.owner,
    repo: ctx.repo,
    pull_number: job.pullNumber,
    expectedHeadSha: job.headSha,
    summaryMarkdown,
    inline,
    configHash: ctx.mainConfig.configHash,
    language,
    suggestionsAsCode: false,
    publisherLogin: ctx.publisherLogin,
    partial: incompleteReasons.length > 0,
    alreadyDeduplicated: true,
    botSlot: publisherSlot,
    ...(job.force ? { force: true } : {}),
  });
  ctx.deps.log?.(`Review panel publication outcome: ${publish.status}`);
  const findings = inline.length + capped.kept.filter((c) => c.kind === 'summaryOnly').length;
  logger.info({ event: 'panel.publish', ...reviewCorrelation(job), mode: 'consensus', runId: holder.br.run.id, botSlot: holder.br.bot.slot, publicationStatus: publish.status, findings }, `Reviewer panel publication outcome: ${publish.status}`);
  return { reviewUrl: reviewUrlOf(publish, capture.url(), { owner: ctx.owner, repo: ctx.repo, pullNumber: job.pullNumber }) };
}

/** Whether a bot's listed rejection is one of the copies a cluster took in. */
function isIncorporated(
  listed: VerifyRejectedFinding,
  slot: number,
  incorporated: NonNullable<ConsensusCluster['rejectedBy']>,
): boolean {
  return incorporated.some(
    ({ slot: s, finding: f }) => s === slot && f.title === listed.title && f.path === listed.path && f.line === listed.line,
  );
}

const KNOWN_FAILURE_CODE_RE = /\b(RATE_LIMIT|QUOTA|TIMEOUT|SERVER|NETWORK|INVALID_CREDENTIAL|BAD_REQUEST|CONTENT_FILTER)\b/;

function failureCodeOf(outcome: BotOutcome | undefined): string | undefined {
  const runResult = outcome?.pending?.outcome.runResult;
  if (runResult?.status === 'failed') {
    const code = KNOWN_FAILURE_CODE_RE.exec(runResult.reason)?.[1];
    if (code) return code;
  }
  const detail = outcome?.pending?.finish?.detail ?? outcome?.result.detail ?? '';
  return KNOWN_FAILURE_CODE_RE.exec(detail)?.[1];
}

function row(bot: PanelBot, outcome: BotOutcome | undefined): PanelBotRow {
  const finish = outcome?.pending?.finish;
  const status = finish?.status ?? outcome?.result.status ?? 'failed';
  // The bot's own run result, read once: its summary and what it withheld (ADR-0042).
  const runResult = outcome?.pending?.outcome.runResult;
  const completed = runResult?.status === 'completed' ? runResult : undefined;
  const verificationSkipped = completed?.result.incompleteReasons.some((r) => r.startsWith('verification skipped:')) || undefined;
  const failureCode = status === 'failed' ? failureCodeOf(outcome) : undefined;
  return {
    slot: bot.slot,
    name: bot.name,
    logo: bot.logo,
    modelLabel: outcome?.pending?.modelLabel ?? `${bot.provider}:${bot.model}`,
    status: status === 'completed' || status === 'skipped' ? status : 'failed',
    findings: finish?.findingsCount ?? null,
    costUsd: finish?.costUsd ?? null,
    summary: completed?.summary,
    withheld: completed?.withheld,
    fallback: outcome?.pending?.outcome.fallback,
    ...(verificationSkipped ? { verificationSkipped } : {}),
    ...(failureCode ? { failureCode } : {}),
    ...(bot.skill ? { skill: bot.skill.name } : {}),
  };
}

/** Adds the merge judge's tokens and known cost to the record of the bot carrying the review. */
function addJudgeUsage(
  pending: NonNullable<BotOutcome['pending']>,
  report: { attempts: unknown[]; inputTokens: number; outputTokens: number; costUsd?: number | undefined } | undefined,
): void {
  if (!report || report.attempts.length === 0) return;
  const finish = pending.finish;
  // Known only when both parts are: an unpriced bot run or an unpriced judge leaves it unknown.
  finish.costUsd =
    finish.costUsd === null || finish.costUsd === undefined || report.costUsd === undefined
      ? null
      : finish.costUsd + report.costUsd;
  const usage = finish.result?.usage;
  if (finish.result && usage) {
    finish.result = {
      ...finish.result,
      usage: { inputTokens: usage.inputTokens + report.inputTokens, outputTokens: usage.outputTokens + report.outputTokens },
    };
  }
}
