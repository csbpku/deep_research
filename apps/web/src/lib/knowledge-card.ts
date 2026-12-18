import { prisma } from '@/lib/db';

export const KNOWLEDGE_SOURCE_KINDS = ['research_chat', 'research_report'] as const;
export type KnowledgeSourceKind = (typeof KNOWLEDGE_SOURCE_KINDS)[number];

export interface KnowledgeCardSource {
  sourceRef: Record<string, unknown>;
  canonicalKey: string;
  title: string | null;
  description: string | null;
}

export interface ResolvedKnowledgeSource {
  messageId: string;
  content: string;
  topic: string;
  sources: KnowledgeCardSource[];
  topicIds?: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function addSource(
  sources: KnowledgeCardSource[],
  source: KnowledgeCardSource,
): void {
  const key = source.canonicalKey.trim();
  if (!key || sources.some((item) => item.canonicalKey === key)) return;
  sources.push({ ...source, canonicalKey: key });
}

export async function resolveKnowledgeSource(
  kind: KnowledgeSourceKind,
  messageId: string,
  userId: string,
): Promise<ResolvedKnowledgeSource | null> {
  if (kind === 'research_report') {
    const report = await prisma.research.findUnique({
      where: { id: messageId },
      select: {
        id: true,
        type: true,
        status: true,
        title: true,
        body: true,
        authorId: true,
        researchTopics: { where: { topic: { enabled: true } }, select: { topicId: true }, take: 20 },
        sourceAiJob: { select: { primaryTopicId: true } },
        researchSources: {
          orderBy: { createdAt: 'asc' },
          select: { sourceRef: true, canonicalKey: true, title: true, description: true },
        },
      },
    });
    if (!report || report.type !== 'research' || report.authorId !== userId || !report.body.trim()) return null;
    const sources: KnowledgeCardSource[] = [];
    for (const source of report.researchSources) {
      addSource(sources, {
        sourceRef: isRecord(source.sourceRef)
          ? source.sourceRef
          : { type: 'url', value: source.canonicalKey },
        canonicalKey: source.canonicalKey,
        title: source.title,
        description: source.description,
      });
    }
    return {
      messageId: report.id,
      content: report.body.slice(0, 256000),
      topic: report.title,
      sources,
      topicIds: [...new Set([
        ...(report.researchTopics?.map(row => row.topicId) ?? []),
        ...(report.sourceAiJob?.primaryTopicId ? [report.sourceAiJob.primaryTopicId] : []),
      ])],
    };
  }

  if (kind === 'research_chat') {
    const message = await prisma.aiResearchConversationMessage.findUnique({
      where: { id: messageId },
      select: {
        id: true,
        role: true,
        content: true,
        conversation: {
          select: {
            userId: true,
            title: true,
            jobId: true,
            job: {
              select: {
                topic: true,
                primaryTopicId: true,
                aiResearchSources: {
                  orderBy: { createdAt: 'asc' },
                  select: {
                    sourceRef: true,
                    canonicalKey: true,
                    title: true,
                    snippet: true,
                  },
                },
              },
            },
          },
        },
      },
    });
    if (
      !message
      || message.role !== 'assistant'
      || message.conversation.userId !== userId
      || !message.content.trim()
    ) {
      return null;
    }

    const sources: KnowledgeCardSource[] = [];
    for (const source of message.conversation.job?.aiResearchSources ?? []) {
      addSource(sources, {
        sourceRef: isRecord(source.sourceRef)
          ? source.sourceRef
          : { type: 'url', value: source.canonicalKey },
        canonicalKey: source.canonicalKey,
        title: source.title,
        description: source.snippet,
      });
    }
    return {
      messageId: message.id,
      content: message.content.slice(0, 256000),
      topic: message.conversation.job?.topic ?? message.conversation.title,
      sources,
      topicIds: message.conversation.job?.primaryTopicId ? [message.conversation.job.primaryTopicId] : [],
    };
  }

  return null;
}

export function isSelectedKnowledgeText(source: string, selection: string): boolean {
  const normalize = (value: string) => value
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)/gmu, '')
    .replace(/[`*_~]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLocaleLowerCase();
  const selected = normalize(selection);
  return selected.length >= 8 && normalize(source).includes(selected);
}
