'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Autocomplete, Box, Button, Chip, Paper, Stack, TextField, Typography } from '@mui/material';
import { RefreshCw, Save } from 'lucide-react';
import { routingSlots, type RoutingResponse, type RoutingSlot } from './contracts';

const labels: Record<RoutingSlot, string> = {
  utility: '日常任务', research: '深度研究', translation: '翻译', fallback: '备用模型',
};
const help: Record<RoutingSlot, string> = {
  utility: '雷达评分、摘要、专题处理和通用问答。',
  research: '研究报告的主要分析和写作调用。',
  translation: 'Reader 正文翻译；图片仍使用单独配置的视觉模型。',
  fallback: '主模型调用失败时使用。选免费模型试用时，建议关闭备用。',
};
const DEFAULT = '使用环境默认值';
const DISABLED = '关闭备用模型';
type Routes = RoutingResponse['routes'];

async function readResponse(response: Response): Promise<RoutingResponse> {
  const data = await response.json() as RoutingResponse & { message?: string };
  if (!response.ok) throw new Error(data.message || '模型配置请求失败');
  return data;
}

export default function ModelRoutingConsole() {
  const queryClient = useQueryClient();
  const query = useQuery<RoutingResponse>({
    queryKey: ['admin-model-routing'],
    queryFn: async () => readResponse(await fetch('/api/admin/models', { cache: 'no-store' })),
    staleTime: 0,
  });
  const [draft, setDraft] = useState<{ revision: number; routes: Routes } | null>(null);
  const mutation = useMutation({
    mutationFn: async (value: { revision: number; routes: Routes }) => readResponse(await fetch('/api/admin/models', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
    })),
    onSuccess: (data) => {
      queryClient.setQueryData(['admin-model-routing'], data);
      setDraft(null);
    },
  });
  const data = query.data;
  const routes = draft?.routes ?? data?.routes ?? {};
  function edit(slot: RoutingSlot, value: string) {
    if (!data) return;
    const next = { ...routes };
    const cleaned = value.trim();
    if (!cleaned || cleaned === DEFAULT) delete next[slot];
    else if (slot === 'fallback' && cleaned === DISABLED) next.fallback = null;
    else next[slot] = cleaned;
    setDraft({ revision: draft?.revision ?? data.revision, routes: next });
    mutation.reset();
  }
  return (
    <Stack spacing={2}>
      <Box>
        <Typography variant="h5" component="h2">模型选择</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
          按用途选择模型，保存后用于新的模型请求。密钥由服务端保管。
        </Typography>
      </Box>
      <Alert severity="info">
        免费层有请求频率和每日额度限制，具体以服务商账号为准。模型名称本身不保证免费；Gemini 是否收费取决于项目计费设置。
        OpenRouter 免费型号只能搭配免费备用或关闭备用。
      </Alert>
      {query.isPending && <Typography role="status">正在读取当前配置…</Typography>}
      {query.error && <Alert severity="error">{query.error.message}</Alert>}
      {mutation.error && <Alert severity="error">{mutation.error.message}</Alert>}
      {mutation.isSuccess && <Alert severity="success" role="status">已保存，后续模型请求将使用新配置。</Alert>}
      {data && <>
        {!data.editable && <Alert severity="warning">服务端尚未启用模型配置存储，当前仅可查看。请配置 LLM_ROUTING_CONFIG_PATH。</Alert>}
        <Paper variant="outlined" sx={{ p: { xs: 2, md: 3 } }}>
          <Stack spacing={3}>
            {routingSlots.map((slot) => {
              const current = routes[slot] === null ? DISABLED : routes[slot] ?? DEFAULT;
              const suggestions = data.providers.filter((provider) => (
                slot === 'research' ? provider.heavyConfigured : slot === 'fallback'
                  ? provider.heavyConfigured && provider.lightConfigured : provider.lightConfigured
              )).flatMap((provider) => provider.models);
              const options = [...new Set([DEFAULT, ...(slot === 'fallback' ? [DISABLED] : []), ...suggestions,
                ...(data.effective[slot] ? [data.effective[slot]!] : []), current])];
              return <Box key={slot}>
                <Autocomplete
                  freeSolo options={options} value={current}
                  disabled={!data.editable || mutation.isPending}
                  onInputChange={(_, value, reason) => { if (reason === 'input') edit(slot, value); }}
                  onChange={(_, value) => edit(slot, value ?? DEFAULT)}
                  renderInput={(params) => <TextField {...params} label={labels[slot]} helperText={help[slot]} />}
                />
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
                  当前生效：{data.effective[slot] ?? '已关闭'}
                </Typography>
              </Box>;
            })}
          </Stack>
        </Paper>
        <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
          <Button variant="contained" startIcon={<Save size={16} />} disabled={!draft || !data.editable || mutation.isPending}
            onClick={() => { if (draft) mutation.mutate(draft); }}>{mutation.isPending ? '保存中…' : '保存模型选择'}</Button>
          <Button variant="outlined" startIcon={<RefreshCw size={16} />} disabled={mutation.isPending || query.isFetching}
            onClick={() => { setDraft(null); mutation.reset(); void query.refetch(); }}>刷新当前配置</Button>
          <Button disabled={!data.editable || mutation.isPending} onClick={() => {
            setDraft({ revision: draft?.revision ?? data.revision, routes: {} }); mutation.reset();
          }}>恢复环境默认值</Button>
        </Stack>
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography variant="subtitle2" sx={{ mb: 1 }}>服务商凭据状态</Typography>
          <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
            {data.providers.map((provider) => <Chip key={provider.id} variant="outlined"
              color={provider.lightConfigured || provider.heavyConfigured ? 'success' : 'default'}
              label={`${provider.id} · ${provider.lightConfigured ? '日常已配置' : '日常未配置'} / ${provider.heavyConfigured ? '研究已配置' : '研究未配置'}`} />)}
          </Stack>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
            添加服务商需先在服务端配置对应的 API Key；也可填写已开通的精确 provider:model 名称。建议项不代表账号已获得该模型权限。
          </Typography>
        </Paper>
        <Typography variant="caption" color="text.secondary">
          平台模式使用这里的配置；独立 Reader 使用扩展内的模型设置，AnythingLLM 单独配置。
          {data.updatedAt ? ` 最近保存：${new Date(data.updatedAt).toLocaleString('zh-CN')}` : ' 当前沿用环境配置。'}
        </Typography>
      </>}
    </Stack>
  );
}
