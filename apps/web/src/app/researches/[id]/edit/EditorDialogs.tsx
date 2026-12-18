'use client';

import Box from '@mui/material/Box';
import Checkbox from '@mui/material/Checkbox';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import Typography from '@mui/material/Typography';
import { Send } from 'lucide-react';

import { AppDialog } from '@/components/material/AppDialog';
import type { ReviewPublicationGate } from '@/lib/research/review-decisions';
import type { IntentCoverage } from '@/lib/research/intent-coverage';
import { researchReviewDisclosureMessages } from '@/lib/research/review-reader';

import { Button } from './EditorPrimitives';
import type { AuditEntry, ResearchDetail } from './types';

interface EditorDialogsProps {
  existing: ResearchDetail | undefined;
  publishConfirmOpen: boolean;
  setPublishConfirmOpen: (open: boolean) => void;
  publicationGate: ReviewPublicationGate | null;
  researchCoverageLabel: string;
  requiresDisclosureAck: boolean;
  requiresIntentCoverageAck: boolean;
  intentCoverage: IntentCoverage | null;
  disclosureAcked: boolean;
  setDisclosureAcked: (acked: boolean) => void;
  disclosureAckSatisfied: boolean;
  publishPending: boolean;
  onConfirmPublish: (acknowledgeDisclosure: boolean) => Promise<void>;
  restoreConfirmAudit: AuditEntry | null;
  setRestoreConfirmAudit: (audit: AuditEntry | null) => void;
  onConfirmRestore: (audit: AuditEntry) => Promise<void>;
}

export function EditorDialogs({
  existing,
  publishConfirmOpen,
  setPublishConfirmOpen,
  publicationGate,
  researchCoverageLabel,
  requiresDisclosureAck,
  requiresIntentCoverageAck,
  intentCoverage,
  disclosureAcked,
  setDisclosureAcked,
  disclosureAckSatisfied,
  publishPending,
  onConfirmPublish,
  restoreConfirmAudit,
  setRestoreConfirmAudit,
  onConfirmRestore,
}: EditorDialogsProps) {
  return (
    <>
      <Dialog
        open={publishConfirmOpen}
        onClose={() => setPublishConfirmOpen(false)}
        fullWidth
        maxWidth="sm"
        aria-labelledby="publish-confirm-title"
      >
        <DialogTitle id="publish-confirm-title">
          <Typography variant="panelTitle" component="h2">
            确认发布调研？
          </Typography>
        </DialogTitle>
        <DialogContent>
          <DialogContentText>
            发布后团队成员可以阅读和评论。
            {publicationGate?.status === 'publish_with_disclosure'
              ? `当前版本保留 ${publicationGate.disclosedCount} 条已接受的不确定性，请确认它们已反映在风险或后续行动中。`
              : publicationGate?.status === 'clear' && researchCoverageLabel === '未评估'
                ? '关键依据已有，但资料范围没有自动评估；请确认当前资料确实足以回答原始问题。'
                : requiresDisclosureAck
                  ? '这份调研仍有未完成核验或未覆盖的内容；发布后读者会看到同样的披露。'
                  : '请确认结论、证据和风险已核对。'}
          </DialogContentText>
          {requiresDisclosureAck && (
            <Box
              sx={{
                mt: 2,
                p: 1.5,
                border: 1,
                borderColor: 'var(--dr-color-warning)',
                bgcolor: 'var(--dr-color-warning-container)',
              }}
            >
              <Typography variant="metadata" component="p" sx={{ fontWeight: 600 }}>
                发布时披露
              </Typography>
              {requiresIntentCoverageAck ? (
                <Typography variant="metadata" component="p" color="text.secondary" sx={{ mt: 0.5 }}>
                  必答问题还有 {intentCoverage?.counts.unknown ?? 0} 个未知、
                  {intentCoverage?.counts.conflict ?? 0} 个冲突、
                  {intentCoverage?.counts.partial ?? 0} 个部分覆盖；发布后读者会在「必答问题覆盖」中看到同样的状态。
                </Typography>
              ) : null}
              <Typography variant="metadata" component="p" color="text.secondary" sx={{ mt: 0.5 }}>
                {existing?.publicationDisclosureSummary
                  ? researchReviewDisclosureMessages(existing.publicationDisclosureSummary).join(' ')
                  : publicationGate
                    ? `${publicationGate.openCount} 条声明未完成核验` +
                      (publicationGate.conflictCount > 0 ? `，${publicationGate.conflictCount} 条存在来源冲突` : '') +
                      (publicationGate.coverageIncomplete ? '；本轮机器核验覆盖不完整' : '') +
                      '。'
                    : '本轮自动核验尚未完成。'}
              </Typography>
              {existing?.publicationDisclosure?.length ? (
                <Box component="ul" sx={{ mt: 1, pl: 2, maxHeight: 240, overflow: 'auto' }}>
                  {existing.publicationDisclosure.map((item) => (
                    <Typography key={`${item.claimId}:${item.claim}`} component="li" variant="metadata" sx={{ mb: 0.5 }}>
                      {item.claim} — {item.label}
                      {item.reason ? `；作者理由：${item.reason}` : ''}
                    </Typography>
                  ))}
                </Box>
              ) : null}
              <FormControlLabel
                sx={{ mt: 1, alignItems: 'flex-start' }}
                control={
                  <Checkbox checked={disclosureAcked} onChange={(event) => setDisclosureAcked(event.target.checked)} />
                }
                label={<Typography variant="metadata">我已知晓上述不确定性，并同意带披露发布。</Typography>}
              />
            </Box>
          )}
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button type="button" variant="outline" onClick={() => setPublishConfirmOpen(false)}>
            继续编辑
          </Button>
          <Button
            type="button"
            disabled={publishPending || !disclosureAckSatisfied}
            onClick={async () => {
              await onConfirmPublish(requiresDisclosureAck);
              setPublishConfirmOpen(false);
            }}
          >
            <Send />
            {publishPending ? '发布中…' : '确认发布'}
          </Button>
        </DialogActions>
      </Dialog>

      <AppDialog
        open={Boolean(restoreConfirmAudit)}
        onClose={() => setRestoreConfirmAudit(null)}
        title="确认恢复历史版本？"
        description="恢复该版本会覆盖当前未保存的修改,确认继续?"
        actions={
          <>
            <Button type="button" variant="outline" onClick={() => setRestoreConfirmAudit(null)}>
              取消
            </Button>
            <Button
              type="button"
              onClick={() => {
                const audit = restoreConfirmAudit;
                setRestoreConfirmAudit(null);
                if (audit) void onConfirmRestore(audit);
              }}
            >
              确认恢复
            </Button>
          </>
        }
      />
    </>
  );
}
