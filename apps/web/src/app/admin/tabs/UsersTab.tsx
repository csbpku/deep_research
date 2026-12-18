'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Box, Card, CardContent } from '@mui/material';
import { ShieldCheck, UserPlus } from 'lucide-react';
import { EmptyState } from '@/components/EmptyState';
import { Badge, Button, Input } from '../AdminMaterial';
import { QueueSkeleton } from './shared';
import type { UserListResponse } from './types';

export function UsersTab() {
  const queryClient = useQueryClient();
  const [actionError, setActionError] = useState<string | null>(null);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteNotice, setInviteNotice] = useState<string | null>(null);
  const q = useQuery<UserListResponse>({
    queryKey: ['admin-users'],
    queryFn: async () => {
      const r = await fetch('/api/admin/users', { cache: 'no-store' });
      if (!r.ok) throw new Error('加载成员失败');
      return r.json();
    },
  });

  const updateMut = useMutation({
    mutationFn: async (input: { id: string; body: { role?: 'admin' | 'member'; disabled?: boolean } }) => {
      const r = await fetch(`/api/admin/users/${input.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input.body),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        const code = (data as { code?: string }).code;
        const msg = (data as { message?: string }).message ?? '操作失败';
        throw new Error(code ? `${code}: ${msg}` : msg);
      }
      return data as { ok: boolean; action?: string; noop?: boolean };
    },
    onSuccess: (res) => {
      setActionError(null);
      if (!res.noop) {
        queryClient.invalidateQueries({ queryKey: ['admin-users'] });
        queryClient.invalidateQueries({ queryKey: ['admin-dashboard'] });
      }
    },
    onError: (err) => setActionError((err as Error).message),
  });

  const inviteMut = useMutation({
    mutationFn: async (email: string) => {
      const r = await fetch('/api/admin/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const data = await r.json().catch(() => ({})) as {
        message?: string;
        noop?: boolean;
        email?: string;
      };
      if (!r.ok) throw new Error(data.message ?? '添加团队成员失败');
      return data;
    },
    onSuccess: (data) => {
      setActionError(null);
      setInviteEmail('');
      setInviteNotice(data.noop ? `${data.email ?? '该邮箱'} 已在成员名单中` : `${data.email ?? '该邮箱'} 已加入成员名单`);
      queryClient.invalidateQueries({ queryKey: ['admin-users'] });
      queryClient.invalidateQueries({ queryKey: ['admin-dashboard'] });
    },
    onError: (err) => {
      setInviteNotice(null);
      setActionError((err as Error).message);
    },
  });

  if (q.isLoading) return <QueueSkeleton />;
  if (q.isError) return <Box component="p" sx={{ fontSize: 'var(--dr-type-body)', color: 'error.main' }}>{(q.error as Error).message}</Box>;
  const items = q.data?.items ?? [];
  return (
    <div>
      <Box
        component="form"
        sx={{ mb: 2, display: 'flex', flexDirection: 'column', gap: 1, borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'divider', pb: 2, '@media (min-width:640px)': { flexDirection: 'row', alignItems: 'flex-end' } }}
        onSubmit={(event) => {
          event.preventDefault();
          setActionError(null);
          setInviteNotice(null);
          inviteMut.mutate(inviteEmail);
        }}
      >
        <Box component="div" sx={{ minWidth: 0, flex: '1 1 0%' }}>
          <Box component="p" sx={{ fontSize: 'var(--dr-type-body)', fontWeight: 'var(--dr-weight-medium)' }}>团队成员</Box>
          <Box component="p" sx={{ mt: 0.5, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>添加后，该邮箱可通过 OAuth 首次登录；密码登录需要运维开启 AUTH_EMAIL_VERIFICATION 与 SMTP。这是团队内部部署的唯一开户入口。</Box>
          <Input
            sx={{ mt: 1, maxWidth: 448 }}
            type="email"
            value={inviteEmail}
            onChange={(event) => setInviteEmail(event.target.value)}
            placeholder="name@example.com"
            aria-label="团队成员邮箱"
            required
            disabled={inviteMut.isPending}
          />
        </Box>
        <Button type="submit" variant="outline" disabled={inviteMut.isPending || !inviteEmail.trim()}>
          <Box component={UserPlus} sx={{ width: 16, height: 16 }} aria-hidden />
          {inviteMut.isPending ? '添加中…' : '添加邮箱'}
        </Button>
      </Box>
      {actionError ? (
        <Box component="p" sx={{ mb: 1, fontSize: 'var(--dr-type-caption)', color: 'error.main' }} role="alert">操作失败：{actionError}</Box>
      ) : null}
      {inviteNotice ? <Box component="p" sx={{ mb: 1, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }} role="status">{inviteNotice}</Box> : null}
      {items.length === 0 ? (
        <EmptyState title="还没有成员" description="先添加一位团队成员的邮箱。" />
      ) : (
        <Card>
          <CardContent sx={{ p: 0 }}>
            <Box role="region" aria-label="成员列表" tabIndex={0} sx={{ overflowX: 'auto' }}>
              <Box component="table" sx={{ width: '100%', minWidth: 880, fontSize: 'var(--dr-type-body)', '& th, & td': { whiteSpace: 'nowrap' } }}>
                <Box component="thead" sx={{ backgroundColor: 'color-mix(in srgb, var(--dr-color-surface-container) 40%, var(--dr-color-surface))', textAlign: 'left', fontSize: 'var(--dr-type-caption)', textTransform: 'uppercase', letterSpacing: '0.025em', color: 'text.secondary' }}>
                  <tr>
                    <Box component="th" sx={{ px: 2, py: 1.5, fontWeight: 'var(--dr-weight-medium)' }}>姓名</Box>
                    <Box component="th" sx={{ px: 2, py: 1.5, fontWeight: 'var(--dr-weight-medium)' }}>邮箱</Box>
                    <Box component="th" sx={{ px: 2, py: 1.5, fontWeight: 'var(--dr-weight-medium)' }}>角色</Box>
                    <Box component="th" sx={{ px: 2, py: 1.5, fontWeight: 'var(--dr-weight-medium)' }}>状态</Box>
                    <Box component="th" sx={{ px: 2, py: 1.5, fontWeight: 'var(--dr-weight-medium)' }}>加入时间</Box>
                    <Box component="th" sx={{ px: 2, py: 1.5, fontWeight: 'var(--dr-weight-medium)', textAlign: 'right' }}>操作</Box>
                  </tr>
                </Box>
                <tbody>
                  {items.map((u) => {
                    const isAdmin = u.role === 'admin';
                    const isDisabled = !!u.disabledAt;
                    return (
                      <Box component="tr" key={u.id} sx={{ borderTop: '1px solid var(--dr-color-outline)', borderColor: 'divider', transition: 'color, background-color, border-color var(--dr-motion-fast)', '&:hover': { backgroundColor: 'color-mix(in srgb, var(--dr-color-surface-container) 30%, var(--dr-color-surface))' } }}>
                        <Box component="td" sx={{ px: 2, py: 1.5 }}>{u.name || '—'}</Box>
                        <Box component="td" sx={{ px: 2, py: 1.5, fontFamily: 'monospace', fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>{u.email}</Box>
                        <Box component="td" sx={{ px: 2, py: 1.5 }}><Badge variant={isAdmin ? 'destructive' : 'secondary'}>{isAdmin ? '管理员' : '成员'}</Badge></Box>
                        <Box component="td" sx={{ px: 2, py: 1.5, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>{isDisabled ? '已禁用' : '正常'}</Box>
                        <Box component="td" sx={{ px: 2, py: 1.5, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>{new Date(u.createdAt).toLocaleDateString('zh-CN')}</Box>
                        <Box component="td" sx={{ px: 2, py: 1.5 }}>
                          <Box component="div" sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1 }}>
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={updateMut.isPending || (isAdmin && !isDisabled)}
                              onClick={() => updateMut.mutate({ id: u.id, body: { role: 'admin' } })}
                            >
                              <Box component={ShieldCheck} sx={{ width: 12, height: 12 }} />
                              设为管理员
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={updateMut.isPending || (!isAdmin && !isDisabled)}
                              onClick={() => updateMut.mutate({ id: u.id, body: { role: 'member' } })}
                            >
                              降为成员
                            </Button>
                            {isDisabled ? (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={updateMut.isPending}
                                onClick={() => updateMut.mutate({ id: u.id, body: { disabled: false } })}
                              >
                                恢复
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                sx={{ color: 'error.main' }}
                                disabled={updateMut.isPending}
                                onClick={() => updateMut.mutate({ id: u.id, body: { disabled: true } })}
                              >
                                禁用
                              </Button>
                            )}
                          </Box>
                        </Box>
                      </Box>
                    );
                  })}
                </tbody>
              </Box>
            </Box>
          </CardContent>
        </Card>
      )}
      <Box component="p" sx={{ mt: 1, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
        所有变更落 admin_actions 审计日志；最后一个 active admin 不能降级或禁用。
      </Box>
    </div>
  );
}
