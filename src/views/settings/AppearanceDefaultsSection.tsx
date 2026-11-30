import React from 'react';
import {
  AlertCircle,
  Check,
  ChevronRight,
  Download,
  Palette,
  X,
} from 'lucide-react';
import type { AppSettings, OnDeviceAsrModelTier } from '../../types/models';
import { ASR_MODEL_SPECS } from '../../ai/asrModelSpecs';
import type {
  ModelDownloadState,
  OnDeviceAiCacheSummary,
} from '../../ai/whisperWorkerClient';
import { getThemeDefinition } from '../../styles/themes';
import { resolveEffectiveTheme } from '../../storage/settings';
import { formatBytes } from '../../utils/format';
import { ToggleRow } from '../../components/ToggleRow';
import { SETTINGS_HELP } from './settingsHelpContent';

export interface AppearanceDefaultsSectionProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  onOpenThemeSwitcher: () => void;
  aiCacheSummary?: OnDeviceAiCacheSummary | null;
  modelDownloadState?: ModelDownloadState;
  onDownloadAiModel?: (tier: OnDeviceAsrModelTier) => void;
  onCancelAiModelDownload?: () => void;
}

export const AppearanceDefaultsSection: React.FC<
  AppearanceDefaultsSectionProps
> = ({
  settings,
  onUpdateSettings,
  onOpenThemeSwitcher,
  aiCacheSummary,
  modelDownloadState,
  onDownloadAiModel,
  onCancelAiModelDownload,
}) => {
  const effectiveTheme = getThemeDefinition(
    resolveEffectiveTheme(settings.theme),
  );
  const themeDisplayName =
    settings.theme === 'system'
      ? `System · ${effectiveTheme.label}`
      : effectiveTheme.label;

  const selectedTier = settings.autoChapterTitleModel;
  const selectedSpec = ASR_MODEL_SPECS[selectedTier] ?? ASR_MODEL_SPECS.balanced;
  const selectedTierCache = aiCacheSummary?.tiers?.[selectedTier];
  const isSelectedTierCached = Boolean(selectedTierCache?.cached);
  const isDownloadingAny = modelDownloadState?.status === 'downloading';
  const isDownloadingSelected =
    isDownloadingAny && modelDownloadState?.tier === selectedTier;
  const activeDownloadingSpec =
    isDownloadingAny && modelDownloadState?.tier
      ? ASR_MODEL_SPECS[modelDownloadState.tier]
      : null;
  const downloadPct =
    typeof modelDownloadState?.progress === 'number'
      ? Math.round(Math.max(0, Math.min(1, modelDownloadState.progress)) * 100)
      : null;
  const hasSelectedError =
    modelDownloadState?.status === 'error' &&
    modelDownloadState.tier === selectedTier &&
    Boolean(modelDownloadState.error);

  return (
    <section className="settings-section" aria-label="Appearance and Defaults">
      <div className="settings-section__head">
        <h3 className="settings-section__title">
          <Palette size={17} />
          Appearance &amp; Defaults
        </h3>
      </div>

      <div className="field">
        <span className="field-label">Color Theme</span>
        <button
          type="button"
          id="settings-open-theme-btn"
          className="settings-theme-row"
          data-testid="settings-theme-row"
          onClick={onOpenThemeSwitcher}
        >
          <div className="settings-theme-row__info">
            <span className="settings-theme-row__name">{themeDisplayName}</span>
            <span className="settings-theme-row__sub">
              {effectiveTheme.tagline}
            </span>
          </div>
          <div className="settings-theme-row__right">
            <span className="theme-card__swatches" aria-hidden="true">
              {effectiveTheme.swatches.map((hex, idx) => (
                <span
                  key={idx}
                  className="theme-card__dot"
                  style={{ backgroundColor: hex }}
                />
              ))}
            </span>
            <ChevronRight
              size={16}
              className="settings-theme-row__chevron"
              aria-hidden="true"
            />
          </div>
        </button>
      </div>

      <div className="field">
        <label htmlFor="default-narrator-input" className="field-label">
          Default Narrator Name
        </label>
        <input
          id="default-narrator-input"
          type="text"
          className="input"
          value={settings.defaultNarrator}
          onChange={(e) =>
            onUpdateSettings({
              ...settings,
              defaultNarrator: e.target.value,
            })
          }
          placeholder="e.g. Dad / Mom (credits your recordings)"
        />
      </div>

      <ToggleRow
        title="Keep Screen Awake While Recording"
        description="Prevents your phone from locking mid-chapter (Screen Wake Lock)"
        checked={settings.keepScreenAwake}
        help={SETTINGS_HELP['keep-screen-awake']}
        onToggle={() =>
          onUpdateSettings({
            ...settings,
            keepScreenAwake: !settings.keepScreenAwake,
          })
        }
      />

      <ToggleRow
        testId="auto-chapter-title-row"
        title="Auto-Title Chapters (On-Device AI)"
        description="Reads the opening sentence on-device when you stop recording to pre-fill chapter titles. Prompts once before caching the offline voice model."
        checked={settings.autoChapterTitle !== 'off'}
        help={SETTINGS_HELP['auto-chapter-title']}
        onToggle={() =>
          onUpdateSettings({
            ...settings,
            autoChapterTitle:
              settings.autoChapterTitle === 'off' ? 'on' : 'off',
          })
        }
      />

      {settings.autoChapterTitle !== 'off' && (
        <div className="field">
          <label htmlFor="auto-title-model-select" className="field-label">
            On-Device Voice Model
          </label>
          <select
            id="auto-title-model-select"
            data-testid="auto-title-model-select"
            aria-describedby="auto-title-model-desc"
            className="select"
            value={settings.autoChapterTitleModel}
            onChange={(e) =>
              onUpdateSettings({
                ...settings,
                autoChapterTitleModel: e.target
                  .value as AppSettings['autoChapterTitleModel'],
              })
            }
          >
            <option value="balanced">
              Balanced — Whisper Base (~73 MB · Recommended)
            </option>
            <option value="accurate">
              High Accuracy — Whisper Small (~237 MB · Better non-English)
            </option>
            <option value="turbo">
              Ultra Multilingual — Whisper Large v3 Turbo (~530 MB · WebGPU)
            </option>
            <option value="compact">
              Compact — Whisper Tiny (~38 MB · Fastest English)
            </option>
          </select>

          <p
            id="auto-title-model-desc"
            className="ai-model-description"
            data-testid="ai-model-description"
          >
            Runs 100% locally in your browser—no audio is ever uploaded. Used
            only after you tap Stop to listen to the opening ~10 seconds and
            pre-fill the chapter title in the Save dialog.{' '}
            {selectedSpec.description}
          </p>

          {onDownloadAiModel && (
            <div
              className="ai-model-status-card"
              data-testid="ai-model-status-card"
            >
              {isDownloadingAny ? (
                <>
                  <div className="ai-model-status-card__top">
                    <div className="ai-model-status-card__info">
                      <span
                        className="ai-model-status-card__title"
                        data-testid="ai-model-download-status"
                      >
                        {isDownloadingSelected
                          ? modelDownloadState?.detail ||
                            `Downloading ${selectedSpec.label}…`
                          : `Downloading ${activeDownloadingSpec?.label ?? 'voice model'}…`}
                      </span>
                      <span className="ai-model-status-card__sub">
                        {downloadPct !== null
                          ? `${downloadPct}% complete · Saves to offline browser cache`
                          : 'Preparing offline model files…'}
                      </span>
                    </div>
                    {onCancelAiModelDownload && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        data-testid="cancel-ai-model-download-btn"
                        onClick={onCancelAiModelDownload}
                      >
                        <X size={13} />
                        Cancel
                      </button>
                    )}
                  </div>
                  <div
                    className="ai-model-progress"
                    role="progressbar"
                    aria-label="Downloading on-device voice model"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={downloadPct ?? 0}
                    data-testid="ai-model-download-progress"
                  >
                    <div
                      className={`ai-model-progress__fill${downloadPct === null ? ' ai-model-progress__fill--indeterminate' : ''}`}
                      style={
                        downloadPct !== null
                          ? { width: `${Math.max(4, downloadPct)}%` }
                          : undefined
                      }
                    />
                  </div>
                </>
              ) : isSelectedTierCached ? (
                <div className="ai-model-status-card__top">
                  <div className="ai-model-status-card__info">
                    <span className="ai-model-status-card__title">
                      {selectedSpec.label}
                      {selectedTierCache && selectedTierCache.bytes > 0
                        ? ` · ${formatBytes(selectedTierCache.bytes)}`
                        : ` · ${selectedSpec.approxSizeLabel}`}
                    </span>
                    <span className="ai-model-status-card__sub">
                      Stored on this device — works offline right away.
                    </span>
                  </div>
                  <span
                    className="settings-install-badge"
                    data-testid="ai-model-ready-badge"
                  >
                    <Check size={13} />
                    Ready offline
                  </span>
                </div>
              ) : (
                <>
                  <div className="ai-model-status-card__top">
                    <div className="ai-model-status-card__info">
                      <span
                        className="ai-model-status-card__title"
                        data-testid="ai-model-not-downloaded-label"
                      >
                        Not downloaded yet ({selectedSpec.approxSizeLabel})
                      </span>
                      <span className="ai-model-status-card__sub">
                        Download now on Wi-Fi, or wait until your next
                        recording.
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-amber btn-sm"
                      data-testid="download-ai-model-btn"
                      onClick={() => onDownloadAiModel(selectedTier)}
                    >
                      <Download size={14} />
                      {hasSelectedError ? 'Retry' : 'Download Now'}
                    </button>
                  </div>
                  {hasSelectedError && (
                    <div
                      className="ai-model-status-error"
                      role="alert"
                      data-testid="ai-model-download-error"
                    >
                      <AlertCircle size={14} />
                      <span>{modelDownloadState?.error}</span>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      <ToggleRow
        testId="background-keepalive-row"
        title="iOS Lock-Screen Audio Keepalive"
        description="Experimental: plays an inaudible audio loop while recording so iOS Safari may stay awake when locked. Keep OFF for smoothest recording."
        checked={settings.backgroundRecordingKeepalive}
        help={SETTINGS_HELP['background-recording-keepalive']}
        onToggle={() =>
          onUpdateSettings({
            ...settings,
            backgroundRecordingKeepalive:
              !settings.backgroundRecordingKeepalive,
          })
        }
      />
    </section>
  );
};
