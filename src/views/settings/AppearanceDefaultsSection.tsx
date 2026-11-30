import React from 'react';
import { ChevronRight, Palette } from 'lucide-react';
import type { AppSettings } from '../../types/models';
import { getThemeDefinition } from '../../styles/themes';
import { resolveEffectiveTheme } from '../../storage/settings';
import { ToggleRow } from '../../components/ToggleRow';
import { SETTINGS_HELP } from './settingsHelpContent';

export interface AppearanceDefaultsSectionProps {
  settings: AppSettings;
  onUpdateSettings: (next: AppSettings) => void;
  onOpenThemeSwitcher: () => void;
}

export const AppearanceDefaultsSection: React.FC<
  AppearanceDefaultsSectionProps
> = ({ settings, onUpdateSettings, onOpenThemeSwitcher }) => {
  const effectiveTheme = getThemeDefinition(
    resolveEffectiveTheme(settings.theme),
  );
  const themeDisplayName =
    settings.theme === 'system'
      ? `System · ${effectiveTheme.label}`
      : effectiveTheme.label;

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
