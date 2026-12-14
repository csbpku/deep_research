'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Box, Button, Chip, Stack, Typography } from '@mui/material';
import { RefreshCw, Save } from 'lucide-react';
import { routingSlots, type RoutingResponse, type RoutingSlot } from './contracts';
import { ModelRouteCard } from './ModelRouteCard';
import { incompleteSelection, providerInfo, splitModelSpec } from './provider-options';

type Routes = RoutingResponse['routes'];
async function readResponse(response: Response): Promise<RoutingResponse> {
  let data: (RoutingResponse & { message?: string }) | null = null;
  try {
    data = await response.json() as RoutingResponse & { message?: string };
  } catch {
    data = null;
  }
  if (!response.ok || !data) throw new Error(data?.message || '模型配置请求失败');
  return data;
}

export default function ModelRoutingConsole() {
  const queryClient = useQueryClient();
  const query = useQuery<RoutingResponse>({
    queryKey: ['admin-model-routing'],
    queryFn: async () => readResponse(await fetch('/api/admin/models', { cache: 'no-store' })), staleTime: 0,
  });
  const [draft, setDraft] = useState<{ revision: number; routes: Routes } | null>(null);
  const mutation = useMutation({
    mutationFn: async (value: { revision: number; routes: Routes }) => readResponse(await fetch('/api/admin/models', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
    })),
    onSuccess: data => { queryClient.setQueryData(['admin-model-routing'], data); setDraft(null); },
  });
  const data = query.data;
  const routes = draft?.routes ?? data?.routes ?? {};
  const incomplete = data ? incompleteSelection(routes, data.providers) : false;
  const activeProviders = data ? [...new Set((['utility', 'research', 'translation'] as const).map(slot => splitModelSpec(data.effective[slot]).provider))] : [];
  function edit(slot: RoutingSlot, value: string | null | undefined) {
    if (!data) return;
    const next = { ...routes };
    if (value === undefined) delete next[slot];
    else if (value === null) { if (slot === 'fallback') next.fallback = null; }
    else next[slot] = value;
    setDraft({ revision: draft?.revision ?? data.revision, routes: next }); mutation.reset();
  }
  return <Stack spacing={2.5}>
    <Box>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
        <Typography variant="h5" component="h2">模型选择</Typography>
        {activeProviders.length === 1 && <Chip size="small" variant="outlined" label={`当前主模型 · ${providerInfo(activeProviders[0]!).label}`} />}
      </Stack>
      <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75 }}>先选服务商，再选择或搜索模型。保存后用于新的模型请求。</Typography>
    </Box>
    {query.isPending && <Typography role="status">正在读取当前配置…</Typography>}
    {query.error && <Alert severity="error">{query.error.message}</Alert>}
    {mutation.error && <Alert severity="error">{mutation.error.message}</Alert>}
    {mutation.isSuccess && <Alert severity="success" role="status">已保存，后续模型请求将使用新配置。</Alert>}
    {data && <>
      {!data.editable && <Alert severity="warning">服务端尚未启用模型配置存储，当前仅可查看。</Alert>}
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'minmax(0, 1fr)', lg: 'repeat(2, minmax(0, 1fr))' }, gap: 2, alignItems: 'start' }}>
        {routingSlots.map(slot => <ModelRouteCard key={slot} slot={slot} override={routes[slot]} effective={data.effective[slot]} defaultSpec={data.defaults[slot]}
          providers={data.providers} disabled={!data.editable || mutation.isPending} onChange={value => edit(slot, value)} />)}
      </Box>
      <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
        <Button variant="contained" startIcon={<Save size={16} />} disabled={!draft || !data.editable || mutation.isPending || incomplete}
          onClick={() => { if (draft) mutation.mutate(draft); }}>{mutation.isPending ? '保存中…' : '保存模型选择'}</Button>
        <Button variant="outlined" startIcon={<RefreshCw size={16} />} disabled={mutation.isPending || query.isFetching}
          onClick={() => { setDraft(null); mutation.reset(); void query.refetch(); }}>刷新当前配置</Button>
        <Button disabled={!data.editable || mutation.isPending || Object.keys(routes).length === 0} onClick={() => { setDraft({ revision: draft?.revision ?? data.revision, routes: {} }); mutation.reset(); }}>恢复环境默认值</Button>
      </Stack>
      {incomplete && <Typography variant="body2" color="text.secondary" role="status">请补齐模型选择，并确认该用途的服务商凭据已配置。</Typography>}
      <Alert severity="info">免费层额度以服务商账号为准。OpenRouter 免费型号需搭配免费备用或关闭备用；Gemini 是否收费取决于项目计费设置。</Alert>
      <Typography variant="caption" color="text.secondary">密钥由服务端保管。这里控制平台模式；独立 Reader 与 AnythingLLM 仍单独配置。
        {data.updatedAt ? ` 最近保存：${new Date(data.updatedAt).toLocaleString('zh-CN')}` : ' 当前沿用环境默认配置。'}</Typography>
    </>}
  </Stack>;
}
