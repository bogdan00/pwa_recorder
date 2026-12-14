export type ChangelogCategory = 'new' | 'improved' | 'fixed';
export type ChangelogFilter = 'all' | ChangelogCategory;

export interface ChangelogItem {
  readonly category: ChangelogCategory;
  readonly text: string;
}

export interface ChangelogRelease {
  readonly id: string;
  /** ISO date (YYYY-MM-DD), ordered strictly newest-first. */
  readonly date: string;
  /** Human-readable release date displayed in the UI. */
  readonly displayDate: string;
  readonly title: string;
  readonly summary: string;
  readonly items: readonly ChangelogItem[];
}

export const CHANGELOG_CATEGORY_LABELS: Readonly<
  Record<ChangelogCategory, string>
> = {
  new: 'New',
  improved: 'Improved',
  fixed: 'Fixed',
};

/**
 * Curated, plain-language release history for StoryTape (newest first).
 * Backfilled chronologically from launch through the latest release.
 * Stored offline inside the app bundle so families can browse anytime with zero network calls.
 */
export const CHANGELOG_RELEASES: readonly ChangelogRelease[] = [
  {
    id: '2026-12-14',
    date: '2026-12-14',
    displayDate: 'Dec 14, 2026',
    title: 'Smart Idle Sleep for iPhone Battery & Screen Time',
    summary:
      'StoryTape now releases audio sessions, lock-screen media controls, and background timers automatically whenever playback or recording is paused or idle.',
    items: [
      {
        category: 'fixed',
        text: 'Audiobook playback now cleanly releases iOS audio and lock-screen media sessions when paused in the background, left paused for 2 minutes, finished, or stopped by the sleep timer—preventing lingering background activity while keeping your exact resume position.',
      },
      {
        category: 'improved',
        text: 'Recording Studio and Quality Lab now suspend audio hardware immediately whenever paused, stopped, or moved to the background while not recording.',
      },
      {
        category: 'improved',
        text: 'Background Google Drive checks, sign-in token refreshes, and update checks now pause automatically while the app is hidden or idle and resume smoothly the moment you return.',
      },
    ],
  },
  {
    id: '2026-12-06',
    date: '2026-12-06',
    displayDate: 'Dec 6, 2026',
    title: 'Faster Live Sync, Upload Recovery & Changelog',
    summary:
      'Co-narrator recordings now appear live while a book is open, Drive sync skips unchanged work, and interrupted mobile uploads recover automatically.',
    items: [
      {
        category: 'new',
        text: 'Added this in-app Changelog tab in Studio Settings so you can browse StoryTape release notes anytime, even offline.',
      },
      {
        category: 'improved',
        text: 'Sped up Google Drive sync dramatically by checking books in parallel and skipping unchanged covers and book files.',
      },
      {
        category: 'improved',
        text: 'Open books and the audio player now update live when new chapters arrive or titles and cover art change—no need to close and reopen a book.',
      },
      {
        category: 'fixed',
        text: 'Recordings interrupted mid-upload when a phone sleeps or closes now recover automatically on relaunch and retry cleanly in the background.',
      },
      {
        category: 'fixed',
        text: 'Added network timeouts across Google Drive and Yoto requests so slow mobile connections never freeze syncing or uploads, and ensured Yoto retries reuse already-uploaded chapters.',
      },
    ],
  },
  {
    id: '2026-12-02',
    date: '2026-12-02',
    displayDate: 'Dec 2, 2026',
    title: 'Page-Turn Chime & Smarter Drive Rescan',
    summary:
      'Drop a gentle page-turn bell directly into your recordings, and rescan Drive folders cleanly without creating duplicates.',
    items: [
      {
        category: 'new',
        text: 'Added a Yoto-style page-turn chime button in the Recording Studio so kids know exactly when to turn the page while reading along.',
      },
      {
        category: 'improved',
        text: 'Rescanning a Google Drive book folder now reads embedded title, narrator, and track-order tags directly from cloud audio files without downloading the full file first.',
      },
      {
        category: 'fixed',
        text: 'Prevented duplicate chapters during Drive rescan and unified cover art syncing so updated or removed covers stay consistent across devices.',
      },
    ],
  },
  {
    id: '2026-12-01',
    date: '2026-12-01',
    displayDate: 'Dec 1, 2026',
    title: 'Instant Chapter Titles, Batch Reordering & Update Checks',
    summary:
      'Zero-wait chapter naming while you record, drag-and-drop chapter reordering, and on-demand app update checks.',
    items: [
      {
        category: 'new',
        text: 'Added drag-and-drop Reorder Mode so you can rearrange multiple chapters in a book quickly on mobile.',
      },
      {
        category: 'new',
        text: 'Added on-demand Check for Updates and one-tap Update Now in Settings → App, plus gentle update alerts when returning to the app.',
      },
      {
        category: 'improved',
        text: 'On-device chapter title recognition now listens quietly in the background while you record so suggested titles are ready the moment you tap Save.',
      },
      {
        category: 'improved',
        text: 'Importing audio files now reads embedded title, narrator, description, and track-number tags (M4A, MP3, WAV, Ogg) and places chapters in their natural track order.',
      },
    ],
  },
  {
    id: '2026-11-30',
    date: '2026-11-30',
    displayDate: 'Nov 30, 2026',
    title: 'Yoto Cards, Smart Chapter Titles & Merge Books',
    summary:
      'Send finished audiobooks straight to Yoto Make Your Own cards, auto-name chapters privately on-device, and combine duplicate books.',
    items: [
      {
        category: 'new',
        text: 'Added Yoto Make Your Own (MYO) integration—connect your Yoto account, pick or create a playlist with 16×16 cover icons, normalize volume, and play straight on a Yoto Player.',
      },
      {
        category: 'new',
        text: 'Added private On-Device Smart Chapter Titles that analyze the opening seconds of a recording locally—with optional offline voice model pre-download in Settings.',
      },
      {
        category: 'new',
        text: 'Added long-press Merge Books and duplicate-book protection so accidentally split books combine cleanly across every synced family device.',
      },
      {
        category: 'improved',
        text: 'Unified Share, Yoto, Import, and Rescan into a cleaner single book action bar on mobile.',
      },
    ],
  },
  {
    id: '2026-11-25',
    date: '2026-11-25',
    displayDate: 'Nov 25, 2026',
    title: 'Custom Audio Import & Drive Folder Rescan',
    summary:
      'Bring existing recordings into any StoryTape book from your phone or directly from a Google Drive folder.',
    items: [
      {
        category: 'new',
        text: 'Added Custom Audio Import to bring existing M4A, MP3, WAV, or Ogg recordings into a book with batch review, playback, and automatic Drive backup.',
      },
      {
        category: 'new',
        text: 'Added Rescan Drive Folder to discover audio files dropped directly into a book folder in Google Drive.',
      },
    ],
  },
  {
    id: '2026-11-22',
    date: '2026-11-22',
    displayDate: 'Nov 22, 2026',
    title: 'Smoother Mobile Recording, Live Quality Monitor & Swipe Navigation',
    summary:
      'Cleaner audio capture on iPhone and Android, reorganized Settings tabs with helper tips, and native-feeling swipe navigation.',
    items: [
      {
        category: 'new',
        text: 'Added a live Recording Quality Monitor that quietly watches for clipping, background noise, or audio dropouts while you narrate.',
      },
      {
        category: 'new',
        text: 'Reorganized Studio Settings into dedicated tabs with tap-to-expand "?" helper tips and a Debug tab for exporting redacted sync diagnostics.',
      },
      {
        category: 'new',
        text: 'Added full mobile back and forward swipe navigation across screens and sheets, with a confirmation guard before leaving an active recording.',
      },
      {
        category: 'improved',
        text: 'Joining a shared family library can now optionally include your existing personal books, and Co-Narrator and Continue Listening banners can be dismissed.',
      },
      {
        category: 'fixed',
        text: 'Eliminated audio dropouts, choppy waveforms, and iOS form-input auto-zoom on Android Chrome and iPhone Safari.',
      },
    ],
  },
  {
    id: '2026-11-21',
    date: '2026-11-21',
    displayDate: 'Nov 21, 2026',
    title: 'Stay Signed In, Guided Family Invites & iPhone Studio Polish',
    summary:
      'Persistent Google Drive sign-in across sessions, smoother family sharing approvals, OLED Blackout Mode, and major iOS recording fixes.',
    items: [
      {
        category: 'new',
        text: 'Added persistent Google Drive sign-in so you stay connected across app updates and multi-day breaks without re-authenticating.',
      },
      {
        category: 'new',
        text: 'Added guided family sharing with in-app Drive access requests, approval prompts, and pull-mirrored book imports.',
      },
      {
        category: 'new',
        text: 'Added OLED Blackout Mode for dark nurseries, iOS software auto-gain boost (-6 to +24 dB) with an animated gain guide, and interruption recovery.',
      },
      {
        category: 'fixed',
        text: 'Fixed iOS Safari M4A/AAC encoding and playback compatibility, and eliminated subtle 30-second clicks and pause/resume splices.',
      },
    ],
  },
  {
    id: '2026-11-20',
    date: '2026-11-20',
    displayDate: 'Nov 20, 2026',
    title: 'Google Drive Sync, Family Co-Narration & Quality Lab',
    summary:
      'Back up and co-narrate family audiobooks through your own Google Drive, and compare recording quality settings side by side.',
    items: [
      {
        category: 'new',
        text: 'Added private, zero-server Google Drive two-way sync and multi-user Family Sharing with conflict-safe co-narration and read-only Listener mode.',
      },
      {
        category: 'new',
        text: 'Added the Quality Lab blind A/B listener and lossless local master archiving—reachable straight from Test Mic in Settings.',
      },
      {
        category: 'improved',
        text: 'Upgraded the Recording Studio waveform to smooth 60/120fps drag-to-scrub with momentum and crisp punch-in editing.',
      },
    ],
  },
  {
    id: '2026-11-19',
    date: '2026-11-19',
    displayDate: 'Nov 19, 2026',
    title: 'Introducing StoryTape',
    summary:
      'The first release of StoryTape—an offline-first, mobile audiobook studio built for parents recording bedtime stories.',
    items: [
      {
        category: 'new',
        text: 'Create audiobook projects with custom cover art, author, and notes, and manage chapters with rename, reorder, and audio export.',
      },
      {
        category: 'new',
        text: 'Record narration offline with crash-safe draft recovery, live waveform preview, drag-to-scrub, punch-in overdubbing, and one-tap undo.',
      },
      {
        category: 'new',
        text: 'Listen anywhere with the minimalistic Audiobook Player, mini-player bar, playback speed controls, sleep timer, and lock-screen controls.',
      },
      {
        category: 'new',
        text: 'Installable Home Screen web app with 10 curated reading themes, defaulting to Pitch OLED.',
      },
    ],
  },
];

/**
 * Returns releases filtered by category, omitting releases that have zero matching items.
 */
export function filterChangelogReleases(
  releases: readonly ChangelogRelease[],
  filter: ChangelogFilter,
): ChangelogRelease[] {
  if (filter === 'all') {
    return releases.map((r) => ({ ...r, items: [...r.items] }));
  }
  const filtered: ChangelogRelease[] = [];
  for (const release of releases) {
    const matchingItems = release.items.filter((i) => i.category === filter);
    if (matchingItems.length > 0) {
      filtered.push({ ...release, items: matchingItems });
    }
  }
  return filtered;
}
