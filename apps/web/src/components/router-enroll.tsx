'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/input';
import { SecretBox } from '@/components/ui/misc';
import { Skeleton } from '@/components/ui/skeleton';
import { api, errorText, unwrap } from '@/lib/api';
import { toast } from '@/lib/toast';
import { fmtDateTime } from '@/lib/utils';

/**
 * "Auto-add routers" for one reseller: when on, any MikroTik that runs the command below is added under that
 * reseller (name and IP detected) and set up in the same step.
 */
export function RouterEnroll({ resellerId }: { resellerId: string }) {
  const qc = useQueryClient();
  const key = ['router-enroll', resellerId];
  const q = useQuery({
    queryKey: key,
    queryFn: () =>
      unwrap(api.GET('/api/v1/resellers/{id}/router-enroll', { params: { path: { id: resellerId } } })),
  });
  const set = useMutation({
    mutationFn: (body: { enabled: boolean; renew?: true }) =>
      unwrap(api.PUT('/api/v1/resellers/{id}/router-enroll', { params: { path: { id: resellerId } }, body })),
    onSuccess: (d, body) => {
      qc.setQueryData(key, d);
      toast.success(
        !body.enabled
          ? 'Auto-add turned off'
          : body.renew
            ? 'New command; the old one no longer works'
            : 'Auto-add on',
      );
    },
  });
  const d = q.data;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Auto-add routers</CardTitle>
        <CardDescription>
          Run one command on a new MikroTik and it is added here (name and IP detected) and set up, with no
          form to fill in.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {!d ? (
          q.isError ? (
            <p className="text-destructive">{errorText(q.error)}</p>
          ) : (
            <Skeleton className="h-10 w-full" />
          )
        ) : (
          <>
            <label className="flex items-center gap-2">
              <Checkbox
                checked={d.enabled}
                disabled={set.isPending}
                onChange={(e) => set.mutate({ enabled: e.target.checked })}
              />
              Detected routers are added to this reseller automatically
            </label>
            {d.enabled && d.command ? (
              <>
                <SecretBox
                  label="Paste into the router terminal (New Terminal in Winbox)"
                  value={d.command}
                />
                <p className="text-xs text-muted-foreground">
                  The router’s public IP is taken from where it connects from, so run it on the router itself.
                  Anyone with this command can add routers here: if it leaks, get a new one.
                  {d.enabledAt ? ` On since ${fmtDateTime(d.enabledAt)}.` : ''}
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={set.isPending}
                  onClick={() => set.mutate({ enabled: true, renew: true })}
                >
                  New command
                </Button>
              </>
            ) : null}
            <p className="text-xs text-muted-foreground">Routers added this way: {d.routersAdded}</p>
            {set.error ? <p className="text-destructive">{errorText(set.error)}</p> : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
