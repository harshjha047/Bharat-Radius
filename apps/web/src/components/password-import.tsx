'use client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { FileUp, KeyRound } from 'lucide-react';
import { useRef, useState } from 'react';
import { toast } from '@/lib/toast';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { DataTable } from '@/components/ui/data-table';
import { authFetch, toApiError, XLSX_MIME } from '@/lib/api';
import type { paths } from '@/lib/api-types';
import { fmtNum } from '@/lib/utils';

type Result =
  paths['/api/v1/subscribers/passwords/import']['post']['responses'][200]['content']['application/json'];
const MAX_BYTES = 10 * 1024 * 1024;

async function upload(file: File, dryRun: boolean): Promise<Result> {
  const res = await authFetch(
    new Request(`/api/v1/subscribers/passwords/import?dryRun=${dryRun}`, {
      method: 'POST',
      body: file,
      credentials: 'same-origin',
      headers: { 'content-type': XLSX_MIME, 'x-file-name': encodeURIComponent(file.name) },
    }),
  );
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as Result;
}

/** Bulk PPPoE password change: check the file (counts and problems only), then change them all or none. */
export function PasswordImportCard() {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const check = useMutation({ mutationFn: (f: File) => upload(f, true), onSuccess: setResult });
  const run = useMutation({
    mutationFn: (f: File) => upload(f, false),
    onSuccess: (r) => {
      setResult(r);
      if (r.status === 'done') {
        toast.success(`${fmtNum(r.counts.changed)} passwords changed.`);
        void qc.invalidateQueries({ queryKey: ['subscribers'] });
      }
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const pick = (f: File | undefined) => {
    setResult(null);
    if (!f) return setFile(null);
    if (f.size > MAX_BYTES) {
      toast.error('The file is larger than 10 MB.');
      return setFile(null);
    }
    setFile(f);
    check.mutate(f);
  };
  const ready = !!file && result?.status === 'validated' && result.counts.valid > 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Change PPPoE passwords</CardTitle>
        <CardDescription>
          An .xlsx file with two columns, username and pppoe_password, up to 5,000 rows. The file is checked
          first; one problem anywhere and nothing is changed. Passwords are never shown back.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <Button variant="outline" onClick={() => input.current?.click()} loading={check.isPending}>
          <FileUp /> {file ? 'Choose another file' : 'Choose file'}
        </Button>
        <input
          ref={input}
          type="file"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          className="sr-only"
          aria-label="Password file"
          onChange={(e) => {
            pick(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        {check.isError ? <p className="text-sm text-danger-text">{check.error.message}</p> : null}
        {result ? (
          <div className="space-y-3">
            <p className="flex flex-wrap items-center gap-2 text-sm">
              <Badge
                tone={
                  result.status === 'rejected' ? 'danger' : result.status === 'done' ? 'success' : 'primary'
                }
              >
                {result.status === 'rejected' ? 'Rejected' : result.status === 'done' ? 'Done' : 'Checked'}
              </Badge>
              {fmtNum(result.counts.read)} rows · {fmtNum(result.counts.valid)} valid
              {result.status === 'done' ? ` · ${fmtNum(result.counts.changed)} changed` : ''}
            </p>
            {result.errors.length ? (
              <DataTable
                caption="Rows with problems"
                rows={result.errors.slice(0, 100)}
                rowKey={(e) => `${e.row}-${e.column ?? ''}-${e.message}`}
                columns={[
                  { key: 'row', header: 'Row', cell: (e) => e.row },
                  { key: 'col', header: 'Column', cell: (e) => e.column ?? '—' },
                  { key: 'msg', header: 'Problem', cell: (e) => e.message },
                ]}
              />
            ) : null}
          </div>
        ) : null}
        {ready ? (
          <Button loading={run.isPending} onClick={() => file && run.mutate(file)}>
            <KeyRound /> Change {fmtNum(result.counts.valid)} passwords
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}
