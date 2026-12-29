// Browser test of the admin panel against the real API + MongoDB (CI job "node", step "Panel end-to-end").
// Needs: web on BASE (with /api proxied to the API), an ISP `e2e`, an ISP Admin and a Support user (see ci.yml).
/* global document, window -- inside page.evaluate */
import { Buffer } from 'node:buffer';
import { createHmac } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const BASE = process.env.E2E_BASE ?? 'http://localhost:3000';
const TENANT = 'e2e';
const ADMIN = { login: 'admin@e2e.test', password: process.env.E2E_PASSWORD ?? 'Monsoon-Fibre-42' };
const SUPPORT = { login: 'support@e2e.test', password: ADMIN.password };
const TECHNICIAN = { login: 'technician@e2e.test', password: ADMIN.password };
const ART = 'e2e-artifacts';
mkdirSync(ART, { recursive: true });

function totp(secret, at = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret.replace(/=+$/, '').toUpperCase())
    bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const ctr = Buffer.alloc(8);
  ctr.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const h = createHmac('sha1', key).update(ctr).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

let browser;
let page;
const errors = [];

async function signIn(p, who) {
  await p.goto(`${BASE}/login`);
  await p.getByRole('button', { name: 'Sign in to a different organisation' }).click();
  await p.fill('#tenant', TENANT);
  await p.fill('#login', who.login);
  await p.fill('#password', who.password);
  await p.getByRole('button', { name: 'Sign in' }).click();
}

before(async () => {
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  // Any script or style the CSP blocks would break the page silently; fail the run instead.
  // The TR-069 demo tries to re-read its own page; its policy blocks that on purpose and it carries on.
  page.on('console', (m) => {
    if (m.location().url.includes('/tr069-demo/')) return;
    if (m.type() === 'error' && /Content Security Policy/i.test(m.text())) errors.push(m.text());
  });
});

after(async () => {
  await browser?.close();
});

const step = (name, fn) =>
  test(name, async () => {
    try {
      await fn();
    } catch (e) {
      await page
        .screenshot({ path: `${ART}/${name.replace(/\W+/g, '-')}.png`, fullPage: true })
        .catch(() => {});
      throw e;
    }
  });

