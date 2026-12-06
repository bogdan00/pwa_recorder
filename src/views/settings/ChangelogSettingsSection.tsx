import React, { useMemo, useState } from 'react';
import { History, Sparkles } from 'lucide-react';
import { APP_VERSION } from '../../utils/appVersion';
import {
  CHANGELOG_CATEGORY_LABELS,
  CHANGELOG_RELEASES,
  type ChangelogFilter,
  filterChangelogReleases,
} from './changelogContent';

const FILTER_OPTIONS: readonly { id: ChangelogFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'new', label: 'New' },
  { id: 'improved', label: 'Improved' },
  { id: 'fixed', label: 'Fixed' },
];

export const ChangelogSettingsSection: React.FC = () => {
  const [filter, setFilter] = useState<ChangelogFilter>('all');

  const latestReleaseId = CHANGELOG_RELEASES[0]?.id ?? null;
  const visibleReleases = useMemo(
    () => filterChangelogReleases(CHANGELOG_RELEASES, filter),
    [filter],
  );

  return (
    <section
      className="settings-section"
      aria-label="Changelog"
      data-testid="settings-changelog-section"
    >
      <div className="settings-section__head">
        <h3 className="settings-section__title">
          <History size={17} />
          What&apos;s New
        </h3>
        <span
          className="changelog-version-chip font-mono"
          data-testid="changelog-current-version"
          title="Installed StoryTape build version"
        >
          v{APP_VERSION}
        </span>
      </div>

      <span className="field-hint">
        Highlights of new features, improvements, and fixes added to StoryTape.
      </span>

      <div
        className="pill-grid"
        role="group"
        aria-label="Filter changelog entries"
      >
        {FILTER_OPTIONS.map((opt) => {
          const active = filter === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              className={`opt-pill ${active ? 'opt-pill--active' : ''}`}
              aria-pressed={active}
              data-testid={`changelog-filter-${opt.id}`}
              onClick={() => setFilter(opt.id)}
            >
              {opt.label}
            </button>
          );
        })}
      </div>

      <div className="changelog-list" data-testid="changelog-release-list">
        {visibleReleases.map((release) => {
          const isLatest = release.id === latestReleaseId;
          return (
            <article
              key={release.id}
              className={`changelog-release ${isLatest ? 'changelog-release--latest' : ''}`}
              data-testid={`changelog-release-${release.id}`}
            >
              <div className="changelog-release__meta">
                <time className="changelog-release__date" dateTime={release.date}>
                  {release.displayDate}
                </time>
                {isLatest && (
                  <span
                    className="changelog-latest-badge"
                    data-testid="changelog-latest-badge"
                  >
                    <Sparkles size={11} />
                    Latest
                  </span>
                )}
              </div>

              <h4 className="changelog-release__title">{release.title}</h4>
              <p className="changelog-release__summary">{release.summary}</p>

              <ul className="changelog-items">
                {release.items.map((item, idx) => (
                  <li
                    key={`${release.id}-${item.category}-${idx}`}
                    className="changelog-item"
                    data-changelog-category={item.category}
                  >
                    <span
                      className={`changelog-tag changelog-tag--${item.category}`}
                    >
                      {CHANGELOG_CATEGORY_LABELS[item.category]}
                    </span>
                    <span className="changelog-item__text">{item.text}</span>
                  </li>
                ))}
              </ul>
            </article>
          );
        })}
      </div>
    </section>
  );
};
