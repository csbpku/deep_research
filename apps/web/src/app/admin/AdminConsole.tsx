'use client';

// Admin 控制台客户端组件 —— 按 Tab 拆分至 ./tabs/。
// 由 app/admin/page.tsx（Server Component）做鉴权拦截后渲染。

import { useState } from 'react';
import { Box, Paper, Typography } from '@mui/material';
import {
  DollarSign,
  Library,
  Lightbulb,
  Link2,
  Radar as RadarIcon,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  User,
} from 'lucide-react';

import { TopicProposalsTab } from '@/components/admin/TopicProposalsTab';
import { AdminTopicActions } from '@/components/topics/AdminTopicActions';
import { Tabs, TabsContent, TabsList, TabsTrigger, adminRootSx } from './AdminMaterial';
import LlmUsageConsole from './llm-usage/LlmUsageConsole';
import ModelRoutingConsole from './models/ModelRoutingConsole';
import { CommentsTab } from './tabs/CommentsTab';
import { DashboardTab } from './tabs/DashboardTab';
import { RadarGovernanceTab } from './tabs/RadarGovernanceTab';
import { ResearchesTab } from './tabs/ResearchesTab';
import { SharesTab } from './tabs/SharesTab';
import { UsersTab } from './tabs/UsersTab';

export { shanghaiDateValue, syncStatusStyle } from './tabs/shared';

export const ADMIN_TAB_KEYS = [
  'dashboard',
  'radar',
  'researches',
  'topics',
  'shares',
  'comments',
  'models',
  'llm_usage',
  'users',
] as const;
type Tab = typeof ADMIN_TAB_KEYS[number];

const TABS: { key: Tab; label: string; icon: typeof RadarIcon }[] = [
  { key: 'dashboard', label: '仪表板', icon: ShieldCheck },
  { key: 'radar', label: '雷达治理', icon: RadarIcon },
  { key: 'researches', label: '研究库', icon: Library },
  { key: 'topics', label: '主题提议', icon: Sparkles },
  { key: 'shares', label: '用户分享', icon: Link2 },
  { key: 'comments', label: '评论提名', icon: Lightbulb },
  { key: 'models', label: '模型选择', icon: SlidersHorizontal },
  { key: 'llm_usage', label: 'LLM 用量', icon: DollarSign },
  { key: 'users', label: '成员', icon: User },
];

export default function AdminConsole() {
  const [tab, setTab] = useState<Tab>('dashboard');
  return (
    <Box sx={[adminRootSx, { mx: 'auto', width: '100%', maxWidth: 1280 }]}>
      <Box component="header" sx={{ mb: 2.5 }}>
        <Typography variant="h1" component="h1" sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <ShieldCheck size={20} aria-hidden="true" />
          Admin 控制台
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
          管理内容质量、监控平台健康度。仅 admin 角色可见。
        </Typography>
      </Box>

      <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
        <TabsList sx={{ width: '100%' }}>
          {TABS.map((t) => {
            const Icon = t.icon;
            return (
              <TabsTrigger key={t.key} value={t.key} icon={<Icon size={16} aria-hidden="true" />} sx={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
                {t.label}
              </TabsTrigger>
            );
          })}
        </TabsList>
        <TabsContent value={tab} sx={{ mt: 1.5, '& > :not(style) ~ :not(style)': { marginTop: 1.5 } }}>
          <Box sx={{ mt: 2 }}>
            {tab === 'dashboard' && <DashboardTab />}
            {tab === 'radar' && <RadarGovernanceTab />}
            {tab === 'researches' && <ResearchesTab />}
            {tab === 'topics' && (
              <Box component="div" sx={{ '& > :not(style) ~ :not(style)': { marginTop: 2 } }}>
                <Paper variant="outlined" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: 2, p: 2 }}>
                  <div>
                    <Typography variant="subtitle2">主题运营</Typography>
                    <Typography variant="caption" color="text.secondary" sx={{ mt: 0.5, display: 'block' }}>
                      主题提议在下方审核队列生成并审核；这里仅负责对已发布主题生成 AI 综述。
                    </Typography>
                  </div>
                  <AdminTopicActions />
                </Paper>
                <TopicProposalsTab />
              </Box>
            )}
            {tab === 'shares' && <SharesTab />}
            {tab === 'comments' && <CommentsTab />}
            {tab === 'models' && <ModelRoutingConsole />}
            {tab === 'llm_usage' && <LlmUsageConsole />}
            {tab === 'users' && <UsersTab />}
          </Box>
        </TabsContent>
      </Tabs>
    </Box>
  );
}
