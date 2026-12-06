import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  JOURNEY_IMPACT_RULES,
  planAffectedTests,
} from '../../scripts/testImpactMap.mjs';

const REPO_ROOT = path.resolve(__dirname, '../..');

describe('Journey-to-Test Impact Router (scripts/testImpactMap.mjs)', () => {
  it('maps every e2e/cuj-*.spec.ts in the repository and only references real existing test files', () => {
    const actualE2eSpecs = fs
      .readdirSync(path.join(REPO_ROOT, 'e2e'))
      .filter((f) => f.startsWith('cuj-') && f.endsWith('.spec.ts'))
      .map((f) => `e2e/${f}`)
      .sort();

    const mappedUnitAndZ3Tests = new Set<string>();
    const mappedE2eSpecs = new Set<string>();
    for (const rule of JOURNEY_IMPACT_RULES) {
      for (const spec of rule.e2eSpecs) {
        mappedE2eSpecs.add(spec);
        expect(
          fs.existsSync(path.join(REPO_ROOT, spec)),
          `Missing E2E spec referenced by rule "${rule.id}": ${spec}`,
        ).toBe(true);
      }
      for (const u of rule.unitTests) {
        mappedUnitAndZ3Tests.add(u);
        expect(
          fs.existsSync(path.join(REPO_ROOT, u)),
          `Missing unit test referenced by rule "${rule.id}": ${u}`,
        ).toBe(true);
      }
      for (const z of rule.formalZ3Tests) {
        mappedUnitAndZ3Tests.add(z);
        expect(
          fs.existsSync(path.join(REPO_ROOT, z)),
          `Missing Z3 formal test referenced by rule "${rule.id}": ${z}`,
        ).toBe(true);
      }
    }

    for (const spec of actualE2eSpecs) {
      expect(
        mappedE2eSpecs.has(spec),
        `${spec} must be registered in scripts/testImpactMap.mjs so affected-test routing never drops a CUJ`,
      ).toBe(true);
    }

    // Verify every unit and formal Z3 test under src/ (excluding opt-in *.eval.test.ts) is mapped
    const collectSrcTests = (dir: string): string[] => {
      const results: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          results.push(...collectSrcTests(full));
        } else if (
          /\.test\.tsx?$/.test(entry.name) &&
          !entry.name.endsWith('.eval.test.ts')
        ) {
          results.push(path.relative(REPO_ROOT, full).replace(/\\/g, '/'));
        }
      }
      return results;
    };

    for (const testFile of collectSrcTests(path.join(REPO_ROOT, 'src')).sort()) {
      expect(
        mappedUnitAndZ3Tests.has(testFile),
        `${testFile} must be mapped in scripts/testImpactMap.mjs so affected-test hooks never orphan a test`,
      ).toBe(true);
    }
  });

  it('exits early (mode=none) when no key journey files changed', () => {
    const empty = planAffectedTests([]);
    expect(empty.mode).toBe('none');
    expect(empty.unitTests).toEqual([]);
    expect(empty.e2eSpecs).toEqual([]);

    const unrelated = planAffectedTests(['.gitignore', '.env.example', 'auth-broker/README.md']);
    expect(unrelated.mode).toBe('none');
    expect(unrelated.runTypecheck).toBe(false);
    expect(unrelated.runPerf).toBe(false);
  });

  it('routes docs-only edits to repoInvariants.test.ts with zero typecheck/E2E/perf', () => {
    const plan = planAffectedTests([
      'README.md',
      'cuj/CUJ-15-on-device-chapter-title.md',
      'adr/ADR-14-on-device-chapter-title-intelligence.md',
    ]);
    expect(plan.mode).toBe('docs');
    expect(plan.runTypecheck).toBe(false);
    expect(plan.unitTests).toEqual(['src/__tests__/repoInvariants.test.ts']);
    expect(plan.e2eSpecs).toEqual([]);
    expect(plan.runPerf).toBe(false);
  });

  it('routes CUJ-15 On-Device Chapter Title changes strictly to AI unit, formal, fast AI eval, and CUJ-15 E2E', () => {
    const plan = planAffectedTests(['src/ai/chapterTitleExtractor.ts']);
    expect(plan.mode).toBe('scoped');
    expect(plan.matchedJourneys).toEqual(['ai-chapter-title']);
    expect(plan.runTypecheck).toBe(true);
    expect(plan.runAiEvalFast).toBe(true);
    expect(plan.runPerf).toBe(false);
    expect(plan.unitTests).toContain('src/ai/__tests__/chapterTitleExtractor.test.ts');
    expect(plan.unitTests).toContain(
      'src/formal/__tests__/chapterTitleLifecycle.modelCheck.test.ts',
    );
    expect(plan.formalZ3Tests).toEqual([
      'src/formal/__tests__/chapterTitleLifecycle.z3.formal.test.ts',
    ]);
    expect(plan.e2eSpecs).toEqual(['e2e/cuj-15-on-device-chapter-title.spec.ts']);
  });

  it('routes isolated Yoto, Drive, Player, Import, and Navigation changes strictly to their own journeys', () => {
    const yoto = planAffectedTests(['src/yoto/yotoClient.ts']);
    expect(yoto.mode).toBe('scoped');
    expect(yoto.matchedJourneys).toEqual(['yoto-myo']);
    expect(yoto.e2eSpecs).toEqual(['e2e/cuj-13-yoto-myo-upload.spec.ts']);
    expect(yoto.runPerf).toBe(false);
    expect(yoto.runAiEvalFast).toBe(false);

    const drive = planAffectedTests(['src/drive/syncService.ts']);
    expect(drive.matchedJourneys).toEqual(['drive-sync-sharing']);
    expect(drive.formalZ3Tests).toEqual([
      'src/formal/__tests__/syncCoordinator.z3.formal.test.ts',
      'src/formal/__tests__/syncMerge.z3.formal.test.ts',
    ]);
    expect(drive.e2eSpecs).toEqual([
      'e2e/cuj-08-draft-recovery-drive-pwa.spec.ts',
      'e2e/cuj-09-multi-user-sharing.spec.ts',
    ]);
    expect(drive.runPerf).toBe(false);

    const nav = planAffectedTests(['src/navigation/appHistory.ts']);
    expect(nav.matchedJourneys).toEqual(['navigation-history']);
    expect(nav.unitTests).toEqual(['src/navigation/__tests__/appHistory.test.ts']);
    expect(nav.e2eSpecs).toEqual([
      'e2e/cuj-11-history-back-forward-navigation.spec.ts',
    ]);
  });

  it('enables the Chrome recording perf gate only when studio/audio/waveform files change', () => {
    const studio = planAffectedTests(['src/audio/recordingEngine.ts']);
    expect(studio.mode).toBe('scoped');
    expect(studio.matchedJourneys).toEqual(['studio-recording']);
    expect(studio.runPerf).toBe(true);
    expect(studio.e2eSpecs).toEqual([
      'e2e/cuj-02-core-recording.spec.ts',
      'e2e/cuj-03-scrub-preview-punchin.spec.ts',
      'e2e/cuj-07-quality-and-devices.spec.ts',
    ]);

    const player = planAffectedTests(['src/player/PlayerContext.tsx']);
    expect(player.runPerf).toBe(false);
    expect(player.e2eSpecs).toEqual(['e2e/cuj-05-audiobook-player.spec.ts']);
  });

  it('escalates cross-cutting core edits to full verification', () => {
    const appEdit = planAffectedTests(['src/App.tsx']);
    expect(appEdit.mode).toBe('full');
    expect(appEdit.runPerf).toBe(true);

    const modelEdit = planAffectedTests(['src/types/models.ts']);
    expect(modelEdit.mode).toBe('full');
    expect(modelEdit.runAiEvalFast).toBe(true);
  });
});
