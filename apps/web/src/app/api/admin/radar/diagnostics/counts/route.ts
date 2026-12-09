import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { Prisma } from '@prisma/client';
import { apiHandler } from '@/lib/api-handler';
import { requireAdmin } from '@/lib/auth/session';
import { prisma } from '@/lib/db';

export const GET = apiHandler<[NextRequest]>(async req => {
  const admin = await requireAdmin(req);
  if (admin instanceof NextResponse) return admin;
  const date = req.nextUrl.searchParams.get('date') ?? 'today';
  const selected = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const start = new Date(`${selected}T00:00:00+08:00`);
  const end = new Date(start.getTime() + 86_400_000);
  const bounds = date === 'all' ? Prisma.empty : Prisma.sql`WHERE "createdAt" >= ${start} AND "createdAt" < ${end}`;
  const [counts] = await prisma.$queryRaw<Array<Record<string, number>>>(Prisma.sql`
    WITH grouped AS (
      SELECT kind, status, "canonicalUrl", max("createdAt") AS latest
      FROM radar_sync_diagnostics ${bounds} GROUP BY kind, status, "canonicalUrl"
    ) SELECT
      count(DISTINCT "canonicalUrl") FILTER (WHERE kind='filtered' AND status='pending')::int AS "filteredPending",
      count(DISTINCT "canonicalUrl") FILTER (WHERE kind='filtered' AND status='promoted')::int AS "filteredPromoted",
      count(DISTINCT "canonicalUrl") FILTER (WHERE kind='filtered' AND status='dismissed')::int AS "filteredDismissed",
      count(DISTINCT "canonicalUrl") FILTER (WHERE kind='failed' AND status='pending' AND NOT EXISTS (
        SELECT 1 FROM summaries s WHERE s."canonicalUrl"=grouped."canonicalUrl" AND s."updatedAt">grouped.latest
      ))::int AS "failedPending",
      count(DISTINCT "canonicalUrl") FILTER (WHERE kind='failed')::int AS "failedTotal"
    FROM grouped
  `);
  return NextResponse.json(counts);
});