// Dashboard tiles also link to Plans/Routers, so click the sidebar entry. Sidebar sections fold: open them first.
const mainNav = () => page.getByRole('navigation', { name: 'Main' });
async function sidebarLink(name) {
  // The sidebar renders after /auth/me; wait for its first entry before opening sections.
  await mainNav().getByRole('link').first().waitFor();
  const closed = mainNav().locator('button[aria-expanded="false"]:visible');
  while (await closed.count()) await closed.first().click();
  // Entries may carry a live count after the label ("Plans 2", "Online now 112").
  const label = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`);
  return mainNav().getByRole('link', { name: label });
}
/** Sileo toasts: title and description are separate nodes; match the whole toast. */
const toastWith = (text) => page.locator('[data-sileo-toast]').filter({ hasText: text }).first();

step('pages carry a nonce CSP without inline scripts', async () => {
  const res = await page.goto(`${BASE}/login`);
  const csp = res.headers()['content-security-policy'] ?? '';
  assert.match(csp, /script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
  assert.doesNotMatch(csp.split(';').find((d) => d.includes('script-src')) ?? '', /unsafe-inline/);
  // Hydrated (scripts ran under the CSP): the form is interactive.
  await page.locator('button[type="submit"]').first().waitFor();
});

step('signed-out visit goes to sign-in', async () => {
  await page.goto(`${BASE}/admin/subscribers`);
  await page.waitForURL(/\/login\?next=%2Fadmin%2Fsubscribers/);
});

step('ISP Admin must enrol 2FA, then lands on the dashboard', async () => {
  await signIn(page, ADMIN);
  await page.waitForURL(/\/setup-2fa/);
  await page.getByText("Can't scan? Enter the key instead").click();
  const secret = (await page.locator('details code').textContent()).trim();
  await page.fill('#code', totp(secret));
  await page.getByRole('button', { name: 'Turn on' }).click();
  await page.waitForURL(/\/admin$/);
  await page.getByText(/Good (Morning|Afternoon|Evening), E2E/).waitFor();
});

step('create a plan', async () => {
  await (await sidebarLink('Plans')).click();
  await page.getByRole('button', { name: 'New plan' }).click();
  await page.fill('#p-name', 'E2E Home 50');
  await page.fill('#p-down', '50');
  await page.fill('#p-up', '20');
  await page.fill('#p-price', '499');
  await page.fill('#p-cap', '500');
  await page.fill('#p-fd', '5');
  await page.fill('#p-fu', '2');
  await page.getByRole('button', { name: 'Create plan' }).click();
  await page.getByRole('cell', { name: 'E2E Home 50', exact: true }).waitFor();
  await page.getByText('20M/50M', { exact: true }).waitFor();
});

step('add a router; the one-line setup opens with the filled-in command', async () => {
  await (await sidebarLink('Routers')).click();
  await page.getByRole('button', { name: 'Add router' }).click();
  // Add router opens the one-click form: name, IP, API user and password; the port only under More.
  await page.getByRole('heading', { name: 'Add a MikroTik router' }).waitFor();
  for (const id of ['#o-name', '#o-ip', '#o-user', '#o-pw']) await page.locator(id).waitFor();
  assert.equal(await page.locator('#o-pw').getAttribute('type'), 'password');
  assert.equal(await page.locator('#o-port').isVisible(), false);
  // The full form (other vendors, or a router set up by the one-line install) is one click away.
  await page.getByRole('button', { name: 'Other vendor, or add without connecting' }).click();
  await page.fill('#n-name', 'E2E POP-1');
  await page.fill('#n-ip', '198.51.100.7');
  await page.getByRole('button', { name: 'Add router', exact: true }).last().click();
  await page.getByRole('heading', { name: 'E2E POP-1 added. Set it up on the router' }).waitFor();
  await page.getByRole('button', { name: 'Get the install command' }).click();
  const command = page.getByRole('textbox', { name: 'Command' });
  await command.waitFor();
  assert.match(
    await command.inputValue(),
    /^\{ \/tool fetch url="http:\/\/localhost:3000\/api\/v1\/nas-setup\/[\w-]{43}"/,
  );
  await page.keyboard.press('Escape');
  await page.getByRole('cell', { name: 'E2E POP-1', exact: true }).waitFor();
});

step('create a subscriber with a generated password', async () => {
  await (await sidebarLink('Subscribers')).click();
  await page.getByRole('link', { name: 'New subscriber' }).click();
  await page.fill('#username', 'e2e.ramesh');
  await page.selectOption('#planId', { label: 'E2E Home 50' });
  await page.fill('#name', 'Ramesh E2E');
  await page.fill('#phone', '98765 43210');
  await page.fill('#line1', '12 Gandhi Nagar');
  await page.fill('#city', 'Noida');
  await page.fill('#state', 'Uttar Pradesh');
  await page.fill('#pincode', '201301');
  await page.getByRole('button', { name: 'Create subscriber' }).click();
  await page.getByRole('heading', { name: 'Subscriber created' }).waitFor();
  await page.getByRole('button', { name: 'Open subscriber' }).click();
  await page.waitForURL(/\/admin\/subscribers\/[0-9a-f]{24}$/);
  await page.getByRole('heading', { name: /Ramesh E2E/ }).waitFor();
});

step('a PIN code fills district and state, replacing what was there', async () => {
  await page.goto(`${BASE}/admin/subscribers/new`);
  await page.fill('#city', 'East Nimar');
  await page.fill('#state', 'Madhya Pradesh');
  await page.fill('#pincode', '201301');
  await page.waitForFunction(() => document.querySelector('#state')?.value === 'Uttar Pradesh');
  if (!(await page.inputValue('#district'))) throw new Error('district not filled from PIN');
  if ((await page.inputValue('#city')) === 'East Nimar') throw new Error('city not replaced from PIN');
});

step('server validation shows on the field', async () => {
  await page.goto(`${BASE}/admin/subscribers/new`);
  await page.fill('#username', 'e2e.ramesh');
  await page.fill('#name', 'Duplicate');
  await page.fill('#phone', '9876543211');
  await page.fill('#line1', 'x');
  await page.fill('#city', 'Noida');
  await page.fill('#state', 'UP');
  await page.fill('#pincode', '201301');
  await page.getByRole('button', { name: 'Create subscriber' }).click();
  await page.getByRole('alert').filter({ hasText: 'This username is already used' }).waitFor();
});

step('edit sends only the change and shows in history', async () => {
  await page.goto(`${BASE}/admin/subscribers?q=ramesh`);
  await page.getByRole('link', { name: 'Ramesh E2E' }).click();
  await page.getByRole('link', { name: 'Edit' }).click();
  await page.fill('#name', 'Ramesh Kumar E2E');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByRole('heading', { name: /Ramesh Kumar E2E/ }).waitFor();
  await page.getByRole('tab', { name: 'History' }).click();
  await page.getByText('Ramesh Kumar E2E').last().waitFor();
  await page.locator('.line-through', { hasText: 'Ramesh E2E' }).first().waitFor();
});

step('audit log lists the changes and sign-in', async () => {
  await (await sidebarLink('Audit log')).click();
  await page
    .getByRole('cell', { name: /subscriber\s*Create/ })
    .first()
    .waitFor();
  await page.selectOption('#a-area', { label: 'Sign-ins and security' });
  await page.getByText('2FA enable').first().waitFor();
});

step('resellers: tree, drill-down and a customer added from a reseller', async () => {
  await (await sidebarLink('Resellers')).click();
  await page.getByRole('button', { name: 'New reseller' }).click();
  await page.fill('#r-name', 'E2E Noida Net');
  await page.fill('#r-owner', 'Amit');
  await page.getByLabel("Create the owner's login now").uncheck();
  await page.getByRole('button', { name: 'Add reseller' }).click();
  await page.getByRole('link', { name: 'E2E Noida Net' }).click();
  await page.waitForURL(/\/admin\/resellers\/[0-9a-f]{24}$/);
  await page.getByRole('button', { name: 'Sub-reseller' }).click();
  await page.fill('#r-name', 'E2E Sector 62');
  await page.fill('#r-owner', 'Bina');
  await page.fill('#r-email', 'bina@e2e.test');
  const tempPw = await page.inputValue('#r-login-pw');
  await page.getByRole('button', { name: 'Add reseller' }).click();
  await page.getByText(/Owner signs in with bina@e2e\.test/).waitFor();
  await page.getByRole('heading', { name: /E2E Sector 62/ }).waitFor();
  await page.waitForURL(/\?tab=account$/);
  await page.getByRole('button', { name: 'Show' }).click();
  await page.getByText(tempPw, { exact: true }).waitFor();
  await page
    .getByRole('navigation', { name: 'Reseller path' })
    .getByRole('link', { name: 'E2E Noida Net' })
    .waitFor();
  await page.getByRole('link', { name: 'Customer', exact: true }).click();
  await page.waitForURL(/\/admin\/subscribers\/new\?reseller=/);
  await page.getByText(/E2E Sector 62 · R-\d{4}/).waitFor();
  await page.goto(`${BASE}/admin/resellers`);
  await page.getByRole('link', { name: '1 sub-reseller of E2E Noida Net' }).click();
  await page.waitForURL(/parent=/);
  await page.getByRole('link', { name: 'E2E Sector 62' }).waitFor();
  await page
    .getByRole('row', { name: /E2E Sector 62/ })
    .getByRole('cell')
    .nth(1)
    .click();
  await page.waitForURL(/\/admin\/resellers\/[0-9a-f]{24}$/);
  await page.getByRole('heading', { name: /E2E Sector 62/ }).waitFor();
});

step('ISP switches bulk import on and off for a top-level reseller', async () => {
  await page.goto(`${BASE}/admin/resellers`);
  await page.getByRole('link', { name: 'E2E Noida Net', exact: true }).click();
  await page.waitForURL(/\/admin\/resellers\/[0-9a-f]{24}$/);
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Allow bulk import' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Allow bulk import' }).click();
  // The warning lives behind the header's bell now, with its own switch-off button.
  const bell = page.getByRole('button', { name: /^Notifications:/ });
  await bell.click();
  const alerts = page.getByRole('dialog', { name: 'Things to sort out' });
  await alerts.getByText('Bulk import is on').waitFor();
  await alerts.getByRole('button', { name: 'Stop bulk import' }).click();
  await toastWith(/Bulk import is off/).waitFor();
  await bell.click();
  await alerts.waitFor();
  assert.equal(await alerts.getByText('Bulk import is on').count(), 0);
  await page.keyboard.press('Escape');
  // The More actions menu still offers to switch it back on.
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Allow bulk import' }).waitFor();
  await page.keyboard.press('Escape');
});

step('billing: top up a reseller, cash recharge, GST invoice', async () => {
  await (await sidebarLink('Wallets')).click();
  await page
    .getByRole('row', { name: /E2E Noida Net/ })
    .getByRole('button', { name: 'Top up' })
    .click();
  await page.fill('#t-amount', '1000');
  await page.getByRole('button', { name: /^Send/ }).click();
  await toastWith(/E2E Noida Net now has/).waitFor();
  await page
    .getByRole('row', { name: /E2E Noida Net/ })
    .getByText('₹1,000.00')
    .first()
    .waitFor();

  await page.goto(`${BASE}/admin/subscribers?q=ramesh`);
  await page.getByRole('link', { name: 'Ramesh Kumar E2E' }).click();
  await page.getByRole('button', { name: 'Recharge' }).click();
  const dialog = page.getByRole('dialog');
  // ISP Admin holds recharges.override: price and valid-until are editable, pre-filled with the plan's.
  await dialog.getByLabel('Customer pays (₹, incl. GST)').waitFor();
  assert.equal(await dialog.locator('#rc-price').inputValue(), '589');
  assert.match(await dialog.locator('#rc-until').inputValue(), /^\d{4}-\d{2}-\d{2}$/);
  await dialog.getByRole('button', { name: 'Recharge' }).click();
  await toastWith(/Valid until/).waitFor();
  await page.getByRole('tab', { name: 'Billing' }).click();
  await page.getByRole('tab', { name: 'Invoices' }).click();
  await page.getByText(/^INV\/\d{4}\/\d{5}$/).waitFor();
  await page.getByRole('tab', { name: 'Payments' }).click();
  await page.getByText('Cash').first().waitFor();
});

step('TR-069 opens the demo inside the panel, cut off from the panel', async () => {
  const link = await sidebarLink('TR-069');
  assert.equal(await link.getAttribute('target'), null);
  const [demo] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/tr069-demo/index.html')),
    link.click(),
  ]);
  await page.waitForURL(/\/admin\/tr069$/);
  assert.match(demo.headers()['content-security-policy'], /^default-src 'none';.*; sandbox allow-scripts$/);
  assert.equal(demo.headers()['x-robots-tag'], 'noindex');
  await page.getByRole('heading', { name: 'TR-069' }).waitFor();
  await page.getByText('Demo data').waitFor();
  // Its scripts ran: the prototype drew its own tabs and they switch.
  const inside = page.frameLocator('iframe[title="TR-069 demo"]');
  await inside.getByRole('button', { name: 'Readiness', exact: true }).click();
  await inside.getByText('17 of 22 checks pass').waitFor();
  // The panel has a cookie and a page; the frame gets neither.
  assert.match(await page.evaluate(() => document.cookie), /isp_csrf=/);
  const frame = page.frames().find((f) => f.url().includes('/tr069-demo/'));
  const reach = await frame.evaluate(() => {
    const tryTo = (fn) => {
      try {
        return `read: ${fn()}`;
      } catch (e) {
        return e.name;
      }
    };
    return {
      origin: window.origin,
      cookie: tryTo(() => document.cookie),
      storage: tryTo(() => window.localStorage.length),
      parent: tryTo(() => window.parent.document.title),
    };
  });
  assert.deepEqual(reach, {
    origin: 'null',
    cookie: 'SecurityError',
    storage: 'SecurityError',
    parent: 'SecurityError',
  });
  // Opened on its own (no frame), the policy alone still cuts it off.
  const tab = await page.context().newPage();
  await tab.goto(`${BASE}/tr069-demo/index.html`);
  assert.equal(await tab.evaluate(() => window.origin), 'null');
  await tab.close();
  // One scrollbar: the panel page itself has nothing to scroll.
  for (const size of [
    { width: 390, height: 844 },
    { width: 1280, height: 860 },
  ]) {
    await page.setViewportSize(size);
    const over = await page.evaluate(() => {
      const d = document.documentElement;
      return [d.scrollHeight - d.clientHeight, d.scrollWidth - d.clientWidth];
    });
    assert.deepEqual(over, [0, 0], `panel page scrolls at ${size.width}px`);
  }
});

step('phone layout: cards, no sideways scrolling, menu works', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/admin/subscribers`);
  await page.getByRole('link', { name: 'Ramesh Kumar E2E' }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0);
  await page.getByRole('button', { name: 'Open menu' }).click();
  await (await sidebarLink('Online now')).click();
  await page.waitForURL(/\/admin\/sessions/);
  await page.setViewportSize({ width: 1280, height: 860 });
});

