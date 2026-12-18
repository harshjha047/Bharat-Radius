import { describe, expect, it } from 'vitest';
import { ObjectId, type Db } from 'mongodb';
import { MONEY_OF } from './money-cap.js';

/** A Db whose collections answer findOne with the given document (by collection name). */
const fakeDb = (docs: Record<string, Record<string, unknown> | null>) =>
  ({ collection: (name: string) => ({ findOne: async () => docs[name] ?? null }) }) as unknown as Db;

describe('money cap: the amount a call moved, from its result', () => {
  it('transfer: the recorded transfer named by the result, 0 when the service replayed it', async () => {
    const id = new ObjectId().toHexString();
    const db = fakeDb({ wallet_transfers: { amountPaise: 123_400 } });
    expect(await MONEY_OF.transfer(db, { id, replayed: false })).toBe(123_400);
    expect(await MONEY_OF.transfer(db, { id, replayed: true })).toBe(0);
    expect(await MONEY_OF.transfer(db, { amountPaise: 999 })).toBe(0); // no id: nothing to read, no guess
  });

  it('recharge, refund, cash, top-up approval: the result fields; a replayed recharge moved nothing', async () => {
    const db = fakeDb({});
    expect(await MONEY_OF.recharge(db, { amountPaise: 10_000 })).toBe(10_000);
    expect(await MONEY_OF.recharge(db, { amountPaise: 10_000, replayed: true })).toBe(0);
    expect(await MONEY_OF.refund(db, { amountPaise: 10_000 })).toBe(10_000);
    expect(await MONEY_OF.cash(db, { amountPaise: 5_000 })).toBe(5_000);
    expect(await MONEY_OF.topup_approve(db, { approvedPaise: 7_000, amountPaise: 9_000 })).toBe(7_000);
    expect(await MONEY_OF.cash(db, { amountPaise: 'lots' })).toBe(0);
  });

  it('credit note: the total of the credit note the result names', async () => {
    const db = fakeDb({ credit_notes: { totalPaise: 11_800 } });
    expect(await MONEY_OF.credit_note(db, { creditNote: { id: new ObjectId().toHexString() } })).toBe(11_800);
    expect(await MONEY_OF.credit_note(db, { creditNote: null })).toBe(0);
  });
});
