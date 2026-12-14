import type { RoutingResponse, RoutingSlot } from './contracts';

export type ModelProvider = RoutingResponse['providers'][number];
const metadata: Record<string, { label: string; subtitle: string; aliases: string; icon: string; monochrome?: boolean }> = {
  minimax: { label: 'MiniMax', subtitle: '国内站 / 国际站', aliases: '海螺 minimaxi', icon: 'minimax-color.svg' },
  deepseek: { label: 'DeepSeek', subtitle: '深度求索', aliases: '深度求索', icon: 'deepseek-color.svg' },
  gemini: { label: 'Google Gemini', subtitle: 'Google AI', aliases: '谷歌', icon: 'gemini-color.svg' },
  groq: { label: 'Groq', subtitle: 'GroqCloud', aliases: '', icon: 'groq.svg', monochrome: true },
  openrouter: { label: 'OpenRouter', subtitle: '模型聚合服务', aliases: '', icon: 'openrouter.svg', monochrome: true },
  openai: { label: 'OpenAI', subtitle: 'GPT', aliases: 'ChatGPT', icon: 'openai.svg', monochrome: true },
  anthropic: { label: 'Anthropic', subtitle: 'Claude', aliases: '克劳德', icon: 'claude-color.svg' },
};
export function providerInfo(id: string): { label: string; subtitle: string; aliases: string; icon: string; monochrome?: boolean } {
  return metadata[id] ?? { label: id || '选择服务商', subtitle: '自定义服务商', aliases: '', icon: 'custom-api.svg', monochrome: true };
}
export function splitModelSpec(spec: string | null | undefined) {
  const index = spec?.indexOf(':') ?? -1;
  return index < 0 ? { provider: '', model: '' } : { provider: spec!.slice(0, index).toLowerCase(), model: spec!.slice(index + 1) };
}
export function configuredForSlot(provider: ModelProvider | undefined, slot: RoutingSlot) {
  if (!provider) return false;
  return slot === 'research' ? provider.heavyConfigured : slot === 'fallback'
    ? provider.lightConfigured && provider.heavyConfigured : provider.lightConfigured;
}
export function matchingProviders(providers: ModelProvider[], search: string) {
  const words = search.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  return providers.filter(provider => {
    const info = providerInfo(provider.id);
    const text = `${provider.id} ${info.label} ${info.subtitle} ${info.aliases}`.toLowerCase();
    return words.every(word => text.includes(word));
  });
}
export function incompleteSelection(routes: RoutingResponse['routes'], providers: ModelProvider[]) {
  return Object.entries(routes).some(([slot, spec]) => {
    if (spec === null) return false;
    const selection = splitModelSpec(spec);
    return !selection.model.trim() || !configuredForSlot(providers.find(item => item.id === selection.provider), slot as RoutingSlot);
  });
}
