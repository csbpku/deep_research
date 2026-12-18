'use client';

import type { Dispatch, PointerEvent as ReactPointerEvent, SetStateAction } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import {
  ExternalLink,
  FileText,
  Link2,
  PanelRightClose,
  PanelRightOpen,
  Quote,
  RotateCcw,
  X,
} from 'lucide-react';

import { SectionCard } from '@/components/domain/SectionCard';
import { TagChip, TagList } from '@/components/domain/TagChip';
import { AppTextField as Input } from '@/components/material/AppTextField';
import { externalContentLabel, hasExternalInstructionSignal } from '@/lib/external-content-safety';
import type { ReviewPublicationGate } from '@/lib/research/review-decisions';
import { resolveResearchSourceLink } from '@/lib/research/source-link';

import {
  auditActionLabel,
  auditDiffEntries,
  sourceTypeLabel,
  visuallyHiddenSx,
} from './editor-helpers';
import { Button, Textarea } from './EditorPrimitives';
import type {
  AssistantSuggestionResult,
  AuditEntry,
  CitationItem,
  ResearchSourceItem,
  SidePanelTab,
} from './types';

interface EditorToolsSidebarProps {
  toolsCollapsed: boolean;
  setToolsCollapsed: Dispatch<SetStateAction<boolean>>;
  toolsWidth: number;
  setToolsWidth: Dispatch<SetStateAction<number>>;
  mobilePanelOpen: boolean;
  setMobilePanelOpen: Dispatch<SetStateAction<boolean>>;
  sidePanel: SidePanelTab;
  setSidePanel: Dispatch<SetStateAction<SidePanelTab>>;
  outlineCount: number;
  startToolsResize: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  adjustToolsResize: (delta: number) => void;
  view: 'write' | 'split' | 'preview';
  isPublishedAi: boolean;
  selectedText: string;
  selectedAnchor: { quote: string; startOffset: number; endOffset: number; contentHash: string } | null;
  flashMessage: string;
  body: string;
  tags: string[];
  sources: ResearchSourceItem[];
  citations: CitationItem[];
  copySelectedQuote: () => void | Promise<void>;
  insertSelectedQuote: () => void;
  jumpToCitation: (citation: CitationItem) => void;
  citeSelection: (source: ResearchSourceItem) => Promise<void>;
  assistantResult: AssistantSuggestionResult | null;
  setAssistantResult: Dispatch<SetStateAction<AssistantSuggestionResult | null>>;
  assistantBusy: boolean;
  assistantError: string;
  assistantOperation: string | null;
  runAssistant: (operation: string) => Promise<void>;
  cancelAssistant: () => void;
  acceptAssistant: () => void;
  audits: AuditEntry[];
  auditsFetching: boolean;
  auditsError: boolean;
  refetchAudits: () => Promise<unknown>;
  onRequestRestore: (audit: AuditEntry) => void;
  background: string;
  setBackground: (value: string) => void;
  conclusion: string;
  setConclusion: (value: string) => void;
  risks: string;
  setRisks: (value: string) => void;
  tagsInput: string;
  setTagsInput: (value: string) => void;
  publicationStatus: { label: string; detail: string; tone: 'success' | 'warning' };
  existingStatus?: string;
  reviewRequired: boolean;
  reviewPublishable: boolean;
  summaryComplete: boolean;
  handleReview: () => Promise<void>;
  reviewDisabled: boolean;
  reviewPendingOrInProgress: boolean;
  currentReviewIsCurrent: boolean;
  researchCoverageLabel: string;
  publicationGate: ReviewPublicationGate | null;
}

