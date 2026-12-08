import { useEffect, useId, useState, type KeyboardEvent } from 'react';
import { Navigate, useLocation, useParams } from 'react-router';
import { Shield } from 'lucide-react';
import { useMeQuery } from '../api/hooks.js';
import { useI18n } from '../i18n/context.js';
import { OverviewTab } from './OverviewTab.js';
import { RunsTab } from './RunsTab.js';
import { UsersTab } from './UsersTab.js';
import { WorkspacesTab } from './WorkspacesTab.js';
import { WebScanTab } from './webscan/WebScanTab.js';

const TABS = [
  { id: 'overview', label: 'tabOverview', Panel: OverviewTab },
  { id: 'users', label: 'tabUsers', Panel: UsersTab },
  { id: 'workspaces', label: 'tabWorkspaces', Panel: WorkspacesTab },
  { id: 'runs', label: 'tabRuns', Panel: RunsTab },
  { id: 'webscan', label: 'tabWebScan', Panel: WebScanTab },
] as const;

type TabId = (typeof TABS)[number]['id'];

/** Platform operator dashboard. Anyone who is not a platform admin is sent back to `/`. */
export function AdminPage() {
  const { t, dir } = useI18n();
  const baseId = useId();
  const { siteId: routeSiteId } = useParams();
  const location = useLocation();
  const isWebScanRoute =
    routeSiteId !== undefined || location.pathname.startsWith('/admin/web-scan');
  const { data: me, isLoading } = useMeQuery();
  const [active, setActive] = useState<TabId>(isWebScanRoute ? 'webscan' : 'overview');

  useEffect(() => {
    if (isWebScanRoute) {
      setActive('webscan');
    }
  }, [isWebScanRoute]);

  if (isLoading) {
    return <div className="py-12 text-center text-sm text-ink-400">{t('loading')}</div>;
  }
  if (!me?.isPlatformAdmin) {
    return <Navigate to="/" replace />;
  }

  const activeIndex = TABS.findIndex((tab) => tab.id === active);
  const ActivePanel = TABS[activeIndex]?.Panel ?? OverviewTab;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const forward = dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
    const backward = dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
    if (e.key !== forward && e.key !== backward) return;
    e.preventDefault();
    const step = e.key === forward ? 1 : -1;
    const next = TABS[(activeIndex + step + TABS.length) % TABS.length];
    if (next) {
      setActive(next.id);
      document.getElementById(`${baseId}-tab-${next.id}`)?.focus();
    }
  };

  return (
    <div className="flex flex-col gap-6 max-w-7xl">
      <div className="flex items-center gap-3">
        <div className="w-9 h-9 rounded-full bg-brand-100 text-brand-700 dark:bg-brand-900/50 dark:text-brand-300 flex items-center justify-center shrink-0">
          <Shield className="w-5 h-5" />
        </div>
        <div>
          <h1 className="font-serif text-2xl sm:text-3xl font-bold tracking-tight text-ink-900 dark:text-ink-100">
            {t('adminTitle')}
          </h1>
          <p className="text-xs sm:text-sm text-ink-500 dark:text-ink-400 mt-0.5 font-sans">{t('adminSubtitle')}</p>
        </div>
      </div>

      <div
        role="tablist"
        aria-label={t('adminTitle')}
        onKeyDown={onKeyDown}
        className="flex gap-2 overflow-x-auto pb-1"
      >
        {TABS.map((tab) => {
          const selected = tab.id === active;
          return (
            <button
              key={tab.id}
              id={`${baseId}-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`${baseId}-panel`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setActive(tab.id)}
              className={`px-4 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-colors focus:outline-hidden focus-visible:ring-2 focus-visible:ring-brand-500 ${
                selected
                  ? 'bg-brand-50 text-brand-700 dark:bg-brand-900/40 dark:text-brand-300'
                  : 'text-ink-600 dark:text-ink-400 hover:text-ink-900 dark:hover:text-ink-100 hover:bg-ink-100/60 dark:hover:bg-ink-800/60'
              }`}
            >
              {t(tab.label)}
            </button>
          );
        })}
      </div>

      <div
        id={`${baseId}-panel`}
        role="tabpanel"
        aria-labelledby={`${baseId}-tab-${active}`}
        className="min-w-0"
      >
        {active === 'webscan' ? (
          <WebScanTab currentUserId={me.user.id} initialSiteId={routeSiteId} />
        ) : (
          <ActivePanel />
        )}
      </div>
    </div>
  );
}

export default AdminPage;
