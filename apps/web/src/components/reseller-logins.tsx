'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Eye, KeyRound, LockOpen, MoreHorizontal, PlayCircle, Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { DataTable } from '@/components/ui/data-table';
import { Dialog, DialogContent, dialogActions } from '@/components/ui/dialog';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/dropdown';
import { Input, Select } from '@/components/ui/input';
import { ConfirmDialog, CopyButton, ErrorState, Field, SecretBox } from '@/components/ui/misc';
import { api, fieldErrors, unwrap } from '@/lib/api';
import { useCan, useMe } from '@/lib/auth';
import type { StaffUser } from '@/lib/queries';
import { toast } from '@/lib/toast';
import { fmtDateTime, newPassword } from '@/lib/utils';

type Pending = { kind: 'reset' | 'disable' | 'enable'; user: StaffUser } | null;

/** Sign-ins of one reseller: who can use its panel, with their current passwords (parent-set or their own). */
export function ResellerLogins({ resellerId }: { resellerId: string }) {
  const can = useCan();
  const me = useMe();
  const write = can('users.write');
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [shown, setShown] = useState<Record<string, { password: string | null; own: boolean }>>({});
  const [issued, setIssued] = useState<{ name: string; login: string; password: string } | null>(null);
  const key = ['users', { resellerId }];
  const users = useQuery({
    queryKey: key,
    queryFn: () => unwrap(api.GET('/api/v1/users', { params: { query: { resellerId, limit: 100 } } })),
  });
  const roles = useQuery({ queryKey: ['roles'], queryFn: () => unwrap(api.GET('/api/v1/roles')) });
  const roleName = useMemo(() => new Map((roles.data ?? []).map((r) => [r.id, r.name])), [roles.data]);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['users'] });
  const loginOf = (u: StaffUser) => [u.phone, u.email].filter(Boolean).join(' or ');

  const reveal = useMutation({
    mutationFn: (id: string) =>
      unwrap(api.GET('/api/v1/users/{id}/password', { params: { path: { id } } })).then((r) => ({
        id,
        ...r,
      })),
    onSuccess: (r) => setShown((s) => ({ ...s, [r.id]: { password: r.password, own: r.source === 'own' } })),
  });
  const reset = useMutation({
    mutationFn: (u: StaffUser) => {
      const password = newPassword();
      return unwrap(
        api.POST('/api/v1/users/{id}/password', { params: { path: { id: u.id } }, body: { password } }),
      ).then(() => ({ u, password }));
    },
    onSuccess: ({ u, password }) => {
      setPending(null);
      setShown((s) => ({ ...s, [u.id]: { password, own: false } }));
      setIssued({ name: u.name, login: loginOf(u), password });
      refresh();
    },
  });
  const setStatus = useMutation({
    mutationFn: ({ u, status }: { u: StaffUser; status: 'active' | 'disabled' }) =>
      unwrap(api.PATCH('/api/v1/users/{id}', { params: { path: { id: u.id } }, body: { status } })),
    onSuccess: (u) => {
      setPending(null);
      toast.success(u.status === 'active' ? 'Sign-in enabled.' : 'Sign-in disabled and signed out.');
      refresh();
    },
  });
  const unlock = useMutation({
    mutationFn: (u: StaffUser) =>
      unwrap(api.POST('/api/v1/users/{id}/unlock', { params: { path: { id: u.id } } })),
    onSuccess: () => {
      toast.success('Unlocked.');
      refresh();
    },
  });

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <CardTitle>Sign-ins</CardTitle>
        {write ? (
          <Button size="sm" onClick={() => setAdding(true)}>
            <Plus /> Add sign-in
          </Button>
        ) : null}
      </CardHeader>
      <CardContent>
        {users.isError ? (
          <ErrorState error={users.error} onRetry={() => void users.refetch()} />
        ) : (
          <DataTable
            caption="Sign-ins"
            loading={users.isLoading}
            rows={users.data?.items}
            rowKey={(u) => u.id}
            empty="No sign-ins yet. Add one so the reseller can use the panel."
            columns={[
              {
                key: 'name',
                header: 'Name',
                cell: (u) => (
                  <div>
                    <span className="font-medium">{u.name}</span>
                    <div className="text-xs text-muted-foreground">
                      {u.roleIds
                        .map((r) => roleName.get(r))
                        .filter(Boolean)
                        .join(', ')}
                    </div>
                  </div>
                ),
              },
              { key: 'login', header: 'Signs in with', cell: (u) => loginOf(u) || '—' },
              ...(write
                ? [
                    {
                      key: 'password',
                      header: 'Password',
                      cell: (u: StaffUser) =>
                        u.id in shown ? (
                          shown[u.id]!.password ? (
                            <span className="flex items-center gap-1">
                              <code className="font-mono text-sm">{shown[u.id]!.password}</code>
                              <CopyButton value={shown[u.id]!.password!} label="Copy password" />
                              {shown[u.id]!.own ? (
                                <span className="text-xs text-muted-foreground">their own</span>
                              ) : null}
                            </span>
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              Set before passwords were kept
                            </span>
                          )
                        ) : u.passwordViewable ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={reveal.isPending && reveal.variables === u.id}
                            onClick={() => reveal.mutate(u.id)}
                          >
                            <Eye /> Show
                          </Button>
                        ) : (
                          <span
                            className="text-xs text-muted-foreground"
                            title="Chosen before passwords were kept. Set a new temporary password to see it."
                          >
                            Not readable · reset to see
                          </span>
                        ),
                    },
                  ]
                : []),
              {
                key: 'status',
                header: 'Status',
                cell: (u) =>
                  u.lockedUntil ? (
                    <Badge tone="warning">locked</Badge>
                  ) : (
                    <Badge tone={u.status === 'active' ? 'success' : 'danger'}>{u.status}</Badge>
                  ),
              },
              {
                key: 'last',
                header: 'Last sign-in',
                cell: (u) => (u.lastLoginAt ? fmtDateTime(u.lastLoginAt) : 'Never'),
                hideOnMobile: true,
              },
              ...(write
                ? [
                    {
                      key: 'actions',
                      header: <span className="sr-only">Actions</span>,
                      cell: (u: StaffUser) =>
                        u.id === me.data?.user.id ? null : (
                          <Menu>
                            <MenuTrigger asChild>
                              <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${u.name}`}>
                                <MoreHorizontal />
                              </Button>
                            </MenuTrigger>
                            <MenuContent>
                              <MenuItem onSelect={() => setPending({ kind: 'reset', user: u })}>
                                <KeyRound /> New temporary password
                              </MenuItem>
                              {u.lockedUntil ? (
                                <MenuItem onSelect={() => unlock.mutate(u)}>
                                  <LockOpen /> Unlock
                                </MenuItem>
                              ) : null}
                              {u.status === 'disabled' ? (
                                <MenuItem onSelect={() => setPending({ kind: 'enable', user: u })}>
                                  <PlayCircle /> Enable
                                </MenuItem>
                              ) : (
                                <MenuItem
                                  destructive
                                  onSelect={() => setPending({ kind: 'disable', user: u })}
                                >
                                  <Ban /> Disable
                                </MenuItem>
                              )}
                            </MenuContent>
                          </Menu>
                        ),
                    },
                  ]
                : []),
            ]}
          />
        )}
      </CardContent>

      {adding ? (
        <AddSignIn
          resellerId={resellerId}
          onClose={() => setAdding(false)}
          onCreated={(u, password) => {
            setAdding(false);
            setShown((s) => ({ ...s, [u.id]: { password, own: false } }));
            setIssued({ name: u.name, login: loginOf(u), password });
            refresh();
          }}
        />
      ) : null}
      <ConfirmDialog
        open={pending?.kind === 'reset'}
        onOpenChange={(o) => !o && setPending(null)}
        title={`New temporary password for ${pending?.user.name ?? ''}?`}
        description="Their current password stops working and they are signed out everywhere."
        confirmLabel="Set new password"
        loading={reset.isPending}
        onConfirm={() => pending && reset.mutate(pending.user)}
      />
      <ConfirmDialog
        open={pending?.kind === 'disable' || pending?.kind === 'enable'}
        onOpenChange={(o) => !o && setPending(null)}
        title={`${pending?.kind === 'enable' ? 'Enable' : 'Disable'} ${pending?.user.name ?? ''}?`}
        description={
          pending?.kind === 'enable'
            ? 'They can sign in again with their password.'
            : 'They are signed out at once and cannot sign in until enabled.'
        }
        confirmLabel={pending?.kind === 'enable' ? 'Enable' : 'Disable'}
        destructive={pending?.kind === 'disable'}
        loading={setStatus.isPending}
        onConfirm={() =>
          pending &&
          setStatus.mutate({ u: pending.user, status: pending.kind === 'enable' ? 'active' : 'disabled' })
        }
      />
      <Dialog open={!!issued} onOpenChange={(o) => !o && setIssued(null)}>
        <DialogContent
          title={`Password for ${issued?.name ?? ''}`}
          description="Share it privately. It stays visible here until they change it."
        >
          {issued ? (
            <div className="space-y-3">
              <SecretBox label="Signs in with" value={issued.login} />
              <SecretBox label="Temporary password" value={issued.password} />
            </div>
          ) : null}
          <div className={dialogActions}>
            <Button onClick={() => setIssued(null)}>Done</Button>
          </div>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

function AddSignIn({
  resellerId,
  onClose,
  onCreated,
}: {
  resellerId: string;
  onClose: () => void;
  onCreated: (u: StaffUser, password: string) => void;
}) {
  const [form, setForm] = useState(() => ({
    name: '',
    phone: '',
    email: '',
    password: newPassword(),
    roleId: '',
  }));
  const roles = useQuery({ queryKey: ['roles'], queryFn: () => unwrap(api.GET('/api/v1/roles')) });
  const resellerRoles = (roles.data ?? []).filter((r) => r.scope === 'reseller');
  const roleId = form.roleId || resellerRoles[0]?.id || '';
  const create = useMutation({
    meta: { silent: true },
    mutationFn: () =>
      unwrap(
        api.POST('/api/v1/users', {
          body: {
            name: form.name.trim(),
            ...(form.phone.trim() ? { phone: form.phone.trim() } : {}),
            ...(form.email.trim() ? { email: form.email.trim() } : {}),
            password: form.password,
            roleIds: [roleId],
            resellerId,
          },
        }),
      ),
    onSuccess: (u) => onCreated(u, form.password),
  });
  const errs = create.error ? fieldErrors(create.error) : {};
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        title="Add a reseller sign-in"
        description="They sign in at the same address as staff and see only their branch."
      >
        <form
          className="space-y-4"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <Field label="Name" htmlFor="ru-name" error={errs.name}>
            <Input id="ru-name" value={form.name} onChange={set('name')} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Mobile" htmlFor="ru-phone" error={errs.phone}>
              <Input id="ru-phone" inputMode="tel" value={form.phone} onChange={set('phone')} />
            </Field>
            <Field label="Email" htmlFor="ru-email" error={errs.email}>
              <Input id="ru-email" type="email" value={form.email} onChange={set('email')} />
            </Field>
          </div>
          <Field
            label="Temporary password"
            htmlFor="ru-pw"
            error={errs.password}
            hint="Visible on this tab to this reseller's owners and every reseller above, until they change it."
          >
            <div className="flex items-center gap-2">
              <Input
                id="ru-pw"
                className="flex-1 font-mono"
                autoComplete="off"
                spellCheck={false}
                value={form.password}
                onChange={set('password')}
              />
              <CopyButton value={form.password} label="Copy password" />
              <Button
                type="button"
                variant="outline"
                onClick={() => setForm((f) => ({ ...f, password: newPassword() }))}
              >
                New
              </Button>
            </div>
          </Field>
          <Field label="Role" htmlFor="ru-role" error={errs.roleIds}>
            <Select id="ru-role" value={roleId} onChange={set('roleId')}>
              {resellerRoles.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </Select>
          </Field>
          {create.error && !Object.keys(errs).length ? (
            <p className="text-sm text-destructive" role="alert">
              {(create.error as Error).message}
            </p>
          ) : null}
          <div className={dialogActions}>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              loading={create.isPending}
              disabled={
                !form.name.trim() ||
                (!form.phone.trim() && !form.email.trim()) ||
                form.password.length < 10 ||
                !roleId
              }
            >
              Create
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
