import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { ReviewerBotDto, ReviewRun, Settings } from '@mergepilot/app/contract';
import { I18nProvider } from '../i18n/context.js';
import { OverviewStatusBanner, type OverviewStatusBannerProps } from './OverviewStatusBanner.js';

function makeRun(overrides: Partial<ReviewRun> = {}): Pick<
  ReviewRun,
  'id' | 'status' | 'detail' | 'provider' | 'createdAt' | 'finishedAt'
> {
  return {
    id: overrides.id ?? 'run-1',
    status: overrides.status ?? 'completed',
    detail: overrides.detail ?? null,
    provider: overrides.provider ?? 'openai',
    createdAt: overrides.createdAt ?? '2026-12-07T10:00:00.000Z',
    finishedAt: overrides.finishedAt ?? '2026-12-07T10:01:00.000Z',
  };
}

function makeBot(active: boolean): Pick<ReviewerBotDto, 'active'> {
  return { active };
}

const DEFAULT_NOW = () => Date.parse('2026-12-07T15:00:00.000Z');

function renderBanner(props: Partial<OverviewStatusBannerProps> = {}) {
  return render(
    <I18nProvider initialLanguage="en">
      <MemoryRouter>
        <OverviewStatusBanner workspaceId="ws-1" now={DEFAULT_NOW} {...props} />
      </MemoryRouter>
    </I18nProvider>,
  );
}

describe('OverviewStatusBanner', () => {
  it('renders nothing when workspace bots and recent runs are healthy', () => {
    const { container } = renderBanner({
      settings: { botsEnabled: true, mainBotActive: true } as Pick<Settings, 'botsEnabled' | 'mainBotActive'>,
      bots: [makeBot(true)],
      runs: [
        makeRun({ id: 'r-2', status: 'completed', finishedAt: '2026-12-07T11:00:00.000Z' }),
        makeRun({ id: 'r-1', status: 'failed', detail: 'SERVER error', finishedAt: '2026-12-07T09:00:00.000Z' }),
      ],
    });

    expect(container.firstChild).toBeNull();
  });

  it('renders paused banner when botsEnabled is false or when main and extra bots are all inactive', () => {
    const first = renderBanner({
      settings: { botsEnabled: false, mainBotActive: true },
    });
    expect(screen.getByText('Automatic reviews are paused')).toBeDefined();
    expect(screen.getByRole('link', { name: 'Open settings' }).getAttribute('href')).toBe('/w/ws-1/settings');
    first.unmount();

    const second = renderBanner({
      settings: { botsEnabled: true, mainBotActive: false },
      bots: [makeBot(false), makeBot(false)],
    });
    expect(screen.getByText('Automatic reviews are paused')).toBeDefined();
    second.unmount();

    // Still active when at least one extra bot remains enabled.
    renderBanner({
      settings: { botsEnabled: true, mainBotActive: false },
      bots: [makeBot(false), makeBot(true)],
    });
    expect(screen.queryByText('Automatic reviews are paused')).toBeNull();
  });

  it('shows quota/rate-limit banner for the affected provider and clears once a newer run completes', () => {
    const failing = renderBanner({
      runs: [
        makeRun({
          id: 'r-fail',
          status: 'failed',
          provider: 'openai',
          detail: 'RATE_LIMIT: too many requests',
          finishedAt: '2026-12-07T12:00:00.000Z',
        }),
      ],
    });
    expect(screen.getByText('Provider quota or rate limit reached')).toBeDefined();
    expect(screen.getByText(/\(openai\)/)).toBeDefined();
    failing.unmount();

    // Cleared once a newer run on the same provider completes.
    const recovered = renderBanner({
      runs: [
        makeRun({
          id: 'r-ok',
          status: 'completed',
          provider: 'openai',
          finishedAt: '2026-12-07T12:05:00.000Z',
        }),
        makeRun({
          id: 'r-fail',
          status: 'failed',
          provider: 'openai',
          detail: 'QUOTA exhausted',
          finishedAt: '2026-12-07T12:00:00.000Z',
        }),
      ],
    });
    expect(screen.queryByText('Provider quota or rate limit reached')).toBeNull();
    recovered.unmount();

    // Cleared once the last quota failure is older than 24h even if no newer run executed.
    renderBanner({
      now: () => Date.parse('2026-12-07T15:00:00.000Z'),
      runs: [
        makeRun({
          id: 'r-stale-fail',
          status: 'failed',
          provider: 'openai',
          detail: 'QUOTA exhausted',
          finishedAt: '2026-12-05T12:00:00.000Z',
        }),
      ],
    });
    expect(screen.queryByText('Provider quota or rate limit reached')).toBeNull();
  });

  it('shows consecutive failed runs banner only when 3 or more finished runs failed in a row', () => {
    const first = renderBanner({
      runs: [
        makeRun({ id: 'r-4', status: 'failed', finishedAt: '2026-12-07T14:00:00.000Z', detail: 'NETWORK error' }),
        makeRun({ id: 'r-3', status: 'failed', finishedAt: '2026-12-07T13:00:00.000Z', detail: 'NETWORK error' }),
        makeRun({ id: 'r-2', status: 'skipped', finishedAt: '2026-12-07T12:30:00.000Z', detail: 'skipped' }),
        makeRun({ id: 'r-1', status: 'failed', finishedAt: '2026-12-07T12:00:00.000Z', detail: 'TIMEOUT' }),
      ],
    });
    expect(screen.getByText('Repeated review failures detected')).toBeDefined();
    expect(screen.getByText(/The last 3 finished review runs failed/)).toBeDefined();
    expect(screen.getByRole('link', { name: 'Inspect runs' }).getAttribute('href')).toBe('/w/ws-1/runs');
    first.unmount();

    // Only 2 consecutive failures before a completed run: no streak banner.
    renderBanner({
      runs: [
        makeRun({ id: 'r-3', status: 'failed', finishedAt: '2026-12-07T13:00:00.000Z', detail: 'SERVER' }),
        makeRun({ id: 'r-2', status: 'failed', finishedAt: '2026-12-07T12:00:00.000Z', detail: 'SERVER' }),
        makeRun({ id: 'r-1', status: 'completed', finishedAt: '2026-12-07T11:00:00.000Z' }),
      ],
    });
    expect(screen.queryByText('Repeated review failures detected')).toBeNull();
  });
});
