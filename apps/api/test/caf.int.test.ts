import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createIntegrationClient } from '../src/integrations/clients.js';
import { Client, HOST, roleId, seedTenant, seedUser, signIn, startHarness, type Harness } from './harness.js';

// The CAF is issued in the name of the customer's level 1 reseller, never the ISP's. Synthetic data only.
let h: Harness;
let dir: string;
let tenant: ObjectId;
let admin: Client;
let l2: Client;
let otherOwner: Client;
let staffKey: string;
const id = {} as Record<
  'l1' | 'l2' | 'l3' | 'other' | 'sub1' | 'sub2' | 'sub3' | 'direct' | 'direct2',
  string
>;

const REFUSAL = "Move this customer under a level 1 company first. The CAF is issued in that company's name.";
const ISP = {
  name: 'isp-short-name',
  legalName: 'Umbrella Isp Legal Pvt Ltd',
  gstin: '07ISPIS0000I1Z5',
  address: { line1: '99 Isp Tower', city: 'Isptown', state: 'Delhi', pincode: '110099' },
};
const ISP_TEXT = /isp-short-name|Umbrella|07ISPIS|Isp Tower|Isptown|110099/i;
const L1 = {
  name: 'Alpha Networks Pvt Ltd',
  gstin: '09AAAAA0000A1Z5',
  phone: '+919800000001',
  email: 'office@alpha.example.test',
  address: { line1: '12 Alpha Road', city: 'Noida', state: 'Uttar Pradesh', pincode: '201301' },
};

/* ---------- reading the PDF ---------- */

/** Page content streams, inflated. Images inflate to pixels or not at all, and hold no text operators. */
function contents(pdf: Buffer): string[] {
  const out: string[] = [];
  for (let at = 0; (at = pdf.indexOf('stream\n', at)) >= 0;) {
    const start = at + 'stream\n'.length;
    at = pdf.indexOf('endstream', start);
    try {
      out.push(inflateSync(pdf.subarray(start, at)).toString('latin1'));
    } catch {
      /* a JPEG */
    }
    at += 'endstream'.length;
  }
  return out.filter((s) => / Tf\b/.test(s));
}
function read(pdf: Buffer) {
  const raw = pdf.toString('latin1');
  const page = contents(pdf).join('\n');
  const text = [...page.matchAll(/\[([^\]]*)\] TJ/g)]
    .map((m) =>
      [...m[1]!.matchAll(/<([0-9a-f]*)>/g)].map((x) => Buffer.from(x[1]!, 'hex').toString('latin1')).join(''),
    )
    .join(' ')
    .replace(/\s+/g, ' ');
  // Each image is placed by "w 0 0 -h x y cm /I1 Do", in points from the top left.
  const images = [...page.matchAll(/([\d.]+) 0 0 -([\d.]+) ([\d.]+) ([\d.]+) cm\s+\/I\d+ Do/g)].map((m) => {
    const [w, hgt, x, bottom] = m.slice(1).map(Number) as [number, number, number, number];
    return { w, h: hgt, x, y: bottom - hgt };
  });
  // Top of the photo box: "x y 100 120 re".
  const photoTop = Number(/[\d.]+ ([\d.]+) 100 120 re/.exec(page)![1]);
  // Lines of text: "1 0 0 1 x y Tm", y from the bottom of the page.
  const lines = [...page.matchAll(/1 0 0 1 ([\d.]+) ([\d.]+) Tm/g)].map((m) => ({
    x: Number(m[1]),
    y: 841.89 - Number(m[2]),
  }));
  return { text, page, images, photoTop, lines, pages: raw.match(/\/Type \/Page\b/g)!.length, raw };
}

/* ---------- synthetic images ---------- */

