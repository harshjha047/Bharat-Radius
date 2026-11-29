import { createHmac } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { backoffMs, signWebhook, subscriberChanges } from './integrations.js';

const sub = {
  _id: new ObjectId('0123456789abcdef01234567'),
  status: 'active' as const,
  phone: '+919876543210',
  version: 4,
  customerNo: 'C000123',
};
const prev = { status: 'active', expired: false, phone: '+919876543210', digest: 'd1' };

describe('webhook signing', () => {
  it('signs "<t>.<body>" with HMAC-SHA256', () => {
    const sig = signWebhook('whsec_test', '{"a":1}', 1_700_000_000);
    const mac = createHmac('sha256', 'whsec_test').update('1700000000.{"a":1}').digest('hex');
    expect(sig).toBe(`t=1700000000,v1=${mac}`);
  });

  it('backs off 30 s, doubling, capped at an hour', () => {
    expect(backoffMs(1)).toBe(30_000);
    expect(backoffMs(2)).toBe(60_000);
    expect(backoffMs(5)).toBe(480_000);
    expect(backoffMs(30)).toBe(3600_000);
  });
});

describe('subscriber change events', () => {
  const types = (c: { type: string }[]) => c.map((x) => x.type);

  it('first sight is an update; unchanged is nothing', () => {
    expect(types(subscriberChanges(sub, false, 'd1', null, {}))).toEqual(['subscriber.updated']);
    expect(subscriberChanges(sub, false, 'd1', prev, {})).toEqual([]);
  });

  it('reports suspension, expiry, phone and profile changes separately', () => {
    const s = { ...sub, status: 'suspended' as const, suspendReason: 'overdue' };
    const c = subscriberChanges(s, false, 'd2', prev, { name: 'x' });
    expect(types(c)).toEqual(['subscriber.status_changed', 'subscriber.updated']);
    expect(c[0]!.data).toMatchObject({
      from: { status: 'active', expired: false },
      to: { status: 'suspended', expired: false, suspendReason: 'overdue' },
    });
    expect(types(subscriberChanges(sub, true, 'd1', prev, {}))).toEqual(['subscriber.status_changed']);
    const p = subscriberChanges({ ...sub, phone: '+919800000000' }, false, 'd3', prev, {});
    expect(types(p)).toEqual(['subscriber.phone_changed', 'subscriber.updated']);
    expect(p[0]!.data).toMatchObject({ from: '+919876543210', to: '+919800000000' });
  });

  it('deletion is one event, once', () => {
    const del = { ...sub, status: 'deleted' as const };
    expect(types(subscriberChanges(del, false, 'd9', prev, {}))).toEqual(['subscriber.deleted']);
    expect(subscriberChanges(del, false, 'd9', { ...prev, status: 'deleted' }, {})).toEqual([]);
  });

  it('keys make the same fact idempotent and different facts distinct', () => {
    const a = subscriberChanges(sub, true, 'd1', prev, {})[0]!.key;
    const b = subscriberChanges(sub, true, 'd1', prev, {})[0]!.key;
    const c = subscriberChanges({ ...sub, version: 5 }, true, 'd1', prev, {})[0]!.key;
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});
