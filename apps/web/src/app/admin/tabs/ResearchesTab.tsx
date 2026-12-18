'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Box, Card, CardContent } from '@mui/material';
import { Archive, Eye, Pencil, RotateCcw, Search as SearchIcon, Star } from 'lucide-react';
import { EmptyState } from '@/components/EmptyState';
import { Pagination } from '@/components/domain/Pagination';
import { StatusBadge } from '@/components/domain/StatusBadge';
import { AdminActionDialog } from '@/components/admin/AdminActionDialog';
import { Button, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../AdminMaterial';
import { FilterPills, QueueSkeleton, adminExcerpt } from './shared';
import type { AdminResearchListResponse } from './types';

const RESEARCH_STATUS_OPTIONS = [
  { key: 'all', label: '全部' },
  { key: 'draft', label: '草稿' },
  { key: 'published', label: '已发布' },
  { key: 'archived', label: '已归档' },
] as const;
type AdminResearchStatus = (typeof RESEARCH_STATUS_OPTIONS)[number]['key'];

const RESEARCH_TYPE_OPTIONS = [
  { key: 'all', label: '全部类型' },
  { key: 'research', label: '研究报告' },
  { key: 'knowledge', label: '知识卡片' },
] as const;
type AdminResearchType = (typeof RESEARCH_TYPE_OPTIONS)[number]['key'];

export function ResearchesTab() {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<AdminResearchStatus>('all');
  const [type, setType] = useState<AdminResearchType>('all');
  const [page, setPage] = useState(1);
  const [searchText, setSearchText] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [confirming, setConfirming] = useState<{
    id: string;
    title: string;
    action: 'archive' | 'restore';
  } | null>(null);

  const q = useQuery<AdminResearchListResponse>({
    queryKey: ['admin-researches', status, type, page, appliedQuery],
    queryFn: async () => {
      const params = new URLSearchParams({
        status,
        page: String(page),
        limit: '20',
      });
      if (type !== 'all') params.set('type', type);
      if (appliedQuery) params.set('q', appliedQuery);
      const r = await fetch(`/api/admin/researches?${params.toString()}`, { cache: 'no-store' });
      if (!r.ok) throw new Error('加载失败');
      return r.json();
    },
  });

  const actionMut = useMutation({
    mutationFn: async (input: { id: string; action: 'archive' | 'restore' }) => {
      const r = await fetch(`/api/admin/researches/${input.id}/${input.action}`, {
        method: 'POST',
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error((data as { message?: string }).message ?? '操作失败');
      }
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-researches'] });
      queryClient.invalidateQueries({ queryKey: ['admin-dashboard'] });
    },
  });

  const featureMut = useMutation({
    mutationFn: async (input: { id: string; action: 'feature' | 'unfeature' }) => {
      const r = await fetch(`/api/admin/researches/${input.id}/${input.action}`, {
        method: 'POST',
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error((data as { message?: string }).message ?? '操作失败');
      }
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-researches'] });
      queryClient.invalidateQueries({ queryKey: ['admin-dashboard'] });
    },
  });

  return (
    <div>
      <FilterPills
        options={RESEARCH_STATUS_OPTIONS}
        value={status}
        onChange={(next) => {
          setStatus(next);
          setPage(1);
        }}
        trailing={`共 ${q.data?.total ?? '?'} 条`}
      />

      <Box component="div" sx={{ mb: 1.5, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
        <Box
          component="form"
          sx={{ display: 'flex', minWidth: 220, flex: '1 1 0%', gap: 1, '@media (min-width:640px)': { maxWidth: 448 } }}
          onSubmit={(e) => {
            e.preventDefault();
            setAppliedQuery(searchText.trim());
            setPage(1);
          }}
        >
          <Box component="div" sx={{ position: 'relative', flex: '1 1 0%' }}>
            <Box component={SearchIcon} sx={{ pointerEvents: 'none', position: 'absolute', left: 12, top: '50%', width: 16, height: 16, transform: 'translateY(-50%)', color: 'text.secondary' }} />
            <Input
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="搜索标题、正文或标签…"
              aria-label="搜索研究库"
              sx={{ pl: 4.5 }}
            />
          </Box>
          <Button type="submit" size="sm" variant="outline" sx={{ flexShrink: 0 }}>
            <SearchIcon />
            搜索
          </Button>
        </Box>

        <Select
          value={type}
          onValueChange={(next) => {
            setType(next as AdminResearchType);
            setPage(1);
          }}
        >
          <SelectTrigger sx={{ width: 144 }} aria-label="内容类型">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {RESEARCH_TYPE_OPTIONS.map((option) => (
              <SelectItem key={option.key} value={option.key}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Box>

      {q.isLoading && <QueueSkeleton />}
      {q.isError && <Box component="p" sx={{ fontSize: 'var(--dr-type-body)', color: 'error.main' }}>{(q.error as Error).message}</Box>}

      {q.data && q.data.items.length === 0 && (
        <EmptyState
          title="没有匹配的调研"
          description={
            appliedQuery
              ? `没有标题、正文或标签包含「${appliedQuery}」的调研。`
              : '当前筛选条件下没有调研条目。'
          }
        />
      )}

      <Box component="ul" sx={{ display: 'grid', listStyle: 'none', gap: 1.5, p: 0 }}>
        {(q.data?.items ?? []).map((item) => (
          <li key={item.id}>
            <Card sx={{ transition: 'color, background-color, border-color var(--dr-motion-fast)', transitionDuration: '200ms', '&:hover': { borderColor: 'color-mix(in srgb, var(--dr-color-primary) 40%, var(--dr-color-outline))' } }}>
              <CardContent sx={{ p: 2 }}>
                <Box component="div" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1.5 }}>
                  <Box component="div" sx={{ minWidth: 0, flex: '1 1 0%' }}>
                    <Box component="div" sx={{ mb: 1, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
                      <StatusBadge kind="method" value={item.creationMethod} />
                      <StatusBadge kind="research" value={item.status} />
                      <Box component="span" sx={{ fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
                        {item.type === 'research' ? '研究报告' : '知识卡片'}
                      </Box>
                      {item.featuredAt && (
                        <Box component="span" sx={[{ display: 'inline-flex', alignItems: 'center', gap: 0.5, borderRadius: 'var(--dr-radius-pill)', border: '1px solid var(--dr-color-outline)', px: 1, py: 0.5, fontSize: 'var(--dr-type-caption)', fontWeight: 'var(--dr-weight-medium)' }, { borderColor: 'warning.main', backgroundColor: 'var(--dr-color-warning-container)', color: 'warning.main' }]}>
                          <Box component={Star} sx={{ width: 12, height: 12 }} />
                          精华
                        </Box>
                      )}
                    </Box>

                    <Box
                      component={Link}
                      href={`/researches/${item.id}`}
                      sx={{ borderRadius: 'var(--dr-radius-xs)', fontSize: 'var(--dr-type-body)', fontWeight: 'var(--dr-weight-semibold)', lineHeight: 'var(--dr-line-height-heading)', letterSpacing: 0, '&:hover': { color: 'primary.main', textDecoration: 'underline' } }}
                    >
                      {item.title}
                    </Box>

                    <Box component="p" sx={{ mt: 0.5, display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden', fontSize: 'var(--dr-type-caption)', lineHeight: 'var(--dr-line-height-body)', color: 'text.secondary' }}>
                      {adminExcerpt(item.body, 160)}
                    </Box>

                    <Box component="p" sx={{ mt: 1, display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
                      <span>作者：{item.author.name}</span>
                      <Box component="span" sx={{ fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>
                        {new Date(item.publishedAt ?? item.createdAt).toLocaleDateString('zh-CN')}
                      </Box>
                    </Box>
                  </Box>

                  <Box component="div" sx={{ display: 'flex', flexShrink: 0, flexDirection: 'column', alignItems: 'flex-end', gap: 1 }}>
                    <Box component="div" sx={{ display: 'flex', gap: 1 }}>
                      <Button asChild size="xs" variant="outline" aria-label="查看">
                        <Link href={`/researches/${item.id}`}>
                          <Eye />
                          查看
                        </Link>
                      </Button>
                      {item.status === 'published' && (
                        <Button asChild size="xs" variant="outline" aria-label="编辑">
                          <Link href={`/researches/${item.id}/edit`}>
                            <Pencil />
                            编辑
                          </Link>
                        </Button>
                      )}
                    </Box>
                    {item.status === 'published' && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={actionMut.isPending || featureMut.isPending}
                        onClick={() =>
                          setConfirming({ id: item.id, title: item.title, action: 'archive' })
                        }
                      >
                        <Archive />
                        归档
                      </Button>
                    )}
                    {item.status === 'published' && (
                      <Button
                        type="button"
                        size="xs"
                        variant={item.featuredAt ? 'default' : 'outline'}
                        disabled={actionMut.isPending || featureMut.isPending}
                        onClick={() =>
                          featureMut.mutate({
                            id: item.id,
                            action: item.featuredAt ? 'unfeature' : 'feature',
                          })
                        }
                      >
                        <Box component={Star} sx={item.featuredAt ? { fill: 'currentColor' } : {}} />
                        {item.featuredAt ? '取消精华' : '设为精华'}
                      </Button>
                    )}
                    {item.status === 'archived' && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={actionMut.isPending}
                        onClick={() =>
                          setConfirming({ id: item.id, title: item.title, action: 'restore' })
                        }
                      >
                        <RotateCcw />
                        恢复
                      </Button>
                    )}
                  </Box>
                </Box>
              </CardContent>
            </Card>
          </li>
        ))}
      </Box>

      {(actionMut.isError || featureMut.isError) && (
        <Box component="p" sx={{ mt: 1, fontSize: 'var(--dr-type-caption)', color: 'error.main' }} role="alert">
          操作失败：{((actionMut.error ?? featureMut.error) as Error).message}
        </Box>
      )}

      <Pagination
        page={page}
        totalPages={q.data?.totalPages ?? 1}
        onPageChange={setPage}
        disabled={q.isFetching}
      />

      <AdminActionDialog
        open={!!confirming}
        onOpenChange={(nextOpen) => !nextOpen && setConfirming(null)}
        title={confirming?.action === 'archive' ? '归档这份调研？' : '恢复这份调研？'}
        description={
          confirming ? (
            <>
              {confirming.action === 'archive'
                ? '归档后仅 admin 可见，普通成员将无法访问。'
                : '恢复后重新对全部成员可见。'}
              <br />
              调研：<Box component="strong" sx={{ fontWeight: 'var(--dr-weight-medium)', color: 'text.primary' }}>{confirming.title}</Box>
            </>
          ) : undefined
        }
        fields={[]}
        confirmLabel={confirming?.action === 'archive' ? '确认归档' : '确认恢复'}
        destructive={confirming?.action === 'archive'}
        pending={actionMut.isPending}
        onSubmit={async () => {
          if (!confirming) return;
          await actionMut.mutateAsync({
            id: confirming.id,
            action: confirming.action,
          });
          setConfirming(null);
        }}
      />
    </div>
  );
}
