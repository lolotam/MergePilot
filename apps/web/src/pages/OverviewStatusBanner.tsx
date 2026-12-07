import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { AlertTriangle, ArrowUpRight, PauseCircle, XCircle } from 'lucide-react';
import type { ReviewerBotDto, ReviewRun, Settings } from '@mergepilot/app/contract';
import { useI18n } from '../i18n/context.js';

export interface OverviewStatusBannerProps {
  workspaceId: string;
  settings?: Pick<Settings, 'botsEnabled' | 'mainBotActive'> | null | undefined;
  bots?: readonly Pick<ReviewerBotDto, 'active'>[] | undefined;
  runs?:
    | readonly Pick<ReviewRun, 'id' | 'status' | 'detail' | 'provider' | 'createdAt' | 'finishedAt'>[]
    | undefined;
}

const QUOTA_OR_RATE_LIMIT_RE =
  /\b(QUOTA|QUOTA_EXHAUSTED_ALL_KEYS|RATE_LIMIT)\b|quota|rate[- ]limit|credit balance|insufficient[_ ]quota|billing/i;
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
const FAILED_STREAK_THRESHOLD = 3;

interface AlertSpec {
  id: string;
  tone: 'amber' | 'red';
  icon: ReactNode;
  title: string;
  description: string;
  to: string;
  actionLabel: string;
}

function parseRunMs(run: Pick<ReviewRun, 'createdAt' | 'finishedAt'>): number | null {
  const raw = run.finishedAt ?? run.createdAt;
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function orderedFinishedRuns(
  runs: NonNullable<OverviewStatusBannerProps['runs']>,
): Array<NonNullable<OverviewStatusBannerProps['runs']>[number]> {
  const finished = runs.filter((run) => run.status === 'completed' || run.status === 'failed');
  return [...finished].sort((a, b) => {
    const aMs = parseRunMs(a);
    const bMs = parseRunMs(b);
    if (aMs !== null && bMs !== null && aMs !== bMs) return bMs - aMs;
    return 0;
  });
}

function activeQuotaProviders(
  finishedRuns: ReadonlyArray<NonNullable<OverviewStatusBannerProps['runs']>[number]>,
): string[] {
  let newestMs: number | null = null;
  const latestByProvider = new Map<string, (typeof finishedRuns)[number]>();

  for (const run of finishedRuns) {
    const ms = parseRunMs(run);
    if (ms !== null && (newestMs === null || ms > newestMs)) newestMs = ms;
    const providerKey = run.provider ?? 'unknown';
    if (!latestByProvider.has(providerKey)) {
      latestByProvider.set(providerKey, run);
    }
  }

  const affected: string[] = [];
  for (const [provider, run] of latestByProvider) {
    if (run.status !== 'failed') continue;
    if (!run.detail || !QUOTA_OR_RATE_LIMIT_RE.test(run.detail)) continue;
    const runMs = parseRunMs(run);
    if (newestMs !== null && runMs !== null && newestMs - runMs > RECENT_WINDOW_MS) continue;
    affected.push(provider);
  }
  return affected;
}

function consecutiveFailureStreak(
  finishedRuns: ReadonlyArray<NonNullable<OverviewStatusBannerProps['runs']>[number]>,
): number {
  let streak = 0;
  for (const run of finishedRuns) {
    if (run.status === 'failed') streak += 1;
    else break;
  }
  return streak;
}

const TONE_CLASSES: Record<AlertSpec['tone'], string> = {
  amber:
    'border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/30 text-amber-900 dark:text-amber-100',
  red:
    'border-red-200 dark:border-red-900/60 bg-red-50/70 dark:bg-red-950/30 text-red-900 dark:text-red-100',
};

const ICON_TONE_CLASSES: Record<AlertSpec['tone'], string> = {
  amber: 'bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300',
  red: 'bg-red-100 dark:bg-red-900/50 text-red-700 dark:text-red-300',
};

/**
 * Surfaces actionable workspace health warnings at the top of the overview page:
 * paused automation, recent provider quota/rate-limit exhaustion, or repeated failures.
 */
export function OverviewStatusBanner({ workspaceId, settings, bots, runs = [] }: OverviewStatusBannerProps) {
  const { t } = useI18n();
  const alerts: AlertSpec[] = [];

  const pausedAll =
    settings?.botsEnabled === false ||
    (settings?.mainBotActive === false && bots !== undefined && bots.every((bot) => !bot.active));
  if (pausedAll) {
    alerts.push({
      id: 'paused',
      tone: 'amber',
      icon: <PauseCircle className="w-4 h-4" />,
      title: t('overviewPausedTitle'),
      description: t('overviewPausedDesc'),
      to: `/w/${workspaceId}/settings`,
      actionLabel: t('overviewOpenSettings'),
    });
  }

  const finished = orderedFinishedRuns(runs);
  const quotaProviders = activeQuotaProviders(finished);
  if (quotaProviders.length > 0) {
    alerts.push({
      id: 'quota',
      tone: 'amber',
      icon: <AlertTriangle className="w-4 h-4" />,
      title: t('overviewQuotaTitle'),
      description: t('overviewQuotaDesc').replace('{provider}', quotaProviders.join(', ')),
      to: `/w/${workspaceId}/settings`,
      actionLabel: t('overviewOpenSettings'),
    });
  }

  const failedStreak = consecutiveFailureStreak(finished);
  if (failedStreak >= FAILED_STREAK_THRESHOLD) {
    alerts.push({
      id: 'failed-streak',
      tone: 'red',
      icon: <XCircle className="w-4 h-4" />,
      title: t('overviewFailedStreakTitle'),
      description: t('overviewFailedStreakDesc').replace('{count}', String(failedStreak)),
      to: `/w/${workspaceId}/runs`,
      actionLabel: t('overviewOpenRuns'),
    });
  }

  if (alerts.length === 0) return null;

  return (
    <section aria-label="Workspace health" className="flex flex-col gap-3">
      {alerts.map((alert) => (
        <div
          key={alert.id}
          role="status"
          className={`p-4 rounded-[10px] border shadow-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 ${TONE_CLASSES[alert.tone]}`}
        >
          <div className="flex items-start gap-3">
            <div className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 ${ICON_TONE_CLASSES[alert.tone]}`}>
              {alert.icon}
            </div>
            <div>
              <h2 className="text-sm font-bold">{alert.title}</h2>
              <p className="text-xs opacity-90 mt-0.5 leading-relaxed">{alert.description}</p>
            </div>
          </div>

          <Link
            to={alert.to}
            className="inline-flex items-center justify-center gap-1.5 py-1.5 px-3.5 rounded-full border border-current/25 bg-white/75 dark:bg-ink-900/60 text-xs font-semibold hover:bg-white dark:hover:bg-ink-900 transition-colors shrink-0"
          >
            <span>{alert.actionLabel}</span>
            <ArrowUpRight className="w-3.5 h-3.5" />
          </Link>
        </div>
      ))}
    </section>
  );
}
