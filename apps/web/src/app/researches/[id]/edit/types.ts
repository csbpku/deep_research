import type { ReviewPublicationGate } from '@/lib/research/review-decisions';
import type {
  ResearchReviewReaderItem,
  ResearchReviewReaderSummary,
} from '@/lib/research/review-reader';

export type SidePanelTab = 'sources' | 'assistant' | 'versions' | 'details';

export interface ResearchDetail {
  id: string;
  type: string;
  status: string;
  title: string;
  body: string;
  background: string | null;
  conclusion: string | null;
  risks: string | null;
  tags: string[];
  authorId: string;
  creationMethod: string;
  aiAssisted: boolean;
  supersedesResearchId?: string | null;
  researchReportType?: string | null;
  publishedAt: string | null;
  createdAt: string;
  reviewStatus: string | null;
  publicationVersion: string;
  publicationHardBlocked?: boolean;
  publicationDisclosure?: ResearchReviewReaderItem[];
  publicationDisclosureSummary?: ResearchReviewReaderSummary | null;
  reviewAttempts: number;
  reviewSummary: {
    corrected_count?: number;
    unverified_count?: number;
    contradicted_count?: number;
  } | null;
  currentReview?: {
    revisionHash: string;
    status: string;
    outcome: string | null;
    isCurrentRevision: boolean;
    isLegacyFallback: boolean;
    runId: string | null;
    executionStatus: string | null;
    attempt: number;
    startedAt: string | null;
    completedAt: string | null;
    publicationGate?: ReviewPublicationGate | null;
  };
  reviewRuns?: Array<{
    id: string;
    isCurrentRevision?: boolean;
    executionStatus: string;
    outcome: string | null;
    attempt: number;
    createdAt: string;
  }>;
  reviewedAt: string | null;
  author: { id: string; name: string };
  audits?: AuditEntry[];
  commentCount?: number;
  researchSources?: ResearchSourceItem[];
  updatedAt: string;
}

export interface ResearchSourceItem {
  id: string;
  sourceRef: { type?: string; value?: string } | unknown;
  canonicalKey: string;
  title: string | null;
  description: string | null;
}

export interface CitationItem {
  id: string;
  marker: string;
  quote: string;
  startOffset: number;
  endOffset: number;
  contentHash: string;
  source: ResearchSourceItem;
}

export interface AuditEntry {
  id: string;
  action: string;
  diff: unknown;
  sourceIntent?: string | null;
  sourceQuestion?: string | null;
  reason?: string | null;
  prevSnapshot?: {
    title?: string;
    body?: string;
    background?: string | null;
    conclusion?: string | null;
    risks?: string | null;
    tags?: string[];
  } | null;
  createdAt: string;
  editor: { id: string; name: string };
}

export interface DraftFields {
  title: string;
  body: string;
  background: string;
  conclusion: string;
  risks: string;
  tagsInput: string;
}

export interface AssistantSuggestionResult {
  operation: string;
  original: string;
  suggestion: string | null;
  rationale: string;
  claims: Array<{ text: string; verdict: string; evidence?: string }>;
  warnings: string[];
}
