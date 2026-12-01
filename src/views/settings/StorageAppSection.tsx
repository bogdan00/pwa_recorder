import React, { useState } from 'react';
import {
  Check,
  Download,
  HardDrive,
  Loader2,
  RefreshCw,
  Smartphone,
} from 'lucide-react';
import type { PwaInstallState } from '../../pwa/installPrompt';
import type {
  CheckForUpdateResult,
  PwaUpdateState,
} from '../../pwa/updateController';
import { useConfirm } from '../../components/ConfirmDialogContext';
import { FieldHeaderWithHelp } from '../../components/InfoTip';
import { APP_VERSION } from '../../utils/appVersion';
import { formatBytes } from '../../utils/format';
import { SETTINGS_HELP } from './settingsHelpContent';

export interface StorageAppSectionProps {
  pwaInstallState?: PwaInstallState;
  pwaUpdateState?: PwaUpdateState;
  storageUsage: { usage: number; quota: number } | null;
  localMastersSummary: { count: number; totalBytes: number };
  aiModelCached?: boolean;
  onInstallApp?: () => void;
  onCheckForPwaUpdate?: () => Promise<CheckForUpdateResult>;
  onApplyPwaUpdate?: () => void;
  onClearSyncedCache: () => Promise<number>;
  onClearLocalMasters?: () => Promise<{ count: number; freedBytes: number }>;
  onLocalMastersCleared: () => void;
  onClearAiModelCache?: () => Promise<boolean>;
  onAiModelCacheCleared?: () => void;
  onToast: (message: string) => void;
}

