import RadarDetailClient from './RadarDetailClient';
import { GET } from '@/app/api/radar/[id]/route';
import { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

export default async function RadarDetailServerPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string }>;
}) {
  const { id } = await params;
  const { from } = await searchParams;
  const request = new NextRequest(`http://localhost/api/radar/${id}?surface=summary`, { headers: {} });
  const response = await GET(request, { params: Promise.resolve({ id }) }).catch(() => null);
  const initialData = response?.status === 200 ? await response.json() : null;
  return <RadarDetailClient initialData={initialData} initialId={id} initialBackHref={from ? `/radar?${from}` : '/radar'} />;
}
