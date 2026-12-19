'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, RotateCcw, Square } from 'lucide-react';
import { useState } from 'react';
import { toast } from '@/lib/toast';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { DataTable } from '@/components/ui/data-table';
import { Input, Select } from '@/components/ui/input';
import { Field } from '@/components/ui/misc';
import { api, unwrap } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { fmtDateTime, fmtNum } from '@/lib/utils';

type State = 'pending' | 'learned';
const MODE: Record<'confirm' | 'trust_first', string> = {
  confirm: 'Confirm with the old RADIUS',
  trust_first: 'Trust the first login',
};
export const DEFAULT_DAYS = 14;
export const MAX_DAYS = 30;

/**
 * Password learning for one reseller (docs/design/password-learning.md): the window (ISP admins open, extend or end
 * it; 14 days by default, at most 30), and the pending / learned customers with when, which device and how.
 * Never shows a password.
 */
export function PasswordLearningCard({ resellerId }: { resellerId: string }) {
  const can = useCan();
  const manage = can('password_learning.manage');
  const qc = useQueryClient();
  const [state, setState] = useState<State>('pending');
  const [mode, setMode] = useState<'confirm' | 'trust_first'>('confirm');
  const [days, setDays] = useState(DEFAULT_DAYS);
  const path = { params: { path: { id: resellerId } } };
  const w = useQuery({
    queryKey: ['password-learning', resellerId],
    queryFn: () => unwrap(api.GET('/api/v1/resellers/{id}/password-learning', path)),
  });
  const list = useQuery({
    queryKey: ['password-learning', resellerId, state],
    queryFn: () =>
      unwrap(
        api.GET('/api/v1/resellers/{id}/password-learning/subscribers', {
          params: { path: { id: resellerId }, query: { state, limit: 100 } },
        }),
      ),
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['password-learning', resellerId] });
  const open = useMutation({
    mutationFn: () =>
      unwrap(api.PUT('/api/v1/resellers/{id}/password-learning', { ...path, body: { mode, days } })),
    onSuccess: () => {
      toast.success('Password learning is open.');
      refresh();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const end = useMutation({
    mutationFn: () => unwrap(api.DELETE('/api/v1/resellers/{id}/password-learning', path)),
    onSuccess: () => {
      toast.success('Password learning ended. Pending customers are now refused until a password is set.');
      refresh();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const reset = useMutation({
    mutationFn: (id: string) =>
      unwrap(api.POST('/api/v1/subscribers/{id}/password/reset-pending', { params: { path: { id } } })),
    onSuccess: () => {
      toast.success('Reset to pending: learned again at the next login.');
      refresh();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const v = w.data;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <KeyRound className="size-4" /> Password learning
          {v ? (
            v.open ? (
              <Badge tone="success">Open until {fmtDateTime(v.until)}</Badge>
            ) : (
              <Badge tone="neutral">Closed</Badge>
            )
          ) : null}
        </CardTitle>
        <CardDescription>
          Imported customers without a password get it from their first login on this reseller’s own routers
          (PAP only). After the window, pending customers are refused with “Password not set”.
          {v ? ` ${fmtNum(v.counts.pending)} pending · ${fmtNum(v.counts.learned)} learned.` : ''}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {manage ? (
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Mode" htmlFor="pl-mode">
              <Select
                id="pl-mode"
                value={mode}
                onChange={(e) => setMode(e.target.value as 'confirm' | 'trust_first')}
              >
                <option value="confirm">{MODE.confirm}</option>
                <option value="trust_first">{MODE.trust_first}</option>
              </Select>
            </Field>
            <Field label={`Days (1–${MAX_DAYS})`} htmlFor="pl-days">
              <Input
                id="pl-days"
                type="number"
                min={1}
                max={MAX_DAYS}
                value={days}
                onChange={(e) =>
                  setDays(Math.min(MAX_DAYS, Math.max(1, Number(e.target.value) || DEFAULT_DAYS)))
                }
              />
            </Field>
            <Button loading={open.isPending} onClick={() => open.mutate()}>
              {v?.open ? 'Extend' : 'Open'}
            </Button>
            {v?.open ? (
              <Button variant="destructive-outline" loading={end.isPending} onClick={() => end.mutate()}>
                <Square /> End the window now
              </Button>
            ) : null}
          </div>
        ) : null}
        <div className="flex gap-2" role="group" aria-label="Show">
          {(['pending', 'learned'] as const).map((s) => (
            <Button
              key={s}
              size="sm"
              variant={state === s ? 'default' : 'outline'}
              aria-pressed={state === s}
              onClick={() => setState(s)}
            >
              {s === 'pending' ? 'Pending' : 'Learned'}
            </Button>
          ))}
        </div>
        <DataTable
          caption={state === 'pending' ? 'Pending passwords' : 'Learned passwords'}
          loading={list.isLoading}
          rows={list.data?.items}
          rowKey={(r) => r.id}
          empty={state === 'pending' ? 'No pending passwords.' : 'Nothing learned yet.'}
          columns={[
            { key: 'u', header: 'Username', cell: (r) => r.username },
            { key: 'at', header: 'Learned at', cell: (r) => (r.learnedAt ? fmtDateTime(r.learnedAt) : '—') },
            { key: 'mac', header: 'Device (MAC)', cell: (r) => r.mac ?? '—' },
            { key: 'mode', header: 'Mode', cell: (r) => (r.mode ? MODE[r.mode] : '—') },
            ...(manage && state === 'learned' && v?.open
              ? [
                  {
                    key: 'act',
                    header: '',
                    cell: (r: { id: string }) => (
                      <Button
                        size="sm"
                        variant="outline"
                        loading={reset.isPending && reset.variables === r.id}
                        onClick={() => reset.mutate(r.id)}
                      >
                        <RotateCcw /> Reset to pending
                      </Button>
                    ),
                  },
                ]
              : []),
          ]}
        />
      </CardContent>
    </Card>
  );
}
