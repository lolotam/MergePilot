import type { ReviewJob } from './types.js';

/** Allowlisted identifiers only; never spread a job into a log record. */
export function reviewCorrelation(job: ReviewJob) {
  return { jobId: job.deliveryId, repo: job.repoFullName, pullNumber: job.pullNumber, headSha: job.headSha };
}

/** Lead run fields plus all terminated sibling runs when a multi-bot panel skips together. */
export function skippedRunFields(
  runs: ReadonlyArray<{ run: { id: string }; bot: { slot: number } }>,
  lead: { run: { id: string }; bot: { slot: number } },
) {
  return {
    runId: lead.run.id,
    botSlot: lead.bot.slot,
    ...(runs.length > 1
      ? { runs: runs.map((br) => ({ runId: br.run.id, botSlot: br.bot.slot })) }
      : {}),
  };
}
