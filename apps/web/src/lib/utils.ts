import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs));

const TZ = 'Asia/Kolkata';
const dateTime = new Intl.DateTimeFormat('en-IN', { timeZone: TZ, dateStyle: 'medium', timeStyle: 'short' });
const dateOnly = new Intl.DateTimeFormat('en-IN', { timeZone: TZ, dateStyle: 'medium' });
const shortDay = new Intl.DateTimeFormat('en-IN', { timeZone: TZ, day: 'numeric', month: 'short' });
const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const inr0 = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const num = new Intl.NumberFormat('en-IN');

export const fmtDateTime = (iso: string | null | undefined) => (iso ? dateTime.format(new Date(iso)) : '—');
export const fmtDate = (iso: string | null | undefined) => (iso ? dateOnly.format(new Date(iso)) : '—');
export const fmtDay = (iso: string) => shortDay.format(new Date(iso));
export const fmtRupees = (paise: number) => inr.format(paise / 100);
/** Whole rupees, for headline figures. */
export const fmtRupees0 = (paise: number) => inr0.format(Math.round(paise / 100));
/** Price + GST rounded to the rupee (matches the API's invoice total). */
export const grossPaise = (paise: number, gstPercent: number) => {
  const half = Math.floor((paise * gstPercent) / 200 + 0.5);
  return Math.floor((paise + 2 * half) / 100 + 0.5) * 100;
};
export const fmtNum = (n: number) => num.format(n);
/** Whole days from now until `iso` (negative once past); null when there is no date. */
export function daysUntil(iso: string | null | undefined): number | null {
  return iso ? Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000) : null;
}
export const plural = (n: number, word: string) => `${fmtNum(n)} ${word}${n === 1 ? '' : 's'}`;
/** Said before a recharge with another plan that ends the days left on the current one. */
export const newPlanToday = (unusedDays: number, plan: string | null | undefined) =>
  `The new plan starts today. ${plural(unusedDays, 'unused day')}${plan ? ` of ${plan}` : ''} will end.`;

/**
 * Time left on a validity, for lists: hours on the last day, else whole days (expiry is end of an IST day, so
 * "1 day" = ends tomorrow night); after expiry, how long ago.
 */
export function expiringIn(iso: string | null | undefined, now = Date.now()): string | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - now;
  const h = 3_600_000;
  if (ms <= 0) {
    const ago = -ms;
    return ago < 24 * h
      ? `Expired ${plural(Math.max(1, Math.floor(ago / h)), 'hour')} ago`
      : `Expired ${plural(Math.floor(ago / (24 * h)), 'day')} ago`;
  }
  return ms < 24 * h
    ? plural(Math.max(1, Math.floor(ms / h)), 'hour')
    : plural(Math.floor(ms / (24 * h)), 'day');
}

export function fmtBytes(n: number | null | undefined): string {
  if (n == null) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** 1 Mbps = 1000 kbps, as RouterOS counts. */
export function fmtKbps(kbps: number): string {
  if (kbps >= 1_000_000 && kbps % 1_000_000 === 0) return `${kbps / 1_000_000} Gbps`;
  if (kbps >= 1000) return `${+(kbps / 1000).toFixed(1)} Mbps`;
  return `${kbps} kbps`;
}

/** Bits per second → "12.3 Mbps". */
export function fmtBps(bps: number): string {
  if (bps >= 1e9) return `${(bps / 1e9).toFixed(2)} Gbps`;
  if (bps >= 1e6) return `${(bps / 1e6).toFixed(1)} Mbps`;
  if (bps >= 1e3) return `${(bps / 1e3).toFixed(0)} kbps`;
  return `${Math.round(bps)} bps`;
}

export function fmtDuration(secs: number): string {
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

export function relTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return fmtDate(iso);
}

/** Drops empty strings and undefined so optional API fields are omitted, not sent blank. */
export function compact<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v !== undefined)) as Partial<T>;
}

/** Temporary password: 12 characters from an unambiguous alphabet (no 0/O, 1/l/I), easy to read out on a call. */
export function newPassword(): string {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    const pw = Array.from(bytes, (b) => abc[b % abc.length]).join('');
    if (new Set(pw).size >= 5) return pw;
  }
}

/** Toast after adding a reseller, saying how its owner signs in. */
export function createdMessage(r: {
  name: string;
  code: string;
  owner?: { email: string | null; phone: string | null } | null;
}): string {
  const login = r.owner ? [r.owner.phone, r.owner.email].filter(Boolean).join(' or ') : '';
  return `${r.name} added as ${r.code}.${r.owner ? ` Owner signs in with ${login}; the password is on its Account tab.` : ''}`;
}