const chunk = (type: string, body: Buffer) => {
  const t = Buffer.concat([Buffer.from(type), body]);
  const len = Buffer.alloc(4);
  const crc = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  crc.writeUInt32BE(crc32(t));
  return Buffer.concat([len, t, crc]);
};
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function png(w: number, hgt: number, o: { rgba?: boolean; filter?: number; idat?: Buffer } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(hgt, 4);
  ihdr[8] = 8;
  ihdr[9] = o.rgba ? 6 : 2;
  const row = Buffer.alloc(1 + w * (o.rgba ? 4 : 3), 0x80);
  row[0] = o.filter ?? 0;
  const idat = o.idat ?? deflateSync(Buffer.concat(Array<Buffer>(hgt).fill(row)));
  return Buffer.concat([PNG_HEAD, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}
/** 32 x 16, 4-bit palette with transparency: the library would draw it garbled. */
const SMALL_PALETTE = Buffer.concat([
  PNG_HEAD,
  chunk('IHDR', Buffer.from([0, 0, 0, 32, 0, 0, 0, 16, 4, 3, 0, 0, 0])),
  chunk('PLTE', Buffer.from([255, 0, 0, 0, 0, 255])),
  chunk('tRNS', Buffer.from([0])),
  chunk('IDAT', deflateSync(Buffer.alloc(16 * 17))),
  chunk('IEND', Buffer.alloc(0)),
]);
/** 32 x 16 RGB, interlaced: seven passes of [rows, pixels per row]. */
const INTERLACED = Buffer.concat([
  PNG_HEAD,
  chunk('IHDR', Buffer.from([0, 0, 0, 32, 0, 0, 0, 16, 8, 2, 0, 0, 1])),
  chunk(
    'IDAT',
    deflateSync(
      Buffer.alloc(
        [
          [2, 4],
          [2, 4],
          [2, 8],
          [4, 8],
          [4, 16],
          [8, 16],
          [8, 32],
        ].reduce((n, [rows, px]) => n + rows! * (1 + 3 * px!), 0),
      ),
    ),
  ),
  chunk('IEND', Buffer.alloc(0)),
]);
/** 60 x 20, one colour. */
const JPG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDABwTFRgVERwYFhgfHRwhKUUtKSYmKVQ8QDJFZFhpZ2JYYF9ufJ6GbnWWd19giruLlqOpsbOxa4TC' +
    '0MGszp6usar/2wBDAR0fHykkKVEtLVGqcmByqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqr/wAAR' +
    'CAAUADwDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEG' +
    'E1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWG' +
    'h4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEB' +
    'AQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYk' +
    'NOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0' +
    'tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCpRRRWx5oUUUUAFFFFABRRRQAUUUUAFFFF' +
    'ABRRRQAUUUUAf//Z',
  'base64',
);
const WEBP = Buffer.concat([Buffer.from('RIFF\x1a\0\0\0WEBPVP8L'), Buffer.alloc(18, 1)]);

/* ---------- helpers ---------- */

const bare = (s: string) => s.replace(/\s/g, '');
const customer = (username: string, resellerId?: string) => ({
  username,
  pppoePassword: `pp-${username}-9`,
  name: `Cust ${username}`,
  phone: '9876543210',
  address: { line1: '1 Main Rd', city: 'Delhi', state: 'Delhi', pincode: '110001' },
  ...(resellerId ? { resellerId } : {}),
});
const created = async (c: Client, url: string, body: object) => {
  const r = await c.req('POST', url, body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
};
const setReseller = (rid: string, body: object) =>
  h.db.collection('resellers').updateOne({ _id: new ObjectId(rid) }, body);
const cafNo = async (sub: string) =>
  (await h.db.collection('subscribers').findOne({ _id: new ObjectId(sub) }))!.kyc.cafNo as string | undefined;
const caf = async (sub: string, c = admin) => {
  const r = await c.req('GET', `/api/v1/subscribers/${sub}/caf`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(r.headers['content-type']).toBe('application/pdf');
  return read(Buffer.from(r.raw));
};
const viaApi = (sub: string, headers: Record<string, string> = {}) =>
  h.app.inject({
    method: 'GET',
    url: `/api/v1/integrations/reseller/customers/${sub}/caf`,
    headers: {
      host: HOST,
      authorization: `Bearer ${staffKey}`,
      'x-actor-id': 'agent-1',
      'x-actor-name': 'Agent',
      ...headers,
    },
  });
const setLogo = async (rid: string, body: Buffer, type: string) => {
  const r = await admin.req('PUT', `/api/v1/resellers/${rid}/branding/logo`, body, { 'content-type': type });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'isp-caf-'));
  h = await startHarness({ FILES_DIR: dir });
  tenant = await seedTenant(h.db, 'cafisp', 'new.example.test');
  await h.db.collection('tenants').updateOne({ _id: tenant }, { $set: ISP });
  admin = await signIn(
    h,
    await seedUser(h, {
      tenantId: tenant,
      email: 'admin@t.in',
      roles: [await roleId(h.db, 'ISP Admin')],
      totp: true,
    }),
  );
  const reseller = (name: string, parentId?: string) =>
    created(admin, '/api/v1/resellers', { name, ownerName: 'Owner', ...(parentId ? { parentId } : {}) });
  id.l1 = await reseller('Level One');
  id.l2 = await reseller('Middle Two', id.l1);
  id.l3 = await reseller('Lower Three', id.l2);
  id.other = await reseller('Beta Broadband LLP');
  // Details and logos of the lower levels, which must never reach the form.
  for (const r of [id.l2, id.l3]) {
    await setReseller(r, {
      $set: {
        gstin: '27LOWER0000L1Z5',
        phone: '+919811111111',
        email: 'lower@lower.example.test',
        address: { line1: 'Lower Lane', city: 'Lowertown' },
      },
    });
  }
  const owner = async (email: string, rid: string) => {
    const u = await seedUser(h, {
      tenantId: tenant,
      email,
      type: 'reseller',
      roles: [await roleId(h.db, 'Reseller Owner')],
    });
    await h.db.collection('users').updateOne({ _id: u._id }, { $set: { resellerId: new ObjectId(rid) } });
    return signIn(h, u);
  };
  l2 = await owner('l2@t.in', id.l2);
  otherOwner = await owner('other@t.in', id.other);
  id.sub1 = await created(admin, '/api/v1/subscribers', customer('caf.one', id.l1));
  id.sub2 = await created(admin, '/api/v1/subscribers', customer('caf.two', id.l2));
  id.sub3 = await created(admin, '/api/v1/subscribers', customer('caf.three', id.l3));
  id.direct = await created(admin, '/api/v1/subscribers', customer('caf.direct'));
  id.direct2 = await created(admin, '/api/v1/subscribers', customer('caf.direct2'));
  staffKey = (
    await createIntegrationClient(h.db, h.crypto, {
      tenantId: tenant,
      name: 'Staff app',
      scopes: ['staff'],
      ipAllow: [],
    })
  ).key;
});
beforeEach(async () => {
  // Branding name is what the panel shows; invoices, and so the CAF, use the reseller's name.
  await setReseller(id.l1, { $set: { ...L1, branding: { name: 'Shiny Panel Brand' } } });
});
afterAll(async () => {
  await h?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('CAF: the level 1 company', () => {
  it('customers of level 1, 2 and 3 all carry the level 1 company, not the ISP or a lower reseller', async () => {
    for (const sub of [id.sub1, id.sub2, id.sub3]) {
      const f = await caf(sub);
      expect(f.text).toContain(
        'Alpha Networks Pvt Ltd 12 Alpha Road, Noida, Uttar Pradesh, 201301 GSTIN: 09AAAAA0000A1Z5 ' +
          'Phone: +919800000001 Email: office@alpha.example.test',
      );
      expect(f.text).not.toMatch(ISP_TEXT);
      expect(f.raw).not.toMatch(ISP_TEXT);
      expect(f.text).not.toMatch(/Middle Two|Lower|27LOWER|9811111111|Shiny/);
      expect(f.pages).toBe(1);
    }
  });

  it('the rest of the form is unchanged, and a lower reseller gets the same company', async () => {
    const f = await caf(id.sub2, l2);
    expect(f.text).toContain('Alpha Networks Pvt Ltd');
    for (const s of [
      'CUSTOMER APPLICATION FORM (CAF)',
      `CAF No. ${await cafNo(id.sub2)}`,
      'Name of applicant Cust caf.two',
      '1 Main Rd, Delhi, Delhi, 110001',
      'Username caf.two',
      'I declare that the particulars given above are true',
      'Signature of applicant',
    ])
      // The justified declaration is written word by word, so spaces are not comparable.
      expect(bare(f.text)).toContain(bare(s));
  });

  it('leaves out what the level 1 company does not have, without filling it from anyone else', async () => {
    await setReseller(id.l1, { $unset: { address: '', gstin: '', phone: '', email: '', branding: '' } });
    const f = await caf(id.sub3);
    expect(f.text).toMatch(/^Alpha Networks Pvt Ltd CUSTOMER APPLICATION FORM/);
    expect(f.text).not.toMatch(/GSTIN|Phone:|Email:|Lower/);
    expect(f.text).not.toMatch(ISP_TEXT);
    expect(f.images).toEqual([]);
  });

  it('a longest-allowed company and customer still make one page', async () => {
    const words = (n: number) => 'Synthetic Fibre Networks '.repeat(30).slice(0, n - 1) + 'x';
    await setReseller(id.l1, {
      $set: {
        name: words(120),
        email: `${'e'.repeat(60)}@${'d'.repeat(60)}.${'c'.repeat(60)}.${'b'.repeat(60)}.example.test`.slice(
          -254,
        ),
        address: {
          line1: words(200),
          city: words(80),
          district: words(80),
          state: words(80),
          pincode: '201301',
        },
      },
    });
    await setLogo(id.l1, png(120, 50), 'image/png');
    const before = await h.db.collection('subscribers').findOne({ _id: new ObjectId(id.sub1) });
    await h.db.collection('subscribers').updateOne(
      { _id: new ObjectId(id.sub1) },
      {
        $set: {
          name: words(120),
          email: `${'m'.repeat(60)}@${'d'.repeat(60)}.example.test`,
          altPhone: '+919800000009',
          'kyc.aadhaarLast4': '1234',
          address: {
            line1: words(200),
            line2: words(200),
            city: words(80),
            district: words(80),
            state: words(80),
            stateCode: '07',
            pincode: '110001',
          },
        },
      },
    );
    const f = await caf(id.sub1);
    await h.db.collection('subscribers').replaceOne({ _id: before!._id }, before!);
    expect(f.pages).toBe(1);
    // Nothing cut off: the whole name, address and the last line of the form are there.
    expect(bare(f.text)).toContain(bare(words(120)));
    expect(bare(f.text)).toContain(bare(`${words(80)}, 201301`));
    expect(f.text).toContain('Upload the signed form to the customer record.');
    // ... and on the paper: text positions are scaled around y = 40, see renderCaf.
    const scale = Number(/([\d.]+) 0 0 [\d.]+ [\d.]+ [\d.]+ cm/.exec(f.page)![1]);
    expect(scale).toBeGreaterThan(0.75);
    expect(scale).toBeLessThan(1);
    expect(40 + (Math.max(...f.lines.map((l) => l.y)) - 40) * scale).toBeLessThan(841.89 - 40);
  });
});

describe('CAF: logo', () => {
  /** In the top right corner, at most 120 x 50, clear of the text on its left and of everything below. */
  const placed = (f: Awaited<ReturnType<typeof caf>>, ratio: number) => {
    expect(f.images).toHaveLength(1);
    const i = f.images[0]!;
    expect(i.w).toBeLessThanOrEqual(120.01);
    expect(i.h).toBeLessThanOrEqual(50.01);
    expect(i.w / i.h).toBeCloseTo(ratio, 1);
    expect(i.x + i.w).toBeCloseTo(555.28, 1);
    expect(i.y).toBeCloseTo(40, 1);
    expect(f.photoTop).toBeGreaterThan(i.y + i.h);
    // Company text ends at x = 370; any line that starts beside the logo starts well left of it.
    for (const l of f.lines.filter((x) => x.y < i.y + i.h)) expect(l.x).toBe(40);
    expect(f.pages).toBe(1);
  };

  it.each([
    ['PNG', png(300, 100), 'image/png', 3],
    ['tall PNG', png(50, 200), 'image/png', 0.25],
    ['transparent PNG', png(80, 40, { rgba: true }), 'image/png', 2],
    ['interlaced PNG', INTERLACED, 'image/png', 2],
    ['JPEG', JPG, 'image/jpeg', 3],
  ])('%s: drawn in proportion, top right', async (_n, file, type, ratio) => {
    await setLogo(id.l1, file, type);
    placed(await caf(id.sub3), ratio);
  });

  const good = png(80, 40, { rgba: true });
  it.each([
    ['WebP', WEBP, 'image/webp'],
    ['small-palette transparent PNG', SMALL_PALETTE, 'image/png'],
    ['PNG with only a header', Buffer.concat([PNG_HEAD, Buffer.alloc(64, 2)]), 'image/png'],
    ['PNG cut in half', good.subarray(0, good.length / 2), 'image/png'],
    // These two would stop the whole API: the library unpacks transparent PNGs outside the request.
    ['PNG with broken pixels', png(80, 40, { rgba: true, idat: Buffer.alloc(40, 7) }), 'image/png'],
    ['PNG with an unknown row filter', png(80, 40, { rgba: true, filter: 9 }), 'image/png'],
    ['PNG with missing rows', png(80, 40, { rgba: true, idat: deflateSync(Buffer.alloc(50)) }), 'image/png'],
    [
      'PNG claiming a huge size',
      png(60_000, 60_000, { rgba: true, idat: deflateSync(Buffer.alloc(9)) }),
      'image/png',
    ],
    ['JPEG with only a header', Buffer.concat([JPG.subarray(0, 4), Buffer.alloc(64, 1)]), 'image/jpeg'],
    ['JPEG cut short', JPG.subarray(0, JPG.length - 20), 'image/jpeg'],
  ])('%s: the form is printed without it', async (_n, file, type) => {
    await setLogo(id.l1, file, type);
    const f = await caf(id.sub1);
    expect(f.images).toEqual([]);
    expect(f.raw).not.toContain('/Subtype /Image');
    expect(f.text).toContain('Alpha Networks Pvt Ltd');
    expect(f.pages).toBe(1);
  });

  it('a logo missing from storage: the form is printed without it; a lower reseller’s logo is never used', async () => {
    await setLogo(id.l2, png(60, 20), 'image/png');
    await setReseller(id.l1, {
      $set: { 'branding.logo': { key: 'branding/gone', mimeType: 'image/png', sha256: '0'.repeat(64) } },
    });
    expect((await caf(id.sub2)).images).toEqual([]);
  });
});

describe('CAF: who gets one', () => {
  it('a customer directly under the ISP is refused, in the panel and the integration API, and gets no number', async () => {
    const r = await admin.req('GET', `/api/v1/subscribers/${id.direct}/caf`);
    expect(r.status).toBe(409);
    expect(r.body.error.message).toBe(REFUSAL);
    const a = await viaApi(id.direct);
    expect(a.statusCode).toBe(409);
    expect(a.json().error.message).toBe(REFUSAL);
    expect(await cafNo(id.direct)).toBeUndefined();

    const moved = await admin.req('PATCH', `/api/v1/subscribers/${id.direct}`, { resellerId: id.l2 });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect((await caf(id.direct)).text).toContain('Alpha Networks Pvt Ltd');
    expect(await cafNo(id.direct)).toMatch(/^CAF\//);
  });

  it('the integration API returns the same form', async () => {
    await setLogo(id.l1, png(300, 100), 'image/png');
    const a = await viaApi(id.sub3);
    expect(a.statusCode).toBe(200);
    const [x, y] = [read(a.rawPayload), await caf(id.sub3)];
    expect(x.text).toBe(y.text);
    expect(x.images).toEqual(y.images);
  });

  it('moved to another level 1: the new company, the same CAF number', async () => {
    await caf(id.sub1);
    const no = await cafNo(id.sub1);
    expect(no).toMatch(/^CAF\//);
    expect(
      (await admin.req('PATCH', `/api/v1/subscribers/${id.sub1}`, { resellerId: id.other })).status,
    ).toBe(200);
    const f = await caf(id.sub1);
    expect(f.text).toMatch(/^Beta Broadband LLP CUSTOMER/);
    expect(f.text).not.toContain('Alpha Networks');
    expect(f.text).toContain(`CAF No. ${no} `);
    expect(await cafNo(id.sub1)).toBe(no);
  });

  it('another branch still cannot open it, and learns nothing about a direct customer', async () => {
    for (const sub of [id.sub2, id.direct2])
      expect((await otherOwner.req('GET', `/api/v1/subscribers/${sub}/caf`)).status).toBe(404);
  });
});
