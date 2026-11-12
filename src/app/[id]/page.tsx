import { notFound } from 'next/navigation.js';
import { InboxPage } from '../inbox-page.tsx';

export const dynamic = 'force-dynamic';

export default async function ListingPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) notFound();
  const values = await searchParams;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string') query.append(key, value);
    else if (value) for (const item of value) query.append(key, item);
  }
  return <InboxPage id={Number(id)} query={query.toString()} />;
}
