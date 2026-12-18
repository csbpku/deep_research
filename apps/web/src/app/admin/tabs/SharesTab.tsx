'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Box, Card, CardContent } from '@mui/material';
import { AlertTriangle, Check, MessageSquare, X } from 'lucide-react';
import { AdminActionDialog } from '@/components/admin/AdminActionDialog';
import { Button } from '../AdminMaterial';
import { FilterPills, QueueSkeleton } from './shared';
import type { ShareListResponse } from './types';

const SHARE_STATUS_OPTIONS = [
  { key: 'pending', label: '待审核' },
  { key: 'approved', label: '已批准' },
  { key: 'rejected', label: '已拒绝' },
] as const;

export function SharesTab() {
  const [status, setStatus] = useState<'pending' | 'approved' | 'rejected'>('pending');
  const [page, setPage] = useState(1);
  const [rejectingShare, setRejectingShare] = useState<{ id: string; title: string } | null>(null);
  const queryClient = useQueryClient();

  const q = useQuery<ShareListResponse>({
    queryKey: ['admin-shares', status, page],
    queryFn: async () => {
      const params = new URLSearchParams({ status, page: String(page), per_page: '20' });
      const r = await fetch(`/api/admin/shares?${params.toString()}`, { cache: 'no-store' });
      if (!r.ok) throw new Error('加载失败');
      return r.json();
    },
  });

  const reviewMut = useMutation({
    mutationFn: async (input: { id: string; action: 'approve' | 'reject'; reason?: string }) => {
      const r = await fetch(`/api/admin/shares/${input.id}/review`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: input.action, reason: input.reason ?? '审核拒绝' }),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({ message: '操作失败' }));
        throw new Error((err as { message?: string }).message ?? '操作失败');
      }
      return r.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-shares'] });
      queryClient.invalidateQueries({ queryKey: ['admin-dashboard'] });
    },
  });

  return (
    <div>
      <FilterPills
        options={SHARE_STATUS_OPTIONS}
        value={status}
        onChange={(s) => {
          setStatus(s);
          setPage(1);
        }}
        trailing={`共 ${q.data?.total ?? '?'} 条`}
      />

      {q.isLoading && <QueueSkeleton />}
      {q.isError && <Box component="p" sx={{ fontSize: 'var(--dr-type-body)', color: 'error.main' }}>{(q.error as Error).message}</Box>}

      <Box component="ul" sx={{ display: 'grid', listStyle: 'none', gap: 1.5, p: 0 }}>
        {(q.data?.items ?? []).map((it) => (
          <li key={it.id}>
            <Card sx={{ transition: 'color, background-color, border-color var(--dr-motion-fast)', transitionDuration: '200ms', '&:hover': { borderColor: 'color-mix(in srgb, var(--dr-color-primary) 40%, var(--dr-color-outline))' } }}>
              <CardContent sx={{ p: 2 }}>
                <Box component="div" sx={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1.5 }}>
                  <Box component="div" sx={{ minWidth: 0, flex: '1 1 0%' }}>
                    <Box component="h3" sx={{ fontSize: 'var(--dr-type-title-small)', fontWeight: 'var(--dr-weight-semibold)' }}>
                      <Box
                        component="a"
                        href={it.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        sx={{ '&:hover': { color: 'primary.main', textDecoration: 'underline' } }}
                      >
                        {it.fetchedTitle ?? it.url}
                      </Box>
                    </Box>
                    <Box component="p" sx={{ mt: 0.5, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
                      分享人：{it.submitter.name}（{it.submitter.email}） ·{' '}
                      {new Date(it.createdAt).toLocaleString('zh-CN')}
                    </Box>
                    {it.userNote && (
                      <Box component="p" sx={{ mt: 1, display: 'flex', alignItems: 'flex-start', gap: 1, borderRadius: 'var(--dr-radius-xs)', backgroundColor: 'action.hover', px: 1, py: 0.5, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
                        <Box component={MessageSquare} sx={{ mt: 0.5, width: 12, height: 12, flexShrink: 0 }} />
                        {it.userNote}
                      </Box>
                    )}
                    {it.summaryText && (
                      <Box component="details" sx={{ mt: 1 }}>
                        <Box component="summary" sx={{ cursor: 'pointer', fontSize: 'var(--dr-type-caption)', color: 'primary.main' }}>查看 AI 摘要</Box>
                        <Box component="p" sx={{ mt: 0.5, whiteSpace: 'pre-wrap', fontSize: 'var(--dr-type-caption)', lineHeight: 'var(--dr-line-height-body)', color: 'text.secondary' }}>
                          {it.summaryText.slice(0, 500)}
                          {it.summaryText.length > 500 && '…'}
                        </Box>
                      </Box>
                    )}
                    {it.fetchErrorCode && (
                      <Box component="p" sx={{ mt: 0.5, display: 'flex', alignItems: 'center', gap: 0.5, fontSize: 'var(--dr-type-caption)', color: 'error.main' }}>
                        <Box component={AlertTriangle} sx={{ width: 12, height: 12 }} />
                        抓取失败：{it.fetchErrorCode}
                      </Box>
                    )}
                  </Box>
                  {status === 'pending' && (
                    <Box component="div" sx={{ display: 'flex', flexShrink: 0, flexDirection: 'column', gap: 1 }}>
                      <Button
                        type="button"
                        size="xs"
                        disabled={reviewMut.isPending || !it.summaryText}
                        onClick={() => reviewMut.mutate({ id: it.id, action: 'approve' })}
                      >
                        <Check />
                        批准
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        sx={{ color: 'error.main' }}
                        disabled={reviewMut.isPending}
                        onClick={() => setRejectingShare({ id: it.id, title: it.fetchedTitle ?? it.url })}
                      >
                        <X />
                        拒绝
                      </Button>
                    </Box>
                  )}
                </Box>
              </CardContent>
            </Card>
          </li>
        ))}
      </Box>

      {reviewMut.isError && (
        <Box component="p" sx={{ mt: 1, fontSize: 'var(--dr-type-caption)', color: 'error.main' }}>
          操作失败：{(reviewMut.error as Error).message}
        </Box>
      )}

      <AdminActionDialog
        open={!!rejectingShare}
        onOpenChange={(o) => !o && setRejectingShare(null)}
        title="拒绝分享"
        description={rejectingShare ? <>分享：<Box component="strong" sx={{ fontWeight: 'var(--dr-weight-medium)', color: 'text.primary' }}>{rejectingShare.title}</Box></> : undefined}
        fields={[
          { kind: 'textarea', id: 'reason', label: '拒绝原因', required: true, rows: 3, placeholder: '例如：与平台主题无关 / 内容质量不足' },
        ]}
        confirmLabel="确认拒绝"
        destructive
        pending={reviewMut.isPending}
        onSubmit={async (values) => {
          if (!rejectingShare) return;
          await reviewMut.mutateAsync({ id: rejectingShare.id, action: 'reject', reason: String(values.reason) });
          setRejectingShare(null);
        }}
      />
    </div>
  );
}
