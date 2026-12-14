/**
 * Declarative Journey-to-Test Impact Router (ADR-09).
 *
 * Maps changed repository files to the minimal exact set of unit tests,
 * Tier 1/Tier 2 formal proofs, opt-in AI audio evals, Playwright CUJ E2E specs,
 * and Chrome perf checks needed to verify those changes.
 *
 * Used by:
 *   - `.githooks/post-commit` (instant targeted feedback, exits early when no journey files changed)
 *   - `.githooks/pre-push` (streamlined journey-scoped push verification; escalates to full precheck on core edits)
 *   - `npm run test:affected` / `npm run test:affected:e2e`
 */

function globToRegExp(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__DOUBLE_STAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/__DOUBLE_STAR__/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function matchesAny(file, patterns) {
  return patterns.some((p) => {
    if (p instanceof RegExp) return p.test(file);
    return globToRegExp(p).test(file);
  });
}

/**
 * Cross-cutting files that affect multiple journeys and therefore escalate
 * pre-push / full affected checks to the complete verification suite.
 */
export const FULL_SUITE_PATTERNS = [
  'src/App.tsx',
  'src/main.tsx',
  'src/types/models.ts',
  'src/styles/global.css',
  'src/styles/tokens.css',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'vite.config.ts',
  'vitest.formal.config.ts',
  'playwright.config.ts',
  'index.html',
  'e2e/fixtures.ts',
  'e2e/helpers.ts',
  'src/formal/core/**',
  'src/test/**',
];

/**
 * Documentation-only files that need only repository invariant checks (zero typecheck/build/E2E).
 */
export const DOCS_ONLY_PATTERNS = [
  'README.md',
  'AGENTS.md',
  'cuj/**',
  'adr/**',
  'src/formal/README.md',
  'src/ai/__eval__/README.md',
];

/**
 * Declarative per-journey impact rules covering all 15 StoryTape CUJs and subsystems.
 */
export const JOURNEY_IMPACT_RULES = [
  {
    id: 'ai-chapter-title',
    label: 'CUJ-15 On-Device Chapter Title AI',
    patterns: [
      'src/ai/**',
      'src/components/SaveRecordingSheet.*',
      'vitest.ai-eval.config.ts',
      'scripts/runAiEval.mjs',
      'test-data/audio-titles-synthetic/**',
      '.github/workflows/ai-audio-eval.yml',
      'src/formal/specs/chapterTitleLifecycleSpec.ts',
      'src/formal/__tests__/chapterTitleLifecycle.*',
      'e2e/cuj-15-on-device-chapter-title.spec.ts',
    ],
    unitTests: [
      'src/ai/__tests__/openingAudioSnippet.test.ts',
      'src/ai/__tests__/chapterTitleExtractor.test.ts',
      'src/ai/__tests__/chapterTitleIntelligence.test.ts',
      'src/ai/__tests__/whisperWorkerClient.test.ts',
      'src/ai/__tests__/evalDataset.test.ts',
      'src/formal/__tests__/chapterTitleLifecycle.modelCheck.test.ts',
      'src/storage/__tests__/settings.test.ts',
    ],
    formalZ3Tests: [
      'src/formal/__tests__/chapterTitleLifecycle.z3.formal.test.ts',
    ],
    e2eSpecs: ['e2e/cuj-15-on-device-chapter-title.spec.ts'],
    runAiEvalFast: true,
    runPerf: false,
  },
  {
    id: 'studio-recording',
    label: 'CUJ-02/03/07 Core Recording, Scrub/Punch-In & Quality',
    patterns: [
      'src/audio/recordingEngine.ts',
      'src/audio/pageTurnChime.ts',
      'src/audio/pcmTimeline.ts',
      'src/audio/pcmCapture.ts',
      'src/audio/trackProcessorCapture.ts',
      'src/audio/inputStrip.ts',
      'src/audio/recordingQualityAnalyzer.ts',
      'src/audio/qualityMonitor*',
      'src/audio/recordingPerfTelemetry.ts',
      'src/audio/backgroundCaptureKeepalive.ts',
      'src/audio/audioDevices.ts',
      'src/audio/qualityPresets.ts',
      'src/audio/nativeEncoder.ts',
      'src/audio/wavEncoder.ts',
      'src/audio/aacEsds.ts',
      'src/audio/__tests__/**',
      'public/audio/**',
      'src/views/RecordingStudioView.*',
      'src/components/WaveformCanvas.*',
      'src/components/RecordingQualitySheet.*',
      'src/components/AudioFormatControls.tsx',
      'src/hooks/useMicTest.ts',
      'src/formal/specs/studioStateMachineSpec.ts',
      'src/formal/specs/pcmTimelineSpec.ts',
      'src/formal/specs/audioDspAndQualitySpec.ts',
      'src/formal/__tests__/studioStateMachine.*',
      'src/formal/__tests__/pcmTimeline.*',
      'src/formal/__tests__/audioDspAndQuality.*',
      'scripts/perfCheck.mjs',
      'scripts/perfBudgets.mjs',
      'src/__tests__/perfCheck.test.ts',
      'e2e/cuj-02-core-recording.spec.ts',
      'e2e/cuj-03-scrub-preview-punchin.spec.ts',
      'e2e/cuj-07-quality-and-devices.spec.ts',
      'e2e/single-cpu-chromium.sh',
    ],
    unitTests: [
      'src/audio/__tests__/aacEsds.test.ts',
      'src/audio/__tests__/audioDevices.test.ts',
      'src/audio/__tests__/backgroundCaptureKeepalive.test.ts',
      'src/audio/__tests__/encoder.test.ts',
      'src/audio/__tests__/inputStrip.test.ts',
      'src/audio/__tests__/pageTurnChime.test.ts',
      'src/audio/__tests__/pcmCapture.test.ts',
      'src/audio/__tests__/pcmTimeline.test.ts',
      'src/audio/__tests__/recordingEngine.test.ts',
      'src/audio/__tests__/recordingQualityAnalyzer.test.ts',
      'src/audio/__tests__/trackProcessorCapture.test.ts',
      'src/components/__tests__/WaveformCanvas.test.tsx',
      'src/__tests__/perfCheck.test.ts',
      'src/formal/__tests__/studioStateMachine.modelCheck.test.ts',
      'src/formal/__tests__/pcmTimeline.proof.test.ts',
      'src/formal/__tests__/audioDspAndQuality.proof.test.ts',
    ],
    formalZ3Tests: [
      'src/formal/__tests__/studioStateMachine.z3.formal.test.ts',
      'src/formal/__tests__/pcmTimeline.z3.formal.test.ts',
      'src/formal/__tests__/audioDspAndQuality.z3.formal.test.ts',
    ],
    e2eSpecs: [
      'e2e/cuj-02-core-recording.spec.ts',
      'e2e/cuj-03-scrub-preview-punchin.spec.ts',
      'e2e/cuj-07-quality-and-devices.spec.ts',
    ],
    runAiEvalFast: false,
    runPerf: true,
  },
  {
    id: 'quality-lab',
    label: 'CUJ-10 Local Master Export & Quality Lab',
    patterns: [
      'src/audio/abComparePlayer.ts',
      'src/audio/audioExporter.ts',
      'src/views/QualityCompareView.*',
      'src/views/quality-lab/**',
      'e2e/cuj-10-local-master-export-compare.spec.ts',
    ],
    unitTests: [
      'src/audio/__tests__/abComparePlayer.test.ts',
      'src/audio/__tests__/audioExporter.test.ts',
      'src/views/quality-lab/__tests__/AbCompareControls.test.tsx',
    ],
    formalZ3Tests: [],
    e2eSpecs: ['e2e/cuj-10-local-master-export-compare.spec.ts'],
    runAiEvalFast: false,
    runPerf: false,
  },
  {
    id: 'import-audio',
    label: 'CUJ-12 Import Custom Audio',
    patterns: [
      'src/audio/audioImporter.ts',
      'src/audio/audioMetadata.ts',
      'src/audio/audioMime.ts',
      'src/audio/chapterIngestion.ts',
      'src/audio/__tests__/audioMetadata.test.ts',
      'src/audio/__tests__/chapterIngestion.test.ts',
      'src/components/ImportAudioSheet.*',
      'src/components/__tests__/ImportAudioSheet.test.tsx',
      'e2e/cuj-12-import-custom-audio.spec.ts',
    ],
    unitTests: [
      'src/audio/__tests__/audioImporter.test.ts',
      'src/audio/__tests__/audioMetadata.test.ts',
      'src/audio/__tests__/chapterIngestion.test.ts',
      'src/components/__tests__/ImportAudioSheet.test.tsx',
    ],
    formalZ3Tests: [],
    e2eSpecs: ['e2e/cuj-12-import-custom-audio.spec.ts'],
    runAiEvalFast: false,
    runPerf: false,
  },
  {
    id: 'drive-sync-sharing',
    label: 'CUJ-08/09 Google Drive Sync & Multi-User Sharing',
    patterns: [
      'src/drive/**',
      'src/hooks/useDriveSync.ts',
      'src/hooks/__tests__/useDriveSync.test.tsx',
      'src/components/ShareSheet.*',
      'src/components/JoinShareModal.*',
      'src/components/__tests__/ShareSheet.test.tsx',
      'src/components/__tests__/JoinShareModal.test.tsx',
      'src/views/settings/DriveSyncSettingsSection.tsx',
      'src/formal/specs/syncMergeSpec.ts',
      'src/formal/specs/syncCoordinatorSpec.ts',
      'src/formal/__tests__/syncMerge.*',
      'src/formal/__tests__/syncCoordinator.*',
      'e2e/cuj-08-draft-recovery-drive-pwa.spec.ts',
      'e2e/cuj-09-multi-user-sharing.spec.ts',
    ],
    unitTests: [
      'src/drive/__tests__/authBroker.test.ts',
      'src/drive/__tests__/diagnostics.test.ts',
      'src/drive/__tests__/driveClient.test.ts',
      'src/drive/__tests__/googleAuth.test.ts',
      'src/drive/__tests__/shareUtils.test.ts',
      'src/drive/__tests__/syncService.test.ts',
      'src/drive/__tests__/syncStatus.test.ts',
      'src/utils/__tests__/fetchWithTimeout.test.ts',
      'src/hooks/__tests__/useDriveSync.test.tsx',
      'src/components/__tests__/ShareSheet.test.tsx',
      'src/components/__tests__/JoinShareModal.test.tsx',
      'src/formal/__tests__/syncMerge.conformance.test.ts',
      'src/formal/__tests__/syncCoordinator.modelCheck.test.ts',
      'src/formal/__tests__/storageAndShare.proof.test.ts',
      'src/__tests__/modelFieldPreservation.test.ts',
    ],
    formalZ3Tests: [
      'src/formal/__tests__/syncMerge.z3.formal.test.ts',
      'src/formal/__tests__/syncCoordinator.z3.formal.test.ts',
    ],
    e2eSpecs: [
      'e2e/cuj-08-draft-recovery-drive-pwa.spec.ts',
      'e2e/cuj-09-multi-user-sharing.spec.ts',
    ],
    runAiEvalFast: false,
    runPerf: false,
  },
  {
    id: 'yoto-myo',
    label: 'CUJ-13 Yoto MYO Upload',
    patterns: [
      'src/yoto/**',
      'src/components/YotoUploadSheet.*',
      'src/views/settings/YotoSettingsSection.tsx',
      'public/yoto-callback.html',
      'e2e/cuj-13-yoto-myo-upload.spec.ts',
    ],
    unitTests: [
      'src/yoto/__tests__/yotoAuth.test.ts',
      'src/yoto/__tests__/yotoUploadService.test.ts',
      'src/utils/__tests__/fetchWithTimeout.test.ts',
      'src/__tests__/modelFieldPreservation.test.ts',
    ],
    formalZ3Tests: [],
    e2eSpecs: ['e2e/cuj-13-yoto-myo-upload.spec.ts'],
    runAiEvalFast: false,
    runPerf: false,
  },
  {
    id: 'book-merge',
    label: 'CUJ-14 Merge Duplicate Books',
    patterns: [
      'src/storage/bookMerge.ts',
      'src/storage/__tests__/bookMerge.test.ts',
      'src/components/MergeBooksSheet.*',
      'e2e/cuj-14-merge-duplicate-books.spec.ts',
    ],
    unitTests: [
      'src/storage/__tests__/bookMerge.test.ts',
      'src/__tests__/modelFieldPreservation.test.ts',
      'src/formal/__tests__/syncMerge.conformance.test.ts',
    ],
    formalZ3Tests: ['src/formal/__tests__/syncMerge.z3.formal.test.ts'],
    e2eSpecs: ['e2e/cuj-14-merge-duplicate-books.spec.ts'],
    runAiEvalFast: false,
    runPerf: false,
  },
  {
    id: 'audiobook-player',
    label: 'CUJ-05 Minimalistic Audiobook Player',
    patterns: [
      'src/player/**',
      'src/components/AudioPlayerSheet.*',
      'src/components/MiniPlayerBar.*',
      'src/formal/specs/storageAndShareSpec.ts',
      'e2e/cuj-05-audiobook-player.spec.ts',
    ],
    unitTests: [
      'src/player/__tests__/PlayerContext.test.tsx',
      'src/formal/__tests__/storageAndShare.proof.test.ts',
    ],
    formalZ3Tests: [],
    e2eSpecs: ['e2e/cuj-05-audiobook-player.spec.ts'],
    runAiEvalFast: false,
    runPerf: false,
  },
  {
    id: 'books-and-chapters',
    label: 'CUJ-01/04 Book & Chapter Management',
    patterns: [
      'src/views/LibraryView.*',
      'src/views/ProjectDetailView.*',
      'src/components/BookEditorSheet.*',
      'src/components/BookCover.*',
      'src/components/ChapterReorderList.*',
      'src/components/RecordingCard.*',
      'src/components/ConfirmDialog*',
      'src/components/__tests__/ConfirmDialog.test.tsx',
      'src/utils/imageResize.ts',
      'src/hooks/useLibraryData.ts',
      'src/hooks/useToasts.ts',
      'src/__tests__/appFlow.test.tsx',
      'e2e/cuj-01-book-management.spec.ts',
      'e2e/cuj-04-chapter-management.spec.ts',
    ],
    unitTests: [
      'src/components/__tests__/ConfirmDialog.test.tsx',
      'src/__tests__/appFlow.test.tsx',
      'src/__tests__/modelFieldPreservation.test.ts',
    ],
    formalZ3Tests: [],
    e2eSpecs: [
      'e2e/cuj-01-book-management.spec.ts',
      'e2e/cuj-04-chapter-management.spec.ts',
    ],
    runAiEvalFast: false,
    runPerf: false,
  },
  {
    id: 'settings-themes-pwa',
    label: 'CUJ-06/08 Settings, 10-Theme Switcher & PWA Install',
    patterns: [
      'src/styles/themes/**',
      'src/styles/themes.ts',
      'src/styles/__tests__/themes.test.ts',
      'src/components/ThemeSwitcherSheet.*',
      'src/components/IosInstallGuideModal.*',
      'src/components/InfoTip.*',
      'src/components/ToggleRow.tsx',
      'src/views/SettingsSheet.*',
      'src/views/settings/**',
      'src/views/__tests__/SettingsSheet.test.tsx',
      'src/storage/settings.ts',
      'src/storage/__tests__/settings.test.ts',
      'src/pwa/**',
      'src/formal/specs/settingsLifecycleSpec.ts',
      'src/formal/__tests__/settingsLifecycle.*',
      'e2e/cuj-06-library-browsing-themes.spec.ts',
    ],
    unitTests: [
      'src/styles/__tests__/themes.test.ts',
      'src/views/__tests__/SettingsSheet.test.tsx',
      'src/views/settings/__tests__/changelogContent.test.ts',
      'src/storage/__tests__/settings.test.ts',
      'src/pwa/__tests__/installPrompt.test.ts',
      'src/pwa/__tests__/updateController.test.ts',
      'src/formal/__tests__/settingsLifecycle.modelCheck.test.ts',
      'src/__tests__/repoInvariants.test.ts',
    ],
    formalZ3Tests: [
      'src/formal/__tests__/settingsLifecycle.z3.formal.test.ts',
    ],
    e2eSpecs: [
      'e2e/cuj-06-library-browsing-themes.spec.ts',
      'e2e/cuj-08-draft-recovery-drive-pwa.spec.ts',
    ],
    runAiEvalFast: false,
    runPerf: false,
  },
  {
    id: 'navigation-history',
    label: 'CUJ-11 History Back/Forward Navigation',
    patterns: [
      'src/navigation/**',
      'src/hooks/useHashRoute.ts',
      'e2e/cuj-11-history-back-forward-navigation.spec.ts',
    ],
    unitTests: ['src/navigation/__tests__/appHistory.test.ts'],
    formalZ3Tests: [],
    e2eSpecs: ['e2e/cuj-11-history-back-forward-navigation.spec.ts'],
    runAiEvalFast: false,
    runPerf: false,
  },
  {
    id: 'storage-and-utils',
    label: 'IndexedDB Storage & Core Utilities',
    patterns: [
      'src/storage/db.ts',
      'src/storage/__tests__/db.test.ts',
      'src/utils/format.ts',
      'src/utils/blob.ts',
      'src/utils/appVersion.ts',
      'src/utils/__tests__/**',
    ],
    unitTests: [
      'src/storage/__tests__/db.test.ts',
      'src/utils/__tests__/format.test.ts',
      'src/utils/__tests__/appVersion.test.ts',
      'src/__tests__/modelFieldPreservation.test.ts',
      'src/formal/__tests__/storageAndShare.proof.test.ts',
    ],
    formalZ3Tests: [],
    e2eSpecs: [
      'e2e/cuj-01-book-management.spec.ts',
      'e2e/cuj-04-chapter-management.spec.ts',
      'e2e/cuj-08-draft-recovery-drive-pwa.spec.ts',
    ],
    runAiEvalFast: false,
    runPerf: false,
  },
  {
    id: 'repo-invariants-and-hooks',
    label: 'Repository Invariants & Test Router',
    patterns: [
      'scripts/testImpactMap.mjs',
      'scripts/testImpactMap.d.mts',
      'scripts/runAffectedTests.mjs',
      '.githooks/**',
      'src/__tests__/repoInvariants.test.ts',
      'src/__tests__/testImpactMap.test.ts',
      'src/__tests__/modelFieldPreservation.test.ts',
    ],
    unitTests: [
      'src/__tests__/repoInvariants.test.ts',
      'src/__tests__/testImpactMap.test.ts',
    ],
    formalZ3Tests: [],
    e2eSpecs: [],
    runAiEvalFast: false,
    runPerf: false,
  },
];

/**
 * Computes the exact affected verification plan for a list of changed file paths
 * (POSIX relative paths from repo root).
 */
export function planAffectedTests(rawChangedFiles) {
  const changedFiles = Array.from(
    new Set(
      (rawChangedFiles ?? [])
        .map((f) => String(f).trim().replace(/\\/g, '/').replace(/^\.\//, ''))
        .filter(Boolean),
    ),
  );

  if (changedFiles.length === 0) {
    return {
      mode: 'none',
      reason: 'No changed files detected',
      changedFiles: [],
      matchedJourneys: [],
      runTypecheck: false,
      unitTests: [],
      formalZ3Tests: [],
      e2eSpecs: [],
      runAiEvalFast: false,
      runPerf: false,
    };
  }

  // Fast path: docs-only changes need only repoInvariants.test.ts (CUJ/ADR registry & links)
  if (changedFiles.every((f) => matchesAny(f, DOCS_ONLY_PATTERNS))) {
    return {
      mode: 'docs',
      reason: 'Docs/CUJ/ADR-only changes',
      changedFiles,
      matchedJourneys: ['docs-only'],
      runTypecheck: false,
      unitTests: ['src/__tests__/repoInvariants.test.ts'],
      formalZ3Tests: [],
      e2eSpecs: [],
      runAiEvalFast: false,
      runPerf: false,
    };
  }

  // Core / cross-cutting infrastructure changes escalate to the full suite
  const fullTriggers = changedFiles.filter((f) =>
    matchesAny(f, FULL_SUITE_PATTERNS),
  );
  if (fullTriggers.length > 0) {
    return {
      mode: 'full',
      reason: `Cross-cutting core file(s) changed: ${fullTriggers.slice(0, 3).join(', ')}`,
      changedFiles,
      matchedJourneys: ['full'],
      runTypecheck: true,
      unitTests: ['ALL'],
      formalZ3Tests: ['ALL'],
      e2eSpecs: ['ALL'],
      runAiEvalFast: changedFiles.some((f) => f === 'src/types/models.ts'),
      runPerf: true,
    };
  }

  const matchedJourneys = [];
  const unitSet = new Set();
  const z3Set = new Set();
  const e2eSet = new Set();
  let runAiEvalFast = false;
  let runPerf = false;

  for (const rule of JOURNEY_IMPACT_RULES) {
    const hit = changedFiles.some((f) => matchesAny(f, rule.patterns));
    if (!hit) continue;
    matchedJourneys.push(rule.id);
    for (const u of rule.unitTests) unitSet.add(u);
    for (const z of rule.formalZ3Tests) z3Set.add(z);
    for (const e of rule.e2eSpecs) e2eSet.add(e);
    if (rule.runAiEvalFast) runAiEvalFast = true;
    if (rule.runPerf) runPerf = true;
  }

  // Always include directly modified test/spec files even if outside a named rule
  for (const f of changedFiles) {
    if (/^src\/.*\.formal\.test\.ts$/.test(f)) {
      z3Set.add(f);
    } else if (/^src\/.*\.test\.tsx?$/.test(f) && !f.endsWith('.eval.test.ts')) {
      unitSet.add(f);
    } else if (/^e2e\/cuj-.*\.spec\.ts$/.test(f)) {
      e2eSet.add(f);
    } else if (f.endsWith('.css') && f.startsWith('src/')) {
      // Any CSS edit should verify the mobile overflow & theme invariants
      unitSet.add('src/__tests__/repoInvariants.test.ts');
    }
  }

  // Include repoInvariants whenever any CUJ/ADR doc changed alongside code
  if (changedFiles.some((f) => matchesAny(f, DOCS_ONLY_PATTERNS))) {
    unitSet.add('src/__tests__/repoInvariants.test.ts');
  }

  if (
    matchedJourneys.length === 0 &&
    unitSet.size === 0 &&
    z3Set.size === 0 &&
    e2eSet.size === 0
  ) {
    return {
      mode: 'none',
      reason: 'No journey or test-impacting files changed',
      changedFiles,
      matchedJourneys: [],
      runTypecheck: false,
      unitTests: [],
      formalZ3Tests: [],
      e2eSpecs: [],
      runAiEvalFast: false,
      runPerf: false,
    };
  }

  const hasTsOrCodeChange = changedFiles.some((f) =>
    /\.(ts|tsx|mts|cts)$/.test(f),
  );

  return {
    mode: 'scoped',
    reason: `Matched journey(s): ${matchedJourneys.join(', ') || 'direct-tests'}`,
    changedFiles,
    matchedJourneys,
    runTypecheck: hasTsOrCodeChange,
    unitTests: Array.from(unitSet).sort(),
    formalZ3Tests: Array.from(z3Set).sort(),
    e2eSpecs: Array.from(e2eSet).sort(),
    runAiEvalFast,
    runPerf,
  };
}
