import type { PrismaClient } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth/session';
import {
  researchListSelect,
  shapeResearchListRow,
} from '@/app/api/researches/route';
import { researchListWhere } from '@/lib/research-list-where';
import { researchListOrderBy } from '@/lib/research-list-where';
import type { ResearchView } from '@/lib/research-tabs';

export interface ResearchListInitialData {
  items: ReturnType<typeof shapeResearchListRow>[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export async function loadResearchListInitialData(
  input: {
    scope: 'published' | 'draft' | 'mine';
    type?: 'research' | 'knowledge';
    sort?: 'newest' | 'updated' | 'title';
    page?: number;
    limit?: number;
    q?: string;
    needsReview?: boolean;
    judgementDue?: boolean;
  },
  db: PrismaClient = prisma,
): Promise<ResearchListInitialData | null> {
  const user = await getCurrentUser();
  if (!user) return null;
  const page = Math.max(1, input.page ?? 1);
  const limit = Math.min(50, Math.max(1, input.limit ?? 20));
  const where = researchListWhere({
    scope: input.scope,
    userId: user.id,
    type: input.type,
    query: input.q,
    needsReview: input.needsReview,
    judgementDue: input.judgementDue,
  });
  const [rows, total] = await Promise.all([
    db.research.findMany({
      where,
      orderBy: researchListOrderBy(input.sort ?? 'newest'),
      skip: (page - 1) * limit,
      take: limit,
      select: researchListSelect,
    }),
    db.research.count({ where }),
  ]);
  return {
    items: rows.map((row) => shapeResearchListRow(row, user.id, user.role, false)),
    page,
    limit,
    total,
    totalPages: Math.ceil(total / limit),
  };
}

export function researchInitialQueryKey(
  view: ResearchView,
  type: string,
  sort: string,
  page: number,
  q: string,
  needsReview: boolean,
  judgementDue: boolean,
) {
  return ['researches', view, type, sort, page, q, needsReview, judgementDue] as const;
}