step('sign out', async () => {
  await page.getByRole('button', { name: /^Account: / }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await page.waitForURL(/\/login/);
  await page.goto(`${BASE}/admin`);
  await page.waitForURL(/\/login/);
});

step('Support sees only what the role allows', async () => {
  await signIn(page, SUPPORT);
  await page.waitForURL(/\/admin$/);
  const nav = mainNav();
  await (await sidebarLink('Subscribers')).waitFor();
  for (const hidden of ['Staff & roles', 'Audit log', 'ISP settings', 'Import & export']) {
    assert.equal(await nav.getByRole('link', { name: hidden }).count(), 0, `${hidden} should be hidden`);
  }
  await page.goto(`${BASE}/admin/users`);
  await page.getByText('Your role does not allow this.').first().waitFor();
  await page.goto(`${BASE}/admin/routers`);
  await page.getByRole('cell', { name: 'E2E POP-1', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Add router' }).count(), 0);
  await page.goto(`${BASE}/admin/subscribers?q=ramesh`);
  await page.getByRole('link', { name: 'Ramesh Kumar E2E' }).click();
  await page.getByRole('tab', { name: 'Billing' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Recharge' }).count(), 0, 'Support must not recharge');
  // Suspend / Activate sit in the header as buttons; the rest live under "More actions".
  await page
    .getByRole('button', { name: /^(Suspend|Activate)$/ })
    .first()
    .waitFor();
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Reset portal password' }).waitFor();
  assert.equal(
    await page.getByRole('menuitem', { name: 'Delete subscriber' }).count(),
    0,
    'Support must not delete',
  );
  // MAC address management: separate Add, Reset and Delete actions, none of them deletes the account.
  await page.getByRole('menuitem', { name: /^(Add|Edit) MAC ID$/ }).waitFor();
  await page.getByRole('menuitem', { name: 'Reset MAC ID', exact: true }).waitFor();
  await page.keyboard.press('Escape');
});

step('a role without nas.read cannot open TR-069', async () => {
  await page.context().clearCookies();
  await signIn(page, TECHNICIAN);
  await page.waitForURL(/\/admin$/);
  await (await sidebarLink('Subscribers')).waitFor();
  assert.equal(await mainNav().getByRole('link', { name: 'TR-069' }).count(), 0);
  await page.goto(`${BASE}/admin/tr069`);
  await page.getByText('Your role does not allow this.').waitFor();
  assert.equal(await page.locator('iframe').count(), 0);
});

step('no uncaught page errors', async () => {
  assert.deepEqual(errors, []);
});
