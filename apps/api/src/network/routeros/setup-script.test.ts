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
      enableApi: true,
      apiUser: 'isp-radius-api',
      apiPassword: 'pw$1',
      hotspotProfiles: ['hsprof1'],
      reportUrl: 'https://bharatradius.com/api/v1/nas-setup/t/report',
    });
    expect(s.startsWith('# for test\n{')).toBe(true);
    expect(s).toContain(':local radiusSecret "S3cret.x"');
    expect(s).toContain(':local srcAddress "43.228.166.246"');
    expect(s).toContain(':local apiIps {"43.227.186.101";"151.158.118.179"}');
    expect(s).toContain(':local enableApi true');
    expect(s).toContain(':local apiPassword "pw\\$1"');
    expect(s).toContain(':local hotspotProfiles {"hsprof1"}');
    expect(s).toContain('/user group add name=$apiGroup policy=api,read,test');
    expect(s).toContain(':local reportUrl "https://bharatradius.com/api/v1/nas-setup/t/report"');
    // Report JSON: every key the panel reads.
    for (const k of ['apiPort', 'apiOpenToAll', 'apiSslCertificate', 'natted', 'pools', 'uplinks'])
      expect(s).toContain(`\\"${k}\\"`);
    // Braces balance (an unclosed do={ } makes RouterOS reject the whole import).
    const body = s.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/^#.*$/gm, '');
    expect(body.split('{').length).toBe(body.split('}').length);
    expect(body.split('[').length).toBe(body.split(']').length);
  });

  it('one-line command fetches, imports and deletes the file', () => {
    expect(oneLineCommand('https://x/api/v1/nas-setup/abc')).toBe(
      '/tool fetch url="https://x/api/v1/nas-setup/abc" dst-path=isp-radius-setup.rsc; :delay 2s; /import file-name=isp-radius-setup.rsc; /file remove isp-radius-setup.rsc',
    );
  });
});
