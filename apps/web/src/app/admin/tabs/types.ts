export interface DashboardData {
  pendingReviews: { total: number; shares: number; commentNominations: number };
  content: { newResearchesThisWeek: number };
  jobs: { submittedLast24h: number; failedLast24h: number; failedImportJobs: number };
  cost: { monthUsdCents: number; monthUsd: string };
  // ADR 0010: 认知闭环 V2 关键产品事件计数（最近 7 天）
  cognitionLoop: {
    topicResearchStarted: number;
    researchPlanConfirmed: number;
    researchContextReused: number;
    researchDraftOpened: number;
    researchReopenedFromTopic: number;
    topicIssueViewed: number;
    topicViewedWithUnread: number;
    topicFollowed: number;
    topicUnfollowed: number;
  };
  radar: {
    lastSync: null | {
      id: string;
      source: { name: string; sourceType: string } | null;
      status: string;
      completedAt: string | null;
      createdAt: string;
      errorCode: string | null;
    };
    monitor: {
      date: string;
      visibleToday: number;
      failedUniqueItems: number;
      failureRate: {
        failed: number;
        attempted: number;
        percent: number;
        targetPercent: number;
        withinTarget: boolean;
      };
      active: boolean;
      runs: {
        total: number;
        running: number;
        completed: number;
        partial: number;
        failed: number;
        fetched: number;
        new: number;
        skipped: number;
        failedItems: number;
        skipReasons: {
          existing: number;
          ruleNoise: number;
          distilledNoise: number;
          unassessable: number;
          hardVeto: number;
          contentFetchFailed: number;
          conflict: number;
          other: number;
        };
        failures: Array<{ code: string; count: number; sources: string[] }>;
      };
      latest: {
        total: number;
        running: number;
        completed: number;
        partial: number;
        failed: number;
      };
      readingLevels: {
        collection: number;
        deep_read: number;
        skim: number;
        noise: number;
        pending: number;
      };
      pendingEnrichment: number;
      scoreDistribution: Array<{ label: string; min: number; max: number; count: number }>;
      governance: {
        noise: number;
        skipReasons: {
          ruleNoise: number;
          distilledNoise: number;
          unassessable: number;
          hardVeto: number;
          contentFetchFailed: number;
          lowQuality: number;
          pendingScore: number;
          other: number;
        };
      };
      activeSources: Array<{ name: string; sourceType: string; startedAt: string }>;
    };
  };
  generatedAt: string;
}

export interface RadarRunStatus {
  id: string;
  sourceId: string;
  sourceName: string;
  sourceType: string;
  triggeredBy: 'cron' | 'admin' | string;
  status: string;
  totalFetched: number;
  totalNew: number;
  totalSkipped: number;
  totalFailed: number;
  skippedExisting: number;
  skippedRuleNoise: number;
  skippedDistilledNoise: number;
  skippedConflict: number;
  candidateCount: number;
  scoredCount: number;
  pendingScoreCount: number;
  sourcePendingScoreCount?: number;
  fallbackCount?: number;
  costStatus?: 'reported' | 'unavailable' | 'no_recorded_usage';
  costUsd?: number;
  enrichedCount: number;
  pendingEnrichmentCount: number;
  elapsedMs: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface DisplayRadarRun extends RadarRunStatus {
  attemptCount: number;
  historicalFailureCount: number;
  recovered: boolean;
  emptyStreak: number;
}

export interface RadarDiagnosticItem {
  id: string;
  runId: string;
  kind: 'filtered' | 'failed';
  status: 'pending' | 'promoted' | 'dismissed';
  title: string;
  url: string;
  body: string | null;
  reasonCode: string;
  reasonMessage: string | null;
  errorType: string | null;
  errorDomain: string | null;
  distilledTier: string | null;
  promotedSummaryId: string | null;
  resolved: boolean;
  createdAt: string;
  source: { name: string; sourceType: string };
}

export interface RadarDiagnosticListResponse {
  items: RadarDiagnosticItem[];
  page: number;
  perPage: number;
  total: number;
  totalPages: number;
  failureRate: {
    failed: number;
    attempted: number;
    percent: number;
    targetPercent: number;
    withinTarget: boolean;
  };
}

export interface ShareItem {
  id: string;
  url: string;
  canonicalUrl: string;
  userNote: string | null;
  fetchedTitle: string | null;
  summaryText: string | null;
  fetchErrorCode: string | null;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  completedAt: string | null;
  submitter: { id: string; name: string; email: string };
  reviewer: { id: string; name: string } | null;
}

export interface ShareListResponse {
  page: number;
  perPage: number;
  total: number;
  totalPages: number;
  items: ShareItem[];
}

export interface CommentItem {
  id: string;
  body: string;
  starCount: number;
  promoteStatus: 'none' | 'nominated' | 'approved' | 'rejected';
  targetType: 'research' | 'summary';
  summary: { id: string; title: string } | null;
  research: { id: string; title: string } | null;
  createdAt: string;
  author: { id: string; name: string; email: string };
}

export interface CommentListResponse {
  page: number;
  perPage: number;
  total: number;
  totalPages: number;
  items: CommentItem[];
}

export interface AdminResearchItem {
  id: string;
  type: 'research' | 'knowledge';
  status: 'draft' | 'published' | 'archived';
  title: string;
  body: string;
  tags: string[];
  authorId: string;
  creationMethod: string;
  aiAssisted: boolean;
  publishedAt: string | null;
  featuredAt: string | null;
  createdAt: string;
  updatedAt: string;
  author: { id: string; name: string };
}

export interface AdminResearchListResponse {
  items: AdminResearchItem[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface AdminUser {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
  createdAt: string;
  disabledAt: string | null;
}

export interface UserListResponse {
  items: AdminUser[];
}
