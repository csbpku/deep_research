'use client';

import { useQuery } from '@tanstack/react-query';
import { Accordion, AccordionDetails, AccordionSummary, Alert, Autocomplete, Box, Button, Chip, Paper, Stack, TextField, Typography } from '@mui/material';
import { ChevronDown, GitBranch, Languages, Radar, RefreshCw, Sparkles } from 'lucide-react';
import type { DirectoryResponse, RoutingResponse, RoutingSlot } from './contracts';
import { configuredForSlot, providerInfo, splitModelSpec } from './provider-options';
import { ProviderPicker } from './ProviderPicker';

const labels = { utility: '日常任务', research: '深度研究', translation: '翻译', fallback: '备用模型' };
const descriptions = {
  utility: '雷达摘要、评分、专题处理与通用问答', research: '研究报告的主要分析与写作',
  translation: 'Reader 正文翻译', fallback: '主模型调用失败时使用',
};
const icons = { utility: Radar, research: Sparkles, translation: Languages, fallback: GitBranch };

export function ModelRouteCard({ slot, override, effective, defaultSpec, providers, disabled, onChange }: {
  slot: RoutingSlot; override: string | null | undefined; effective: string | null;
  defaultSpec: string | null; providers: RoutingResponse['providers']; disabled: boolean; onChange: (value: string | null | undefined) => void;
}) {
  const label = labels[slot];
  const Icon = icons[slot];
  const off = override === null || (override === undefined && defaultSpec === null);
  const selection = splitModelSpec(override === undefined ? defaultSpec : override);
  const providerId = selection.provider || 'minimax';
  const provider = providers.find(item => item.id === providerId);
  const configured = configuredForSlot(provider, slot);
  const info = providerInfo(providerId);
  const fallbackChoice = defaultSpec ?? providers.find(item => item.id === 'minimax')?.models[0] ?? 'minimax:MiniMax-M3.1-Flash';
  const directory = useQuery<DirectoryResponse>({
    queryKey: ['admin-model-directory', providerId, slot], enabled: false, retry: false,
    queryFn: async () => {
      const response = await fetch(`/api/admin/models?${new URLSearchParams({ provider: providerId, slot })}`, { cache: 'no-store' });
      let data: (DirectoryResponse & { message?: string }) | null = null;
      try {
        data = await response.json() as DirectoryResponse & { message?: string };
      } catch {
        data = null;
      }
      if (!response.ok || !data) throw new Error(data?.message || '未能读取模型列表');
      return data;
    },
  });
  const options = new Map<string, { id: string; label: string }>();
  (provider?.models ?? []).forEach(spec => {
    const { model } = splitModelSpec(spec);
    options.set(model, { id: model, label: model });
  });
  directory.data?.models.forEach(model => options.set(model.id, model));
  if (selection.model && !options.has(selection.model)) options.set(selection.model, { id: selection.model, label: selection.model });
  const modelOptions = [...options.values()];
  const selectedModel = modelOptions.find(option => option.id === selection.model) ?? null;
  return <Paper component="section" aria-label={`${label}模型配置`} variant="outlined" sx={{ p: { xs: 2, md: 2.5 }, minWidth: 0 }}>
    <Stack spacing={2}>
      <Stack direction="row" spacing={1.5} sx={{ alignItems: 'flex-start' }}>
        <Box sx={{ p: 1, borderRadius: 1.5, bgcolor: 'action.hover', display: 'flex' }}><Icon size={20} /></Box>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography component="h3" variant="subtitle1" sx={{ fontWeight: 600 }}>{label}</Typography>
          <Typography variant="caption" color="text.secondary">{descriptions[slot]}</Typography>
        </Box>
        <Chip size="small" label={override === undefined ? '跟随默认' : override === null ? '已关闭' : '自定义'} variant="outlined" />
      </Stack>
      {off ? <Typography variant="body2" color="text.secondary">已关闭备用模型，主模型失败时不会转用其他模型。</Typography> : <>
        <ProviderPicker label={label} value={providerId} providers={providers} slot={slot} disabled={disabled}
          onChange={value => { if (value !== providerId) onChange(`${value}:`); }} />
        {!configured && <Alert severity="info">使用 {info.label} 前，请先在服务端配置 {provider?.credentialEnv ?? '对应凭据'}。</Alert>}
        <Box>
          <Autocomplete options={modelOptions} value={selectedModel} disabled={disabled || !configured}
            getOptionLabel={option => option.label} getOptionKey={option => option.id}
            isOptionEqualToValue={(a, b) => a.id === b.id} openOnFocus
            filterOptions={(items, state) => items.filter(item => `${item.id} ${item.label}`.toLowerCase().includes(state.inputValue.toLowerCase()))}
            onChange={(_, option) => onChange(`${providerId}:${option?.id ?? ''}`)}
            clearText="清除模型选择" openText="展开模型列表" closeText="收起模型列表"
            noOptionsText="没有匹配的模型，可读取服务商列表或手动填写模型 ID。"
            renderOption={({ key, ...props }, option) => <Box component="li" key={key} {...props} sx={{ display: 'block !important', overflowWrap: 'anywhere' }}>
              <Typography variant="body2">{option.label}</Typography>
              {option.label !== option.id && <Typography variant="caption" color="text.secondary">{option.id}</Typography>}
            </Box>}
            renderInput={params => <TextField {...params} label={`${label}模型`} placeholder="选择或搜索模型" />}
          />
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center', justifyContent: 'space-between', mt: 0.75 }}>
            <Typography variant="caption" color="text.secondary">{directory.data ? `已读取 ${directory.data.models.length} 个模型` : '建议模型；可从服务商读取最新列表'}</Typography>
            <Button size="small" startIcon={<RefreshCw size={14} />} disabled={disabled || !configured || directory.isFetching}
              onClick={() => { void directory.refetch(); }} aria-label={`${label}读取模型列表`} sx={{ flexShrink: 0 }}>
              {directory.isFetching ? '读取中…' : '读取列表'}
            </Button>
          </Stack>
          {directory.error && <Alert severity="warning" sx={{ mt: 1 }}>{directory.error.message}</Alert>}
        </Box>
        <Accordion disableGutters elevation={0} sx={{ bgcolor: 'transparent', '&:before': { display: 'none' } }}>
          <AccordionSummary expandIcon={<ChevronDown size={16} />} sx={{ px: 0, minHeight: 36 }}>
            <Typography variant="body2" color="text.secondary">手动指定模型 ID</Typography>
          </AccordionSummary>
          <AccordionDetails sx={{ px: 0, pb: 0 }}>
            <TextField fullWidth size="small" label={`${label}模型 ID`} value={selection.model} disabled={disabled || !configured}
              placeholder="填写服务商提供的模型 ID" onChange={event => onChange(`${providerId}:${event.target.value.trim()}`)}
              helperText="实际可用范围取决于账号权限。" />
          </AccordionDetails>
        </Accordion>
      </>}
      <Box sx={{ borderTop: 1, borderColor: 'divider', pt: 1.5 }}>
        <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere', display: 'block' }}>
          当前生效：{effective ? `${providerInfo(splitModelSpec(effective).provider).label} · ${splitModelSpec(effective).model}` : '已关闭'}
        </Typography>
        <Stack direction="row" spacing={1} sx={{ mt: 0.5, flexWrap: 'wrap' }}>
          {override !== undefined && <Button size="small" disabled={disabled} onClick={() => onChange(undefined)}>跟随默认</Button>}
          {slot === 'fallback' && <Button size="small" disabled={disabled} onClick={() => onChange(off ? fallbackChoice : null)}>{off ? '选择备用模型' : '关闭备用模型'}</Button>}
        </Stack>
      </Box>
    </Stack>
  </Paper>;
}
