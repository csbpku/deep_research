'use client';

// 客户端 React hook：获取当前登录用户。
//
// 用途：UI 组件需要根据当前用户判断是否显示"删除"、"AI 讨论"、"Admin" 等入口。
// 数据源：`/api/auth/session`（NextAuth 标准端点）。
//
// P0 范围：仅用于 UI 显隐和"作者可删除自己"判断；权限/资源所有权校验全部由 BFF
// 二次把关，绝不能信任客户端返回的 user。

import { createContext, createElement, useContext, useEffect, useRef, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

interface ClientSessionUser {
  id: string;
  email: string;
  name: string;
  role: 'member' | 'admin';
  disabledAt: string | null;
}

interface SessionResponse {
  user: ClientSessionUser | null;
}

type CurrentUser = { id: string; name: string; role: 'member' | 'admin' } | null;
const SessionContext = createContext<{ user: CurrentUser } | undefined>(undefined);
export function ClientSessionProvider({ user, children }: { user: CurrentUser; children: ReactNode }) {
  const client = useQueryClient();
  const previousId = useRef(user?.id);
  useEffect(() => {
    if (user || previousId.current) client.setQueryData(['current-user'], user);
    previousId.current = user?.id;
  }, [client, user]); // synchronize RSC logout/role refresh
  return createElement(SessionContext.Provider, { value: { user } }, children);
}

export function useCurrentUser() {
  const initial = useContext(SessionContext);
  return useQuery<{ id: string; name: string; role: 'member' | 'admin' } | null>({
    queryKey: ['current-user'],
    initialData: initial?.user ?? undefined,
    staleTime: initial?.user ? Infinity : 30_000,
    queryFn: async () => {
      const r = await fetch('/api/auth/session', { cache: 'no-store' });
      if (!r.ok) return null;
      const data = (await r.json()) as SessionResponse | null;
      return data?.user
        ? { id: data.user.id, name: data.user.name, role: data.user.role }
        : null;
    },
  });
}