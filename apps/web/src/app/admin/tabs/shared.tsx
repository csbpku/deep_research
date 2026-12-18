'use client';

import type React from 'react';
import { Box } from '@mui/material';
import { Activity, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { Button, Skeleton } from '../AdminMaterial';

/** 队列筛选胶囊组 —— 多个 admin tab 页共用。 */
export function FilterPills<T extends string>({
  options,
  value,
  onChange,
  trailing,
}: {
  options: ReadonlyArray<{ key: T; label: string }>;
  value: T;
  onChange: (next: T) => void;
  trailing?: React.ReactNode;
}) {
  return (
    <Box component="div" sx={{ mb: 1.5, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5 }}>
      {options.map((o) => (
        <Button
          key={o.key}
          type="button"
          variant={value === o.key ? 'default' : 'outline'}
          size="xs"
          sx={{ borderRadius: 'var(--dr-radius-pill)' }}
          onClick={() => onChange(o.key)}
        >
          {o.label}
        </Button>
      ))}
      {trailing ? (
        <Box component="div" sx={{ ml: 'auto', fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>{trailing}</Box>
      ) : null}
    </Box>
  );
}

export function QueueSkeleton() {
  return (
    <Box component="div" sx={{ display: 'grid', gap: 1 }}>
      {[0, 1, 2].map((i) => (
        <Skeleton key={i} sx={{ height: 64, width: '100%' }} />
      ))}
    </Box>
  );
}

export function readingTierLabel(tier: string): string {
  return {
    collection: '核心材料',
    deep_read: '推荐精读',
    skim: '速览',
    noise: '不推荐',
    pending: '待评分',
  }[tier] ?? tier;
}

export function formatElapsed(elapsedMs: number | null): string {
  if (elapsedMs == null) return '进行中';
  if (elapsedMs < 1000) return `${elapsedMs}ms`;
  return `${(elapsedMs / 1000).toFixed(1)}s`;
}

export function formatRunTime(value: string): string {
  return new Date(value).toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function stageCount(completed: number, total: number): string {
  return total === 0 ? '—' : `${completed}/${total}`;
}

export function RadarHealthBadge({
  running,
  failed,
  partial,
  pending,
}: {
  running: number;
  failed: number;
  partial: number;
  pending: number;
}) {
  if (running > 0) {
    return (
      <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, borderRadius: 'var(--dr-radius-pill)', backgroundColor: 'var(--dr-color-primary-container)', px: 1, py: 0.5, fontSize: 'var(--dr-type-caption)', fontWeight: 'var(--dr-weight-medium)', color: 'primary.main' }}>
        <Box component={Activity} sx={{ width: 12, height: 12 }} />
        同步中
      </Box>
    );
  }
  if (failed > 0 || partial > 0) {
    return (
      <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, borderRadius: 'var(--dr-radius-pill)', backgroundColor: 'var(--dr-color-danger-container)', px: 1, py: 0.5, fontSize: 'var(--dr-type-caption)', fontWeight: 'var(--dr-weight-medium)', color: 'error.main' }}>
        <Box component={AlertTriangle} sx={{ width: 12, height: 12 }} />
        有异常
      </Box>
    );
  }
  if (pending > 0) {
    return (
      <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, borderRadius: 'var(--dr-radius-pill)', backgroundColor: 'var(--dr-color-warning-container)', px: 1, py: 0.5, fontSize: 'var(--dr-type-caption)', fontWeight: 'var(--dr-weight-medium)', color: 'warning.main' }}>
        <Box component={Activity} sx={{ width: 12, height: 12 }} />
        后处理中
      </Box>
    );
  }
  return (
    <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, borderRadius: 'var(--dr-radius-pill)', backgroundColor: 'var(--dr-color-success-container)', px: 1, py: 0.5, fontSize: 'var(--dr-type-caption)', fontWeight: 'var(--dr-weight-medium)', color: 'success.main' }}>
      <Box component={CheckCircle2} sx={{ width: 12, height: 12 }} />
      已完成
    </Box>
  );
}

export function RadarMetric({
  label,
  value,
  tone = 'default',
}: {
  label: string;
  value: React.ReactNode;
  tone?: 'default' | 'success' | 'warning' | 'danger';
}) {
  return (
    <Box component="div" sx={{ px: 2, py: 1.5 }}>
      <Box component="div" sx={{ fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>{label}</Box>
      <Box
        component="div"
        sx={[
          { mt: 0.5, fontFamily: 'monospace', fontSize: 'var(--dr-type-title-compact)', fontWeight: 'var(--dr-weight-semibold)', fontVariantNumeric: 'tabular-nums' },
          tone === 'default' && { color: 'text.primary' },
          tone === 'success' && { color: 'success.main' },
          tone === 'warning' && { color: 'warning.main' },
          tone === 'danger' && { color: 'error.main' },
        ]}
      >
        {value}
      </Box>
    </Box>
  );
}

export function PipelineMetric({
  label,
  completed,
  total,
  pending,
}: {
  label: string;
  completed: number;
  total: number;
  pending: number;
}) {
  const complete = total > 0 && pending === 0;
  return (
    <Box component="div" sx={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-start', gap: 1, py: 0.5 }}>
      <Box component="span" sx={{ color: 'text.secondary' }}>{label}</Box>
      <Box
        component="span"
        sx={[
          { fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' },
          complete && { color: 'success.main' },
          pending > 0 && { color: 'warning.main' },
        ]}
      >
        {stageCount(completed, total)}
      </Box>
    </Box>
  );
}

export function shanghaiDateValue(value: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(value);
  const part = (type: Intl.DateTimeFormatPartTypes) => (
    parts.find((item) => item.type === type)?.value ?? ''
  );
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function SyncStatusBadge({ status }: { status: string }) {
  const s = syncStatusStyle(status);
  return (
    <Box component="span" sx={[{ borderRadius: 'var(--dr-radius-pill)', px: 1, py: 0.5, fontSize: 'var(--dr-type-caption)', fontWeight: 'var(--dr-weight-medium)' }, s.sx]}>
      {s.label}
    </Box>
  );
}

/**
 * Pure helper：雷达同步状态 → 中文 label + 共享 token 配色。
 * 导出供单测使用（项目未装 @testing-library/react，只测纯函数）。
 */
export function syncStatusStyle(status: string) {
  const map = {
    running: { label: '运行中', sx: { backgroundColor: 'var(--dr-color-primary-container)', color: 'primary.main' } },
    completed: { label: '完成', sx: { backgroundColor: 'var(--dr-color-success-container)', color: 'success.main' } },
    partial: { label: '部分', sx: { backgroundColor: 'var(--dr-color-warning-container)', color: 'warning.main' } },
    failed: { label: '失败', sx: { backgroundColor: 'var(--dr-color-danger-container)', color: 'error.main' } },
  };
  return map[status as keyof typeof map] ?? { label: status, sx: { backgroundColor: 'action.hover', color: 'text.secondary' } };
}

export function adminExcerpt(body: string, max: number): string {
  const plainText = body.replace(/[#*`>\-\[\]()!_~|]/g, '').replace(/\s+/g, ' ').trim();
  if (plainText.length <= max) return plainText;
  return `${plainText.slice(0, max)}…`;
}
