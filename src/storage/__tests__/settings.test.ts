import { afterEach, describe, expect, it } from 'vitest';
import { getDefaultSettings, loadSettings, saveSettings } from '../settings';

describe('settings persistence', () => {
  afterEach(() => {
    window.localStorage.clear();
  });

  it('defaults autoChapterTitle to auto and autoChapterTitleModel to balanced, persisting transitions', () => {
    const defaults = getDefaultSettings();
    expect(defaults.autoChapterTitle).toBe('auto');
    expect(defaults.autoChapterTitleModel).toBe('balanced');

    saveSettings({
      ...defaults,
      autoChapterTitle: 'on',
      autoChapterTitleModel: 'accurate',
    });
    const loaded = loadSettings();
    expect(loaded.autoChapterTitle).toBe('on');
    expect(loaded.autoChapterTitleModel).toBe('accurate');

    saveSettings({ ...defaults, autoChapterTitle: 'off', autoChapterTitleModel: 'turbo' });
    expect(loadSettings().autoChapterTitle).toBe('off');
    expect(loadSettings().autoChapterTitleModel).toBe('turbo');
  });

  it('normalizes legacy or malformed autoChapterTitle and model values safely', () => {
    window.localStorage.setItem(
      'storytape.settings.v1',
      JSON.stringify({ autoChapterTitle: true, autoChapterTitleModel: 'unknown' }),
    );
    expect(loadSettings().autoChapterTitle).toBe('on');
    expect(loadSettings().autoChapterTitleModel).toBe('balanced');

    window.localStorage.setItem(
      'storytape.settings.v1',
      JSON.stringify({ autoChapterTitle: false }),
    );
    expect(loadSettings().autoChapterTitle).toBe('off');

    window.localStorage.setItem(
      'storytape.settings.v1',
      JSON.stringify({ autoChapterTitle: 'unexpected' }),
    );
    expect(loadSettings().autoChapterTitle).toBe('auto');
  });
});
