import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MANUAL_DEFAULTS,
  oneLineCommand,
  renderRemoveScript,
  renderSetupScript,
  rosList,
  rosString,
} from './setup-script.js';

const repo = (p: string) => readFileSync(new URL(`../../../../../${p}`, import.meta.url), 'utf8');

describe('router setup script', () => {
  it('mikrotik/setup.rsc and remove.rsc are the rendered templates (edit setup-script.ts, then regenerate)', () => {
    expect(repo('mikrotik/setup.rsc')).toBe(renderSetupScript(MANUAL_DEFAULTS));
    expect(repo('mikrotik/remove.rsc')).toBe(renderRemoveScript());
  });

  it('quotes RouterOS strings and lists', () => {
    expect(rosString('a"b\\c$d')).toBe('"a\\"b\\\\c\\$d"');
    expect(rosString('x\ny')).toBe('"x y"');
    expect(rosList([])).toBe('{}');
    expect(rosList(['hs1', 'hs 2'])).toBe('{"hs1";"hs 2"}');
  });

  it('fills every value for the one-line install', () => {
    const s = renderSetupScript({
      ...MANUAL_DEFAULTS,
      header: ['for test'],
      radiusIp: '151.158.118.179',
      radiusSecret: 'S3cret.x',
      srcAddress: '43.228.166.246',
      appIp: '151.158.118.179',
      apiIps: ['43.227.186.101', '151.158.118.179'],
      coaIps: ['151.158.118.179', '43.227.186.101'],
      apiTls: true,
      enablePlainApi: false,
      apiUser: 'isp-radius-api',
      apiPassword: 'pw$1',
      hotspotProfiles: ['hsprof1'],
      reportUrl: 'https://bharatradius.com/api/v1/nas-setup/t/report',
    });
    expect(s.startsWith('# for test\n{')).toBe(true);
    expect(s).toContain(':local radiusSecret "S3cret.x"');
    expect(s).toContain(':local srcAddress "43.228.166.246"');
    expect(s).toContain(':local apiIps {"43.227.186.101";"151.158.118.179"}');
    expect(s).toContain(':local apiTls true');
    expect(s).toContain(':local enablePlainApi false');
    expect(s).toContain(':local coaIps {"151.158.118.179";"43.227.186.101"}');
    expect(s).toContain(':local apiPassword "pw\\$1"');
    expect(s).toContain(':local hotspotProfiles {"hsprof1"}');
    expect(s).toContain('/user group add name=$apiGroup policy=api,read,test');
    // Existing user / group are updated in place, never removed first (F3).
    expect(s).not.toContain('/user remove');
    expect(s).not.toContain('/user group remove');
    expect(s).toContain(':local reportUrl "https://bharatradius.com/api/v1/nas-setup/t/report"');
    // Report JSON: every key the panel reads.
    for (const k of ['apiPort', 'apiOpenToAll', 'apiSslCertificate', 'natted', 'errors', 'pools', 'uplinks'])
      expect(s).toContain(`\\"${k}\\"`);
    // Braces balance (an unclosed do={ } makes RouterOS reject the whole import).
    const body = s.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/^#.*$/gm, '');
    expect(body.split('{').length).toBe(body.split('}').length);
    expect(body.split('[').length).toBe(body.split(']').length);
  });

  it('one-line command verifies the certificate, and deletes the file even when the import fails (F8)', () => {
    expect(oneLineCommand('https://x/api/v1/nas-setup/abc')).toBe(
      '/tool fetch url="https://x/api/v1/nas-setup/abc" check-certificate=yes-without-crl dst-path=isp-radius-setup.rsc; :delay 2s; :do { /import file-name=isp-radius-setup.rsc } on-error={ :put "isp-radius: setup failed, see above" }; /file remove isp-radius-setup.rsc',
    );
  });

  it('checks every address before the first change, and adds before it removes (F3)', () => {
    const s = renderSetupScript(MANUAL_DEFAULTS);
    const firstChange = s.indexOf('/radius add');
    for (const v of ['radiusIp', 'appIp', 'fallbackIp'])
      expect(s.indexOf(`[:toip $${v}]`)).toBeGreaterThan(0);
    expect(s.indexOf('[:toip $ip]')).toBeLessThan(firstChange);
    expect(s.indexOf(':error "isp-radius: radiusIp')).toBeLessThan(firstChange);
    // Each section: capture old ids, add, then remove the old ones; on error remove only the new ones.
    const order = (a: string, b: string) => expect(s.indexOf(a)).toBeLessThan(s.indexOf(b));
    order(':local oldRadius [/radius find where comment~$tag]', '/radius add');
    order('/radius add address=$radiusIp', '/radius remove $oldRadius');
    order(':local oldFilter [/ip firewall filter find where comment~$tag]', '/ip firewall filter add');
    order('/ip firewall filter add', '/ip firewall filter remove $oldFilter');
    order(':local oldNat', '/ip firewall nat add');
    order('/ip firewall nat add', '/ip firewall nat remove $oldNat');
    expect(s).not.toMatch(/\/radius remove \[find/);
    expect(s).not.toMatch(/\/ip firewall (filter|nat|address-list) remove \[find/);
    expect(s).toContain(':if ([:typeof [:find $oldRadius $i]] = "nil") do={ /radius remove $i }');
    // Failed sections are listed in the report.
    expect(s).toContain(':set errors ($errors . "radius,")');
    expect(s).toContain(':set errors ($errors . "firewall,")');
  });

  it('CoA is accepted from every configured source address (F2)', () => {
    const s = renderSetupScript({ ...MANUAL_DEFAULTS, coaIps: ['198.51.100.1', '198.51.100.2'] });
    expect(s).toContain(':local coaIps {"198.51.100.1";"198.51.100.2"}');
    expect(s).toContain(':foreach ip in=$coaIps do={');
    expect(s).toContain('src-address=$ip action=accept comment="$tag: CoA from app server"');
    expect(s).toContain(':if ([:len $coaIps] = 0) do={ :set coaIps [:toarray $appIp] }');
  });

  it('plain api is turned on only when asked; api-ssl certificate never replaces the operator’s (F4)', () => {
    const s = renderSetupScript(MANUAL_DEFAULTS);
    expect(s).toContain(':if ($enablePlainApi) do={');
    expect(s).toContain(':if ($cert = "" || $cert = "none") do={');
  });

  it('report JSON escaping blanks control characters (F13)', () => {
    const s = renderSetupScript({ ...MANUAL_DEFAULTS, reportUrl: 'https://x/r' });
    expect(s).toContain(':local ctrl "\\01\\02');
    expect(s).toContain('\\1F\\7F"');
    expect(s).toContain(
      ':if ([:typeof [:find $2 $c]] = "nil") do={ :set o ($o . $c) } else={ :set o ($o . " ") }',
    );
  });
});
