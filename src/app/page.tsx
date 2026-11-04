import { InboxPage } from './inbox-page.tsx';

export const dynamic = 'force-dynamic';

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const values = await searchParams;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string') query.append(key, value);
    else if (value) for (const item of value) query.append(key, item);
  }
  return <InboxPage id={null} query={query.toString()} />;
}
