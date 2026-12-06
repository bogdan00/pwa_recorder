import { describe, expect, it } from 'vitest';
import {
  CHANGELOG_CATEGORY_LABELS,
  CHANGELOG_RELEASES,
  filterChangelogReleases,
} from '../changelogContent';

describe('changelogContent invariants', () => {
  it('maintains strictly reverse-chronological, unique, human-readable backfilled releases', () => {
    expect(CHANGELOG_RELEASES.length).toBeGreaterThanOrEqual(8);

    const seenIds = new Set<string>();
    for (let i = 0; i < CHANGELOG_RELEASES.length; i += 1) {
      const release = CHANGELOG_RELEASES[i];

      expect(release.id).toMatch(/^\d{4}-\d{2}-\d{2}(?:-[a-z0-9-]+)?$/);
      expect(seenIds.has(release.id)).toBe(false);
      seenIds.add(release.id);

      expect(release.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(release.displayDate.trim().length).toBeGreaterThan(5);
      expect(release.title.trim().length).toBeGreaterThan(5);
      expect(release.summary.trim().length).toBeGreaterThan(15);
      expect(release.items.length).toBeGreaterThan(0);

      if (i > 0) {
        const prev = CHANGELOG_RELEASES[i - 1];
        expect(prev.date >= release.date).toBe(true);
      }

      for (const item of release.items) {
        expect(CHANGELOG_CATEGORY_LABELS[item.category]).toBeTruthy();
        expect(item.text.trim().length).toBeGreaterThan(15);
        // Keep notes human-readable (no raw 7+ char git hashes or internal ADR/CUJ tags)
        expect(item.text).not.toMatch(/\b(?:CUJ|ADR)-\d+\b/);
        expect(item.text).not.toMatch(/\b[0-9a-f]{7,40}\b/);
      }
    }

    // Backfilled history begins at launch (2026-11-19)
    expect(CHANGELOG_RELEASES[CHANGELOG_RELEASES.length - 1].date).toBe(
      '2026-11-19',
    );
  });

  it('filters releases cleanly by category while omitting releases with zero matches', () => {
    const all = filterChangelogReleases(CHANGELOG_RELEASES, 'all');
    expect(all.length).toBe(CHANGELOG_RELEASES.length);

    for (const category of ['new', 'improved', 'fixed'] as const) {
      const filtered = filterChangelogReleases(CHANGELOG_RELEASES, category);
      expect(filtered.length).toBeGreaterThan(0);
      for (const release of filtered) {
        expect(release.items.length).toBeGreaterThan(0);
        expect(release.items.every((item) => item.category === category)).toBe(
          true,
        );
      }
    }
  });
});
