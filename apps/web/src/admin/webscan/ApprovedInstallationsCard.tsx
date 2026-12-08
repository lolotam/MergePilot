import { useId, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { MeResponse, WebScanApprovedInstallation } from '@mergepilot/app/contract';
import { useI18n } from '../../i18n/context.js';
import { SettingsCard, inputClass } from './components.js';
import {
  useWebScanApproveInstallationMutation,
  useWebScanRevokeInstallationMutation,
} from './hooks.js';
import { useWebScanRights } from './rights.js';

/**
 * The approved alert bindings of the global policy (ADR-0052 section 8).
 *
 * Every approval is verified against GitHub (`Issues: write` permission and
 * administrator installation reachability) before it is persisted.
 */
export interface ApprovedInstallationsCardProps {
  installations: WebScanApprovedInstallation[];
  currentUserId?: string | undefined;
}

export function ApprovedInstallationsCard({
  installations,
  currentUserId,
}: ApprovedInstallationsCardProps) {
  const { t } = useI18n();
  const inputId = useId();
  const queryClient = useQueryClient();
  const cachedMe = queryClient.getQueryData<MeResponse>(['me']);
  const activeUserId = currentUserId ?? cachedMe?.user.id;
  const rights = useWebScanRights();
  const approve = useWebScanApproveInstallationMutation();
  const revoke = useWebScanRevokeInstallationMutation();
  const [installationInput, setInstallationInput] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const pending = approve.isPending || revoke.isPending;

  const onApprove = (event: FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);
    const trimmed = installationInput.trim();
    if (!/^[1-9][0-9]{0,15}$/.test(trimmed)) {
      setErrorMessage(t('webscanInvalidInstallationId'));
      return;
    }
    const installationId = Number(trimmed);
    approve.mutate(
      { installationId },
      {
        onSuccess: () => setInstallationInput(''),
        onError: (err: Error) => {
          if (rights.report(err)) return;
          setErrorMessage(err.message);
        },
      },
    );
  };

  const onRevoke = (installationId: number) => {
    setErrorMessage(null);
    revoke.mutate(installationId, {
      onError: (err: Error) => {
        if (rights.report(err)) return;
        setErrorMessage(err.message);
      },
    });
  };

  return (
    <SettingsCard title={t('webscanApprovedTitle')} hint={t('webscanApprovedDesc')}>
      <form onSubmit={onApprove} className="flex flex-wrap items-end gap-2 mb-3">
        <div className="flex flex-col gap-1">
          <label htmlFor={inputId} className="text-xs font-semibold text-ink-800 dark:text-ink-100">
            {t('webscanApproveInstallationLabel')}
          </label>
          <input
            id={inputId}
            type="text"
            inputMode="numeric"
            dir="ltr"
            value={installationInput}
            onChange={(e) => setInstallationInput(e.target.value)}
            className={`${inputClass} w-44`}
          />
        </div>
        <button
          type="submit"
          disabled={pending}
          className="px-3.5 py-2 text-xs font-semibold rounded-md bg-brand-600 hover:bg-brand-700 text-white shadow-xs transition-colors disabled:opacity-50"
        >
          {t('webscanApproveInstallationAction')}
        </button>
      </form>

      {errorMessage && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400 mb-3 break-words">
          {errorMessage}
        </p>
      )}

      {installations.length === 0 ? (
        <p className="text-xs text-ink-500 dark:text-ink-400">
          {t('webscanEmptyApprovedInstallations')}
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {installations.map((entry) => {
            const isOwnApproval = activeUserId !== undefined && entry.adminUserId === activeUserId;
            return (
              <li
                key={`${entry.adminUserId}-${entry.installationId}`}
                className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-700 dark:text-ink-300"
              >
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                  <span className="font-semibold text-ink-900 dark:text-ink-100">
                    {entry.adminUserId}
                  </span>
                  <span className="text-ink-500 dark:text-ink-400">#{entry.installationId}</span>
                  <span className="text-ink-500 dark:text-ink-400">#{entry.githubAccountId}</span>
                </div>
                {isOwnApproval && (
                  <button
                    type="button"
                    aria-label={`${t('webscanRevokeInstallationAction')}: #${entry.installationId}`}
                    disabled={pending}
                    onClick={() => onRevoke(entry.installationId)}
                    className="px-2.5 py-1 text-[11px] font-semibold rounded-full border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors disabled:opacity-50"
                  >
                    {t('webscanRevokeInstallationAction')}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </SettingsCard>
  );
}