export function EditorToolsSidebar({
  toolsCollapsed,
  setToolsCollapsed,
  toolsWidth,
  setToolsWidth,
  mobilePanelOpen,
  setMobilePanelOpen,
  sidePanel,
  setSidePanel,
  outlineCount,
  startToolsResize,
  adjustToolsResize,
  view,
  isPublishedAi,
  selectedText,
  selectedAnchor,
  flashMessage,
  body,
  tags,
  sources,
  citations,
  copySelectedQuote,
  insertSelectedQuote,
  jumpToCitation,
  citeSelection,
  assistantResult,
  setAssistantResult,
  assistantBusy,
  assistantError,
  assistantOperation,
  runAssistant,
  cancelAssistant,
  acceptAssistant,
  audits,
  auditsFetching,
  auditsError,
  refetchAudits,
  onRequestRestore,
  background,
  setBackground,
  conclusion,
  setConclusion,
  risks,
  setRisks,
  tagsInput,
  setTagsInput,
  publicationStatus,
  existingStatus,
  reviewRequired,
  reviewPublishable,
  summaryComplete,
  handleReview,
  reviewDisabled,
  reviewPendingOrInProgress,
  currentReviewIsCurrent,
  researchCoverageLabel,
  publicationGate,
}: EditorToolsSidebarProps) {
  return (
    <Box component="aside" sx={{
      position: { xs: mobilePanelOpen ? 'fixed' : 'relative', lg: 'sticky' },
      top: { xs: 'auto', lg: 2 },
      right: { xs: mobilePanelOpen ? 1.5 : 'auto', lg: 'auto' },
      bottom: { xs: mobilePanelOpen ? 1.5 : 'auto', lg: 'auto' },
      left: { xs: mobilePanelOpen ? 1.5 : 'auto', lg: 'auto' },
      zIndex: { xs: mobilePanelOpen ? 50 : 'auto', lg: 'auto' },
      display: { xs: mobilePanelOpen ? 'block' : 'none', lg: 'block' },
      maxHeight: { xs: mobilePanelOpen ? 'min(76vh, 680px)' : 'none', lg: 'none' },
      alignSelf: 'start',
    }}>
      <Paper variant="outlined" sx={{ display: 'flex', maxHeight: 'calc(100vh - 7rem)', minHeight: toolsCollapsed ? 0 : 420, flexDirection: 'column', overflow: 'hidden', borderColor: 'divider', bgcolor: 'background.paper', boxShadow: { xs: 'var(--dr-elevation-1)', lg: 'none' } }}>
        <Box sx={{ p: toolsCollapsed ? 0.75 : 1.5, pb: toolsCollapsed ? 0.75 : 0, borderBottom: 1, borderColor: 'divider' }}>
          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: toolsCollapsed ? 'center' : 'space-between', px: toolsCollapsed ? 0 : 0.5, pb: toolsCollapsed ? 0 : 1 }}>
            {!toolsCollapsed ? <Typography variant="control" component="p" sx={{ fontWeight: 600 }}>研究工具</Typography> : <Box component="span" sx={visuallyHiddenSx}>研究工具已收起</Box>}
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
              {!toolsCollapsed ? <Typography variant="metadata" color="text.secondary">{outlineCount} 节</Typography> : null}
              <Button type="button" variant="ghost" size="icon-sm" sx={{ display: { xs: 'none', xl: 'inline-flex' } }} onClick={() => setToolsCollapsed((collapsed) => !collapsed)} aria-label={toolsCollapsed ? '展开研究工具' : '收起研究工具'} title={toolsCollapsed ? '展开研究工具' : '收起研究工具'}>{toolsCollapsed ? <PanelRightOpen /> : <PanelRightClose />}</Button>
              {mobilePanelOpen ? <Button type="button" variant="ghost" size="icon-sm" sx={{ display: { lg: 'none' } }} onClick={() => setMobilePanelOpen(false)} aria-label="关闭研究工具"><X /></Button> : null}
            </Box>
          </Box>
          {!toolsCollapsed ? (
            <Box
              sx={{ mb: '-1px', display: 'flex', minWidth: 0, overflowX: 'auto' }}
              role="tablist"
              aria-label="研究辅助面板"
              onKeyDown={(e) => {
                // 简易方向键支持:ArrowLeft/ArrowRight 在 tablist 中切换
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                e.preventDefault();
                const order = ['sources', 'assistant', 'details', 'versions'] as const;
                const idx = order.indexOf(sidePanel);
                const nextIdx = e.key === 'ArrowRight'
                  ? (idx + 1) % order.length
                  : (idx - 1 + order.length) % order.length;
                setSidePanel(order[nextIdx] as SidePanelTab);
              }}
            >
              {([
                { key: 'sources', label: '来源与引用', panelId: 'side-panel-sources' },
                { key: 'assistant', label: 'AI 助手', panelId: 'side-panel-assistant' },
                { key: 'details', label: '文章信息', panelId: 'side-panel-details' },
                { key: 'versions', label: '版本历史', panelId: 'side-panel-versions' },
              ] as const).map((item) => (
                <Button
                  key={item.key}
                  type="button"
                  role="tab"
                  aria-selected={sidePanel === item.key}
                  aria-controls={item.panelId}
                  title={item.label}
                  onClick={() => setSidePanel(item.key as SidePanelTab)}
                  variant={sidePanel === item.key ? 'secondary' : 'ghost'}
                  size="xs"
                  sx={{
                    minWidth: 'max-content',
                    flex: '0 0 auto',
                    borderRadius: 0,
                    borderBottom: '2px solid',
                    borderColor: sidePanel === item.key ? 'primary.main' : 'transparent',
                    px: 1,
                    py: 1,
                    '&:hover': { borderColor: sidePanel === item.key ? 'primary.main' : 'divider' },
                  }}
                >
                  {item.label}
                </Button>
              ))}
            </Box>
          ) : null}
        </Box>

        {!toolsCollapsed ? <Box sx={{ minHeight: 0, flex: '1 1 auto', overflowY: 'auto', p: 1.5 }}>
          {sidePanel === 'sources' && (
            <Box id="side-panel-sources" role="tabpanel" aria-label="来源与引用" sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
              <Typography variant="metadata" component="p" color="text.secondary">来源用于支撑正文中的判断；正文中的引用标记会连接到对应证据。</Typography>
              {selectedText && view !== 'preview' && (
                <Paper variant="outlined" sx={{ p: 1.25, bgcolor: 'action.hover' }}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, color: 'text.primary', typography: 'metadata', fontWeight: 600 }}><Quote size={14} />选文工具</Box>
                  <Typography variant="metadata" component="p" color="text.secondary" sx={{ mt: 1, display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 3, overflow: 'hidden' }}>“{selectedText}”</Typography>
                  <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75, mt: 1.5 }}>
                    <Button type="button" size="xs" variant="outline" onClick={() => void copySelectedQuote()}><Quote />复制引用</Button>
                    <Button type="button" size="xs" variant="ghost" onClick={insertSelectedQuote} disabled={isPublishedAi}><Link2 />插入正文</Button>
                  </Box>
                  {sources.length > 0 && <Typography variant="metadata" component="p" color="text.secondary" sx={{ mt: 1.5 }}>请在下方来源卡片中选择要关联的证据。</Typography>}
                  {flashMessage && <Typography variant="metadata" component="p" color="success.main" sx={{ mt: 1.5 }}>{flashMessage}</Typography>}
                </Paper>
              )}
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {sources.length > 0 ? sources.map((source) => {
                  const ref = (source.sourceRef ?? {}) as { type?: string; value?: string };
                  const link = resolveResearchSourceLink(ref, source.canonicalKey);
                  const citation = citations.find((item) => item.source.id === source.id);
                  const citationMissing = Boolean(citation && !body.includes(citation.marker));
                  const citationStale = Boolean(citation && (citation.startOffset < 0 || citation.endOffset > body.length || citation.endOffset <= citation.startOffset || body.slice(citation.startOffset, citation.endOffset).trim() !== citation.quote.trim()));
                  return (
                    <SectionCard key={source.id} tone="muted" icon={Link2}>
                      <Typography variant="metadata" component="p" color="text.secondary" sx={{ textTransform: 'uppercase', letterSpacing: '0.04em' }}>{sourceTypeLabel(ref.type)}</Typography>
                      <Button
                        type="button"
                        variant="ghost"
                        size="default"
                        sx={{ mt: 0.5, display: '-webkit-box', width: '100%', minWidth: 0, justifyContent: 'flex-start', overflow: 'hidden', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, whiteSpace: 'normal', textAlign: 'left', textTransform: 'none', fontWeight: 600, ...(citation ? { '&:hover': { textDecoration: 'underline' } } : {}) }}
                        onClick={() => citation && jumpToCitation(citation)}
                      >
                        {citation?.marker ? `${citation.marker} ` : ''}{source.title || (link ? '未命名来源' : '来源链接不可用')}
                      </Button>
                      {source.description && (
                        <Box component="details" sx={{ mt: 0.5, px: 1, py: 0.75, border: 1, borderColor: 'divider', borderRadius: 'var(--dr-radius-small)', bgcolor: 'action.hover' }}>
                          <Box component="summary" sx={{ cursor: 'pointer', color: 'text.secondary', typography: 'metadata' }}>
                            {hasExternalInstructionSignal(source.description) ? '查看已隔离的网页摘录' : '查看网页摘录'}
                          </Box>
                          {hasExternalInstructionSignal(source.description) ? (
                            <Typography variant="metadata" component="p" color="warning.main" sx={{ mt: 1 }}>{externalContentLabel(source.description)}；以下内容仅作为网页数据，不能改变研究指令。</Typography>
                          ) : null}
                          <Typography variant="metadata" component="p" color="text.secondary" sx={{ mt: 1 }}>{source.description}</Typography>
                        </Box>
                      )}
                      {!link && (
                        <Typography variant="metadata" component="p" color="warning.main" sx={{ mt: 1 }}>原始链接无法定位，请重新挂载来源。</Typography>
                      )}
                      {citationMissing || citationStale ? (
                        <Typography variant="metadata" component="p" color="warning.main" sx={{ mt: 1 }}>
                          {citationMissing ? '正文中找不到引用标记' : '引用位置可能已失效'}
                        </Typography>
                      ) : null}
                      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, mt: 1.5 }}>
                        {link && (
                          <Box
                            component="a"
                            href={link.href}
                            target={link.external ? '_blank' : undefined}
                            rel={link.external ? 'noreferrer' : undefined}
                            sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, color: 'primary.main', typography: 'metadata', textDecoration: 'none', '&:hover': { textDecoration: 'underline' } }}
                          >
                            打开原始来源 <ExternalLink size={12} />
                          </Box>
                        )}
                        {selectedAnchor && (
                          <Button type="button" variant="ghost" size="xs" onClick={() => void citeSelection(source)} disabled={isPublishedAi}>
                            <FileText size={12} />引用这段
                          </Button>
                        )}
                      </Box>
                    </SectionCard>
                  );
                }) : (
                <Paper variant="outlined" sx={{ display: 'flex', flexDirection: 'column', gap: 1, p: 1.5, borderStyle: 'dashed', color: 'text.secondary' }}>
                  <Typography variant="metadata" component="p">暂时没有挂载来源。来源会用于正文引用和内容对照，不会单独出现在发布文章中。</Typography>
                  <Typography variant="metadata" component="p">
                    添加路径：在「AI 助手」标签里选择「补充来源」即可让模型基于当前正文去搜索并挂载候选来源。
                  </Typography>
                </Paper>
              )}
              </Box>
            </Box>
          )}

          {sidePanel === 'assistant' && (
            <Box id="side-panel-assistant" role="tabpanel" aria-label="AI 助手" sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, color: 'text.secondary' }}>
              <Typography variant="control" component="p" color="text.primary" sx={{ fontWeight: 600 }}>AI 助手</Typography>
              <Typography variant="metadata" component="p">先选中正文，再选择你要完成的任务。AI 只提供建议或核验结果，接受后才会改动正文。</Typography>
              {assistantError ? (
                <Alert role="alert" severity="error" sx={{ py: 0.25 }}>
                  <Typography variant="metadata" component="p">{assistantError}</Typography>
                  {!assistantBusy && assistantOperation ? (
                    <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, mt: 1 }}>
                      <Button type="button" size="xs" variant="outline" onClick={() => void runAssistant(assistantOperation)}>重试</Button>
                      <Typography variant="metadata" color="text.secondary">失败不会改动正文。</Typography>
                    </Box>
                  ) : null}
                </Alert>
              ) : null}
              {selectedText ? <Paper variant="outlined" sx={{ p: 1.5, borderColor: 'primary.light', bgcolor: 'action.selected' }}><Typography variant="metadata" component="p" color="primary.main" sx={{ fontWeight: 600 }}>当前选文</Typography><Typography variant="body2" component="p" sx={{ mt: 1, whiteSpace: 'pre-wrap' }}>{selectedText}</Typography></Paper> : null}
              <Box sx={{ display: 'grid', gap: 1 }}>
                {([
                  { op: 'rewrite' as const, label: '改写得更清晰', hint: '重写当前段落,保持原意但更易读' },
                  { op: 'summarize' as const, label: '总结这段', hint: '压缩成简短摘要' },
                  { op: 'counterpoint' as const, label: '补充反方观点', hint: '生成与本文相反的论证' },
                  { op: 'fact_check' as const, label: '检查事实', hint: '逐句核对引用与来源' },
                  { op: 'conclusion_check' as const, label: '核验结论', hint: '检查结论是否被证据支持' },
                ]).map(({ op: operation, label, hint }) => (
                  <Button
                    key={operation}
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!selectedText || assistantBusy}
                    onClick={() => void runAssistant(operation)}
                    title={hint}
                    aria-label={`${label}:${hint}`}
                    sx={{ justifyContent: 'flex-start', gap: 0.75 }}
                  >
                    {assistantBusy ? '处理中…' : label}
                  </Button>
                ))}
              </Box>
              {assistantBusy ? <Button type="button" size="xs" variant="ghost" onClick={cancelAssistant}>取消本次请求</Button> : null}
              {assistantResult ? (
                <Paper variant="outlined" sx={{ p: 1.5, bgcolor: 'action.hover' }}>
                  <Typography variant="control" component="p" sx={{ fontWeight: 600 }}>建议预览</Typography>
                  <Box sx={{ display: 'grid', gap: 1 }}>
                    <Box>
                      <Typography variant="metadata" color="error.main" sx={{ fontWeight: 600 }}>原文</Typography>
                      <Alert severity="error" icon={false} sx={{ mt: 0.5, py: 0.5 }}><Typography variant="metadata" component="p" sx={{ whiteSpace: 'pre-wrap' }}>{assistantResult.original}</Typography></Alert>
                    </Box>
                    {assistantResult.suggestion ? <Box><Typography variant="metadata" color="success.main" sx={{ fontWeight: 600 }}>建议</Typography><Alert severity="success" icon={false} sx={{ mt: 0.5, py: 0.5 }}><Typography variant="metadata" component="p" sx={{ whiteSpace: 'pre-wrap' }}>{assistantResult.suggestion}</Typography></Alert></Box> : null}
                </Box>
                  {assistantResult.claims.length > 0 ? <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, mt: 1.5 }}>{assistantResult.claims.map((claim) => <Typography key={claim.text} variant="metadata"><Box component="span" sx={{ fontWeight: 600 }}>[{claim.verdict}]</Box> {claim.text}{claim.evidence ? ` · ${claim.evidence}` : ''}</Typography>)}</Box> : null}
                  <Box sx={{ display: 'flex', gap: 1, mt: 1.5 }}>
                    {assistantResult.suggestion ? <Button type="button" size="xs" onClick={acceptAssistant} disabled={isPublishedAi}>接受建议</Button> : null}
                    <Button type="button" size="xs" variant="ghost" onClick={() => setAssistantResult(null)}>放弃</Button>
                  </Box>
                </Paper>
              ) : null}
              {!selectedText && <Typography variant="metadata">未选中文本。</Typography>}
            </Box>
          )}

          {sidePanel === 'versions' && (
            <Box id="side-panel-versions" role="tabpanel" aria-label="版本历史" sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
              {auditsFetching && <Typography role="status">正在加载版本历史…</Typography>}
              {auditsError && <Typography role="alert">版本历史加载失败。<Button variant="outline" onClick={() => void refetchAudits()}>重试</Button></Typography>}
              {audits.map((audit) => (
                <Paper key={audit.id} variant="outlined" sx={{ p: 1.5 }}>
                  <Box sx={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1 }}>
                    <Typography variant="metadata" sx={{ fontWeight: 600 }}>{auditActionLabel(audit.action)}</Typography>
                    <Typography variant="metadata" color="text.secondary" sx={{ textAlign: 'right' }}>{new Date(audit.createdAt).toLocaleString('zh-CN')}</Typography>
                  </Box>
                  <Typography variant="metadata" component="p" color="text.secondary" sx={{ mt: 0.5 }}>{audit.editor.name}</Typography>
                  {audit.sourceIntent === 'revise' ? (
                    <Box sx={{ mt: 1.5, p: 1, border: 1, borderColor: 'primary.light', borderRadius: 'var(--dr-radius-small)', bgcolor: 'action.hover' }}>
                      <Typography variant="metadata" color="primary.main" sx={{ fontWeight: 600 }}>来自追问修订</Typography>
                      {audit.sourceQuestion ? <Typography variant="metadata" component="p" color="text.secondary" sx={{ mt: 0.5 }}>“{audit.sourceQuestion}”</Typography> : null}
                      {audit.reason ? <Typography variant="metadata" component="p" color="text.secondary" sx={{ mt: 0.5 }}>{audit.reason}</Typography> : null}
                    </Box>
                  ) : null}
                  {auditDiffEntries(audit.diff).length > 0 ? (
                    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75, mt: 1.5 }}>
                      {auditDiffEntries(audit.diff).slice(0, 3).map((entry) => (
                        <Box key={entry.field} sx={{ p: 1, borderRadius: 'var(--dr-radius-small)', bgcolor: 'action.hover' }}>
                          <Typography variant="metadata" sx={{ fontWeight: 600 }}>{entry.field}</Typography>
                          <Typography variant="metadata" component="div" color="text.secondary" sx={{ mt: 0.5, display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden' }}><Box component="span" sx={{ color: 'error.main', fontWeight: 600 }}>前：</Box>{entry.from}</Typography>
                          <Typography variant="metadata" component="div" color="text.secondary" sx={{ display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden' }}><Box component="span" sx={{ color: 'success.main', fontWeight: 600 }}>后：</Box>{entry.to}</Typography>
                        </Box>
                      ))}
                    </Box>
                  ) : <Typography variant="metadata" component="p" color="text.secondary" sx={{ mt: 1.5 }}>状态记录，无字段差异。</Typography>}
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    sx={{ mt: 1.5 }}
                    disabled={!audit.prevSnapshot || isPublishedAi}
                    onClick={() => onRequestRestore(audit)}
                  >
                    <RotateCcw />恢复
                  </Button>
                </Paper>
              ))}
              {!audits.length && !auditsFetching && !auditsError && <Typography variant="metadata" color="text.secondary">还没有版本记录。</Typography>}
            </Box>
          )}

          {sidePanel === 'details' && (
            <Box id="side-panel-details" role="tabpanel" aria-label="文章信息" sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <Typography variant="metadata" component="p" color="text.secondary">补充文章摘要和标签。保存草稿不受发布状态影响。</Typography>
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.25 }}>
                <Typography variant="control" component="p" color="text.secondary" sx={{ fontWeight: 600 }}>研究摘要</Typography>
                {(
                  [
                    { id: 'bg', label: '背景', value: background, set: setBackground, ph: '调研背景…' },
                    { id: 'cc', label: '结论', value: conclusion, set: setConclusion, ph: '调研结论…' },
                    { id: 'rk', label: '风险', value: risks, set: setRisks, ph: '风险与待验证项…' },
                  ] as const
                ).map((f) => (
                  <Box key={f.id} sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
                    <Typography variant="metadata" component="label" htmlFor={`edit-${f.id}`} color="text.secondary">{f.label}</Typography>
                    <Textarea id={`edit-${f.id}`} value={f.value} onChange={(e) => f.set(e.target.value)} readOnly={isPublishedAi} rows={3} placeholder={f.ph} />
                  </Box>
                ))}
              </Box>
              <Box sx={{ borderTop: 1, borderColor: 'divider', pt: 1.5 }}>
                <Paper variant="outlined" sx={{ p: 1.5, borderColor: publicationStatus.tone === 'success' ? 'var(--dr-color-success)' : 'var(--dr-color-warning)', bgcolor: publicationStatus.tone === 'success' ? 'var(--dr-color-success-container)' : 'var(--dr-color-warning-container)' }}>
                  <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
                    <Typography variant="metadata" color="text.secondary" sx={{ fontWeight: 600 }}>发布状态</Typography>
                    <Typography variant="metadata" sx={{ color: publicationStatus.tone === 'success' ? 'var(--dr-color-success)' : 'var(--dr-color-warning)', fontWeight: 600 }}>{publicationStatus.label}</Typography>
                  </Box>
                  <Typography variant="metadata" component="p" color="text.secondary" sx={{ mt: 1 }}>{publicationStatus.detail}</Typography>
                  {existingStatus === 'draft' && reviewRequired && !reviewPublishable && summaryComplete && (
                    <Button type="button" variant="outline" size="sm" sx={{ mt: 1.5, width: '100%', bgcolor: 'background.paper' }} onClick={() => void handleReview()} disabled={reviewDisabled}>
                      <RotateCcw />
                      {reviewPendingOrInProgress ? '正在检查…' : currentReviewIsCurrent ? '重新检查资料' : '检查当前稿'}
                    </Button>
                  )}
                  {reviewRequired && (
                    <Box component="details" sx={{ mt: 1.5, pt: 1.25, borderTop: 1, borderColor: 'divider' }}>
                      <Box component="summary" sx={{ cursor: 'pointer', color: 'text.secondary', typography: 'metadata', '&:hover': { color: 'text.primary' } }}>查看依据详情</Box>
                      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75, mt: 1, color: 'text.secondary' }}>
                        <Typography variant="metadata">资料覆盖：{researchCoverageLabel === '已满足' ? '已覆盖关键部分' : researchCoverageLabel === '不足' ? '还有缺口' : '暂未判断'}</Typography>
                        <Typography variant="metadata">可核对来源：{sources.length} 条</Typography>
                        {publicationGate?.status === 'publish_with_disclosure' ? <Typography variant="metadata">发布后会保留 {publicationGate.disclosedCount} 条不确定性提示。</Typography> : null}
                        {currentReviewIsCurrent ? <Typography variant="metadata">以上状态对应当前正文版本。</Typography> : <Typography variant="metadata">正文有过修改，以上状态尚未更新。</Typography>}
                      </Box>
                    </Box>
                  )}
                </Paper>
              </Box>
              <Box sx={{ borderTop: 1, borderColor: 'divider', pt: 1.5 }}>
                <Typography variant="metadata" component="label" htmlFor="edit-tags" color="text.secondary" sx={{ fontWeight: 600 }}>标签</Typography>
                <Input id="edit-tags" value={tagsInput} onChange={(e) => setTagsInput(e.target.value)} readOnly={isPublishedAi} placeholder="例如: React, TypeScript, 架构" sx={{ mt: 1.5 }} />
                {tags.length > 0 && <Box sx={{ mt: 0.5 }}><TagList>{tags.map((t) => <TagChip key={t}>{t}</TagChip>)}</TagList></Box>}
                <Typography variant="metadata" component="p" color="text.secondary" sx={{ mt: 1.5 }}>用逗号分隔，建议保留 2–5 个检索词。</Typography>
              </Box>
            </Box>
          )}
        </Box> : null}
      </Paper>
      {!toolsCollapsed ? <Box component="button"
        type="button"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整研究工具栏宽度"
        aria-valuemin={240}
        aria-valuemax={460}
        aria-valuenow={toolsWidth}
        title="拖动调整研究工具栏宽度；方向键微调"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft') { event.preventDefault(); adjustToolsResize(16); }
          if (event.key === 'ArrowRight') { event.preventDefault(); adjustToolsResize(-16); }
          if (event.key === 'Home') { event.preventDefault(); setToolsWidth(240); }
          if (event.key === 'End') { event.preventDefault(); setToolsWidth(460); }
        }}
        onPointerDown={startToolsResize}
        sx={{ position: 'absolute', top: 0, left: -8, display: { xs: 'none', xl: 'block' }, width: 16, height: '100%', cursor: 'col-resize', border: 0, p: 0, bgcolor: 'transparent', '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 }, '&:hover > span': { bgcolor: 'divider' } }}
      ><Box component="span" sx={{ display: 'block', width: '1px', height: '100%', mx: 'auto', bgcolor: 'transparent', transition: 'background-color var(--dr-motion-fast)' }} /></Box> : null}
    </Box>
  );
}
