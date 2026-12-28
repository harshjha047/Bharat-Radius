'use client';
import { ArrowUpRight } from 'lucide-react';
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { ErrorState, PageHeader } from '@/components/ui/misc';
import { Skeleton } from '@/components/ui/skeleton';
import { useCan } from '@/lib/auth';

export default function Tr069Page() {
  const can = useCan();
  const [loaded, setLoaded] = useState(false);

  if (!can('nas.read')) {
    return (
      <>
        <PageHeader title="TR-069" />
        <ErrorState error={new Error('Your role does not allow this.')} />
      </>
    );
  }
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1">
        <h1 className="text-[22px] font-extrabold tracking-[-0.03em] sm:text-[26px]">TR-069</h1>
        <Badge tone="warning">Demo data</Badge>
        <a
          href="https://tr069-api.thediv.in/"
          target="_blank"
          rel="noopener noreferrer"
          className="ml-auto inline-flex min-h-11 items-center gap-1 text-[13px] font-semibold text-body underline-offset-4 hover:underline"
        >
          Open live TR-069
          <ArrowUpRight className="size-3.5" aria-hidden />
          <span className="sr-only">(opens in a new tab)</span>
        </a>
      </div>
      {/* The shell gives this page the height of the window, so only the demo inside the frame scrolls. */}
      <div className="relative min-h-0 flex-1 overflow-hidden rounded-2xl border bg-card" aria-busy={!loaded}>
        {loaded ? null : <Skeleton className="absolute inset-0 rounded-none" />}
        {/* Never add allow-same-origin: the demo would then run as the panel, with its cookies and pages. */}
        <iframe
          title="TR-069 demo"
          loading="lazy"
          sandbox="allow-scripts"
          src="/tr069-demo/index.html"
          onLoad={() => setLoaded(true)}
          className="absolute inset-0 size-full"
        />
      </div>
    </>
  );
}
