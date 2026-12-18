'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Box, Card, CardContent } from '@mui/material';
import { CheckCircle2, Sparkles, X } from 'lucide-react';
import { AdminActionDialog } from '@/components/admin/AdminActionDialog';
import { Button } from '../AdminMaterial';
import { FilterPills, QueueSkeleton } from './shared';
import type { CommentListResponse } from './types';

const COMMENT_STATUS_OPTIONS = [
  { key: 'pending', label: '待提炼' },
  { key: 'approved', label: '已提炼' },
  { key: 'rejected', label: '已拒绝' },
  { key: 'all', label: '全部' },
] as const;

export function CommentsTab() {
  const [status, setStatus] = useState<'pending' | 'approved' | 'rejected' | 'all'>('pending');
  const [promotingComment, setPromotingComment] = useState<{ id: string; defaultTitle: string; body: string } | null>(null);
  const [dismissingComment, setDismissingComment] = useState<{ id: string; excerpt: string } | null>(null);
  const queryClient = useQueryClient();

  const q = useQuery<CommentListResponse>({
    queryKey: ['admin-comments', status],
    queryFn: async () => {
      const params = new URLSearchParams({ status, page: '1', per_page: '30' });
      const r = await fetch(`/api/admin/comments?${params.toString()}`, { cache: 'no-store' });
      if (!r.ok) throw new Error('加载失败');
      return r.json();
    },
  });

  const promoteMut = useMutation({
    mutationFn: async (input: { id: string; title: string; body: string; tags: string[]; conclusion?: string }) => {
      const r = await fetch(`/api/admin/comments/${input.id}/promote`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: input.title, body: input.body, tags: input.tags, conclusion: input.conclusion }),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({ message: '提炼失败' }));
        throw new Error((err as { message?: string }).message ?? '提炼失败');
      }
      return r.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-comments'] });
      queryClient.invalidateQueries({ queryKey: ['admin-dashboard'] });
    },
  });

  const dismissMut = useMutation({
    mutationFn: async (input: { id: string; reason: string }) => {
      const r = await fetch(`/api/admin/comments/${input.id}/dismiss`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: input.reason }),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({ message: '拒绝失败' }));
        throw new Error((err as { message?: string }).message ?? '拒绝失败');
      }
      return r.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-comments'] });
      queryClient.invalidateQueries({ queryKey: ['admin-dashboard'] });
    },
  });

  return (
    <div>
      <FilterPills
        options={COMMENT_STATUS_OPTIONS}
        value={status}
        onChange={setStatus}
        trailing={`共 ${q.data?.total ?? '?'} 条`}
      />

      {q.isLoading && <QueueSkeleton />}
      {q.isError && <Box component="p" sx={{ fontSize: 'var(--dr-type-body)', color: 'error.main' }}>{(q.error as Error).message}</Box>}

      <Box component="ul" sx={{ display: 'grid', listStyle: 'none', gap: 1.5, p: 0 }}>
        {(q.data?.items ?? []).map((it) => (
          <li key={it.id}>
            <Card sx={{ transition: 'color, background-color, border-color var(--dr-motion-fast)', transitionDuration: '200ms', '&:hover': { borderColor: 'color-mix(in srgb, var(--dr-color-primary) 40%, var(--dr-color-outline))' } }}>
              <CardContent sx={{ p: 2 }}>
                <Box component="p" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
                  <Box component="strong" sx={{ fontWeight: 'var(--dr-weight-medium)', color: 'text.primary' }}>{it.author.name}</Box>（
                  {it.author.email}） · {new Date(it.createdAt).toLocaleString('zh-CN')} ·
                  <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
                    <Box component={Sparkles} sx={{ width: 12, height: 12 }} />
                    {it.starCount}
                  </Box>
                  {it.targetType === 'summary' && it.summary && (
                    <>
                      · 来自摘要:
                      <Box component={Link} href={`/radar/${it.summary.id}`} sx={{ color: 'primary.main', '&:hover': { textDecoration: 'underline' } }}>
                        {it.summary.title}
                      </Box>
                    </>
                  )}
                  {it.targetType === 'research' && it.research && (
                    <>
                      · 来自调研库:
                      <Box
                        component={Link}
                        href={`/researches/${it.research.id}`}
                        sx={{ color: 'primary.main', '&:hover': { textDecoration: 'underline' } }}
                      >
                        {it.research.title}
                      </Box>
                    </>
                  )}
                </Box>

                <Box component="blockquote" sx={{ my: 1, borderRadius: '0 var(--dr-radius-xs) var(--dr-radius-xs) 0', borderLeft: '2px solid var(--dr-color-outline)', borderLeftColor: 'var(--dr-color-primary)', backgroundColor: 'var(--dr-color-surface-container)', px: 1.5, py: 1, fontSize: 'var(--dr-type-body)', lineHeight: 'var(--dr-line-height-body)' }}>
                  {it.body}
                </Box>

                {it.promoteStatus === 'nominated' && (
                  <Box component="div" sx={{ display: 'flex', gap: 1 }}>
                    <Button
                      type="button"
                      size="xs"
                      disabled={promoteMut.isPending || dismissMut.isPending}
                      onClick={() => setPromotingComment({ id: it.id, defaultTitle: it.body.slice(0, 30), body: it.body })}
                    >
                      <Sparkles />
                      提炼为知识卡片
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      sx={{ color: 'error.main' }}
                      disabled={dismissMut.isPending}
                      onClick={() => setDismissingComment({ id: it.id, excerpt: it.body.slice(0, 80) })}
                    >
                      <X />
                      拒绝
                    </Button>
                  </Box>
                )}
                {it.promoteStatus === 'approved' && (
                  <Box component="p" sx={{ display: 'flex', alignItems: 'center', gap: 0.5, fontSize: 'var(--dr-type-caption)', color: 'success.main' }}>
                    <Box component={CheckCircle2} sx={{ width: 14, height: 14 }} />
                    已提炼为知识卡片
                  </Box>
                )}
                {it.promoteStatus === 'rejected' && (
                  <Box component="p" sx={{ fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>已拒绝</Box>
                )}
              </CardContent>
            </Card>
          </li>
        ))}
      </Box>

      <AdminActionDialog
        open={!!promotingComment}
        onOpenChange={(o) => !o && setPromotingComment(null)}
        title="提炼为知识卡片"
        description="系统会基于评论原文生成知识卡片，标题可自定义。"
        fields={[
          { kind: 'text', id: 'title', label: '知识卡片标题', required: true, maxLength: 80, defaultValue: promotingComment?.defaultTitle },
          { kind: 'markdown', id: 'body', label: '知识卡片正文', required: true, defaultValue: promotingComment?.body, maxLength: 50000, rows: 10 },
          { kind: 'tags', id: 'tags', label: '标签', defaultValue: [], maxTagLength: 40, maxTags: 10 },
          { kind: 'textarea', id: 'conclusion', label: '结论（可选）', rows: 3, maxLength: 2000 },
        ]}
        confirmLabel="提炼"
        pending={promoteMut.isPending}
        onSubmit={async (values) => {
          if (!promotingComment) return;
          await promoteMut.mutateAsync({ id: promotingComment.id, title: String(values.title), body: String(values.body), tags: Array.isArray(values.tags) ? values.tags : [], conclusion: String(values.conclusion || '').trim() || undefined });
          setPromotingComment(null);
        }}
      />

      <AdminActionDialog
        open={!!dismissingComment}
        onOpenChange={(o) => !o && setDismissingComment(null)}
        title="拒绝评论提名"
        description={dismissingComment ? <>评论原文：<Box component="span" sx={{ color: 'text.primary' }}>{dismissingComment.excerpt}{dismissingComment.excerpt.length === 80 ? '…' : ''}</Box></> : undefined}
        fields={[
          { kind: 'textarea', id: 'reason', label: '拒绝原因', required: true, rows: 3, placeholder: '例如：与精华主题不符' },
        ]}
        confirmLabel="确认拒绝"
        destructive
        pending={dismissMut.isPending}
        onSubmit={async (values) => {
          if (!dismissingComment) return;
          await dismissMut.mutateAsync({ id: dismissingComment.id, reason: String(values.reason) });
          setDismissingComment(null);
        }}
      />
    </div>
  );
}
