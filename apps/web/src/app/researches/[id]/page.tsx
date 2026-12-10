import ResearchDetailClient from './ResearchDetailClient';
import { GET } from '@/app/api/researches/[id]/route';
import { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

export default async function ResearchDetailServerPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const request = new NextRequest(`http://localhost/api/researches/${id}`, { headers: {} });
  const response = await GET(request, { params: Promise.resolve({ id }) }).catch(() => null);
  const initialData = response?.status === 200 ? await response.json() : null;
  return <ResearchDetailClient initialData={initialData} initialId={id} />;
}
