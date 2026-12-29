'use client';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { ResellerRates } from '@/components/reseller-billing';
import { ResellerOverview } from '@/components/reseller-overview';
import { PageSkeleton } from '@/components/shell';
import { ResellerState } from '@/components/status';
import { ErrorState, PageHeader } from '@/components/ui/misc';
import { api, unwrap } from '@/lib/api';
import { useMe } from '@/lib/auth';

/** A reseller's own business page: the same overview its parents and the ISP see on its reseller page. */
export default function MyBusinessPage() {
  const router = useRouter();
  const me = useMe();
  const id = me.data?.user.type === 'reseller' ? me.data.user.resellerId : null;
  useEffect(() => {
    if (me.data && !id) router.replace('/admin');
  }, [me.data, id, router]);
  const r = useQuery({
    queryKey: ['reseller', id],
    queryFn: () => unwrap(api.GET('/api/v1/resellers/{id}', { params: { path: { id: id! } } })),
    enabled: !!id,
  });
  if (!id || r.isLoading) return <PageSkeleton />;
  if (r.isError) return <ErrorState error={r.error} onRetry={() => void r.refetch()} />;
  const d = r.data!;
  return (
    <>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {d.name} <ResellerState r={d} />
          </span>
        }
        description={`${d.code} · level ${d.level} · your account, customers, wallet, routers and activity`}
      />
      <ResellerOverview d={d}>
        <section aria-labelledby="my-prices">
          <h2 id="my-prices" className="mb-1 text-base font-bold">
            My prices
          </h2>
          <p className="mb-3 text-sm text-muted-foreground">
            You pay: what one period costs you, set by the level above. Customer price: what your own
            customers pay, before GST.
          </p>
          <ResellerRates resellerId={d.id} mine />
        </section>
      </ResellerOverview>
    </>
  );
}
