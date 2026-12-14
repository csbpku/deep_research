import { describe, expect, it } from 'vitest';
import { configuredForSlot, incompleteSelection, matchingProviders, providerInfo, splitModelSpec } from './provider-options';
const providers = [
  { id: 'minimax', lightConfigured: true, heavyConfigured: true, models: [], credentialEnv: 'MINIMAX_API_KEY' },
  { id: 'gemini', lightConfigured: true, heavyConfigured: false, models: [], credentialEnv: 'GEMINI_API_KEY' },
];
describe('Reader-style Admin selection', () => {
  it('preserves namespaced free model IDs while separating provider', () => {
    expect(splitModelSpec('openrouter:google/gemma-4-31b-it:free')).toEqual({ provider: 'openrouter', model: 'google/gemma-4-31b-it:free' });
  });
  it('blocks incomplete choices and wrong-tier credentials without modifying defaults', () => {
    expect(incompleteSelection({}, providers)).toBe(false);
    expect(incompleteSelection({ utility: 'gemini:' }, providers)).toBe(true);
    expect(incompleteSelection({ research: 'gemini:model' }, providers)).toBe(true);
    expect(incompleteSelection({ utility: 'gemini:model', fallback: null }, providers)).toBe(false);
    expect(configuredForSlot(providers[1], 'fallback')).toBe(false);
  });
  it('supports Reader-like Chinese and English provider search', () => {
    expect(matchingProviders(providers, '谷歌')).toEqual([providers[1]]);
    expect(matchingProviders(providers, 'MiniMax 海螺')).toEqual([providers[0]]);
  });
  it('marks monochrome provider icons for dark-mode contrast while keeping color icons untouched', () => {
    for (const id of ['groq', 'openai', 'openrouter']) {
      expect(providerInfo(id).monochrome).toBe(true);
    }
    for (const id of ['minimax', 'deepseek', 'gemini', 'anthropic']) {
      expect(providerInfo(id).monochrome).toBeUndefined();
    }
  });
});