export const StorageAppSection: React.FC<StorageAppSectionProps> = ({
  pwaInstallState,
  pwaUpdateState,
  storageUsage,
  localMastersSummary,
  aiModelCached = false,
  onInstallApp,
  onCheckForPwaUpdate,
  onApplyPwaUpdate,
  onClearSyncedCache,
  onClearLocalMasters,
  onLocalMastersCleared,
  onClearAiModelCache,
  onAiModelCacheCleared,
  onToast,
}) => {
  const confirm = useConfirm();
  const [localCheckNote, setLocalCheckNote] = useState<string | null>(null);

  const handleCheckForUpdate = async () => {
    if (!onCheckForPwaUpdate) return;
    setLocalCheckNote(null);
    const result = await onCheckForPwaUpdate();
    if (result.outcome === 'unsupported') {
      setLocalCheckNote(result.message);
    }
    if (result.outcome !== 'update_ready') {
      onToast(result.message);
    }
  };

  let updateStatusLine: string | null = null;
  let updateStatusTone: 'ready' | 'ok' | 'error' | null = null;
  if (pwaUpdateState?.isApplying) {
    updateStatusLine = 'Installing update and reloading…';
    updateStatusTone = 'ready';
  } else if (pwaUpdateState?.updateReady) {
    updateStatusLine = 'New version ready — tap Update Now to reload.';
    updateStatusTone = 'ready';
  } else if (pwaUpdateState?.isChecking) {
    updateStatusLine = 'Checking for a newer deploy…';
  } else if (pwaUpdateState?.status === 'up_to_date') {
    updateStatusLine = 'You are running the latest version.';
    updateStatusTone = 'ok';
  } else if (pwaUpdateState?.status === 'error' && pwaUpdateState.error) {
    updateStatusLine = pwaUpdateState.error;
    updateStatusTone = 'error';
  } else if (localCheckNote) {
    updateStatusLine = localCheckNote;
  }

  return (
    <section className="settings-section" aria-label="Storage and App Info">
      <div className="settings-section__head">
        <h3 className="settings-section__title">
          <HardDrive size={17} />
          Storage &amp; App
        </h3>
      </div>

      <div className="storage-card" data-testid="settings-storage-card">
        <FieldHeaderWithHelp
          label="Local Offline Storage"
          help={SETTINGS_HELP['local-offline-storage']}
          right={
            storageUsage ? (
              <span
                className="font-mono"
                style={{ fontSize: 12, color: 'var(--ink-muted)' }}
              >
                {formatBytes(storageUsage.usage)}
                {storageUsage.quota > 0
                  ? ` / ${formatBytes(storageUsage.quota)}`
                  : ''}
              </span>
            ) : undefined
          }
        />

        {storageUsage && storageUsage.quota > 0 && (
          <div className="storage-bar">
            <div
              className="storage-bar__fill"
              style={{
                width: `${Math.min(100, Math.max(1, (storageUsage.usage / storageUsage.quota) * 100))}%`,
              }}
            />
          </div>
        )}

        <div className="storage-card__actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() =>
              confirm({
                title: 'Free Cached Audio?',
                description:
                  'Remove local audio copies for chapters already backed up to Google Drive? They will re-download automatically when played while online. Unsynced recordings and local masters stay untouched.',
                confirmLabel: 'Free Cached Audio',
                tone: 'warning',
                onConfirm: async () => {
                  const count = await onClearSyncedCache();
                  onToast(
                    count > 0
                      ? `Freed local audio cache for ${count} synced chapter${count === 1 ? '' : 's'}`
                      : 'No synced local audio cache to free',
                  );
                },
              })
            }
          >
            Free Cached Audio for Synced Chapters
          </button>

          {onClearLocalMasters && localMastersSummary.count > 0 && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="clear-local-masters-btn"
              onClick={() =>
                confirm({
                  title: 'Delete All Local Masters?',
                  description: (
                    <>
                      Permanently delete{' '}
                      <strong>
                        {localMastersSummary.count} local lossless master
                        {localMastersSummary.count === 1 ? '' : 's'}
                      </strong>{' '}
                      ({formatBytes(localMastersSummary.totalBytes)}) from this
                      device? Your regular chapter recordings and Google Drive
                      backups will stay intact, but these uncompressed 32-bit
                      masters cannot be recovered.
                    </>
                  ),
                  confirmLabel: 'Delete All Masters',
                  tone: 'danger',
                  onConfirm: async () => {
                    const res = await onClearLocalMasters();
                    onLocalMastersCleared();
                    onToast(
                      res.count > 0
                        ? `Deleted ${res.count} local master${res.count === 1 ? '' : 's'} (${formatBytes(res.freedBytes)} freed)`
                        : 'No local masters to delete',
                    );
                  },
                })
              }
            >
              Delete Local Masters ({localMastersSummary.count} ·{' '}
              {formatBytes(localMastersSummary.totalBytes)})
            </button>
          )}

          {onClearAiModelCache && aiModelCached && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="clear-ai-model-cache-btn"
              onClick={() =>
                confirm({
                  title: 'Clear On-Device AI Model Cache?',
                  description:
                    'Remove cached offline Whisper voice models and runtime files from this device? Your recordings are unaffected, and you can re-download anytime.',
                  confirmLabel: 'Clear AI Cache',
                  tone: 'warning',
                  onConfirm: async () => {
                    const cleared = await onClearAiModelCache();
                    onAiModelCacheCleared?.();
                    onToast(
                      cleared
                        ? 'Cleared cached on-device AI voice model'
                        : 'No cached on-device AI model found',
                    );
                  },
                })
              }
            >
              Clear On-Device AI Model Cache
            </button>
          )}
        </div>
      </div>

      {pwaInstallState &&
        (pwaInstallState.isInstalled ||
          pwaInstallState.canInstallFromSettings) && (
          <div
            className="settings-install-card"
            data-testid="settings-install-card"
          >
            <div className="settings-install-card__info">
              <span className="settings-install-card__title">
                <Smartphone size={15} />
                StoryTape App
              </span>
              <span className="settings-install-card__sub">
                {pwaInstallState.isInstalled
                  ? 'Running as an installed standalone app.'
                  : pwaInstallState.isIosManualInstall
                    ? 'Add to your iPhone or iPad Home Screen for full-screen offline use.'
                    : 'Install to your Home Screen for full-screen offline recording & playback.'}
              </span>
            </div>
            {pwaInstallState.isInstalled ? (
              <span className="settings-install-badge">
                <Check size={13} />
                Installed
              </span>
            ) : (
              onInstallApp && (
                <button
                  type="button"
                  className="btn btn-amber btn-sm"
                  id="settings-install-app-btn"
                  onClick={onInstallApp}
                >
                  <Download size={14} />
                  {pwaInstallState.isIosManualInstall
                    ? 'How to Install'
                    : 'Install App'}
                </button>
              )
            )}
          </div>
        )}

      <div
        className="settings-version-block"
        data-testid="settings-app-update-card"
      >
        <div className="settings-version-row">
          <div className="settings-version-row__meta">
            <span>App Version</span>
            <span
              className="font-mono settings-version-row__value"
              data-testid="app-version-value"
            >
              {APP_VERSION}
            </span>
          </div>
          {pwaUpdateState?.updateReady ? (
            <button
              type="button"
              className="btn btn-amber btn-sm"
              id="settings-apply-update-btn"
              data-testid="settings-apply-update-btn"
              disabled={pwaUpdateState.isApplying}
              onClick={() => onApplyPwaUpdate?.()}
            >
              {pwaUpdateState.isApplying ? (
                <Loader2 size={14} className="spin" />
              ) : (
                <RefreshCw size={14} />
              )}
              {pwaUpdateState.isApplying ? 'Updating…' : 'Update Now'}
            </button>
          ) : (
            onCheckForPwaUpdate && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                id="settings-check-update-btn"
                data-testid="settings-check-update-btn"
                disabled={Boolean(pwaUpdateState?.isChecking)}
                onClick={() => void handleCheckForUpdate()}
              >
                {pwaUpdateState?.isChecking ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <RefreshCw size={14} />
                )}
                {pwaUpdateState?.isChecking
                  ? 'Checking…'
                  : 'Check for Updates'}
              </button>
            )
          )}
        </div>
        {updateStatusLine && (
          <span
            className={`settings-version-status ${updateStatusTone ? `settings-version-status--${updateStatusTone}` : ''}`}
            data-testid="settings-update-status"
          >
            {updateStatusLine}
          </span>
        )}
      </div>
    </section>
  );
};
