import { describe, expect, it } from 'vitest';
import { renderGuidedV6, type GuidedParams } from './guided-v6.js';
import {
  DHCP_SECTION,
  HOTSPOT_SECTION,
  MANUAL_DEFAULTS,
  PAY_SECTION,
  renderSetupScript,
} from './setup-script.js';

const base: GuidedParams = {
  radiusIp: '198.51.100.7',
  radiusSecret: 'fake',
  authPort: 11812,
  acctPort: 11813,
  srcAddress: '203.0.113.20',
  interimSeconds: 300,
  coaPort: 3799,
  coaIps: ['198.51.100.7'],
  fallbackIp: '',
  dnsName: 'panel.example.net',
  apiIps: ['43.227.186.101', '151.158.118.179'],
  apiPassword: 'fakepw',
  plainApi: false,
  restrictApiService: false,
  certName: 'isp-radius-api-0a1b2c3d4e5f',
  appIp: '198.51.100.7',
  payPort: 8089,
  payDomains: ['pay.example.net'],
};
const steps = (p: Partial<GuidedParams> = {}) => renderGuidedV6({ ...base, ...p });
const cmd = (key: string, p: Partial<GuidedParams> = {}) => steps(p).find((s) => s.key === key)!.command;
const WRITES =
  /\/(radius|ppp aaa|user|user group|ip service|ip firewall filter|ip firewall nat|certificate|radius incoming)\s+(add|set|remove|move|sign)\b/;

describe('RouterOS v6 guided setup commands', () => {
  it('the ten steps, in order, each a pasteable block', () => {
    expect(steps().map((s) => s.key)).toEqual([
      'preflight',
      'radius',
      'ppp-aaa',
      'coa-listener',
      'coa-firewall',
      'pay-page',
      'api-group',
      'api-user',
      'api-service',
      'readback',
    ]);
    for (const s of steps()) {
      expect(s.command.startsWith('{\n') && s.command.endsWith('\n}')).toBe(true);
      // balanced braces: one pasted block per step
      expect(s.command.split('{').length).toBe(s.command.split('}').length);
    }
  });

  it('preflight and readback only read; every other step changes something and refuses non-v6 first', () => {
    for (const s of steps()) {
      if (s.readOnly) expect(s.command).not.toMatch(WRITES);
      else {
        expect(s.command.split('\n')[1]).toContain('!= "6") do={ :error');
        expect(s.command).toMatch(WRITES);
      }
    }
    expect(
      steps()
        .filter((s) => s.readOnly)
        .map((s) => s.key),
    ).toEqual(['preflight', 'readback']);
    expect(cmd('preflight')).toContain(':resolve "panel.example.net"');
    expect(cmd('preflight')).toContain('/ping 198.51.100.7 count=3');
  });

  it('uses this tenant’s and router’s values, never placeholders', () => {
    const all = steps()
      .map((s) => s.command)
      .join('\n');
    for (const v of ['198.51.100.7', '11812', '11813', '"203.0.113.20"', 'port=3799', '43.227.186.101/32'])
      expect(all).toContain(v);
    expect(cmd('ppp-aaa')).toContain('/ppp aaa set use-radius=yes accounting=yes interim-update=5m');
    expect(cmd('ppp-aaa', { interimSeconds: 90 })).toContain('interim-update=90s');
    expect(all).not.toMatch(/CHANGE_ME|<[a-z ]+>|154\.49\.142\.251/i);
  });

  it('secrets are quoted for RouterOS ($, " and \\ escaped) and only in the steps that need them', () => {
    const s = steps({ radiusSecret: 'a"b$c\\d', apiPassword: 'p$w"x' });
    const with_ = s.filter((x) => x.command.includes('a\\"b\\$c\\\\d')).map((x) => x.key);
    expect(with_).toEqual(['radius']);
    expect(s.filter((x) => x.command.includes('p\\$w\\"x')).map((x) => x.key)).toEqual(['api-user']);
    // readback never prints the RADIUS secret
    expect(cmd('readback')).not.toContain('secret');
  });

  it('idempotent RADIUS: adds only when none of ours exists, updates ours, leaves an operator entry alone', () => {
    const c = cmd('radius');
    expect(c).toMatch(/:if \(\[:len \$mine\] = 0\) do=\{ :set mine \[\/radius add address=\$ip /);
    expect(c).toContain('} else={ /radius set $mine secret=');
    expect(c).toContain(':if ($others > 0) do={');
    expect(c).not.toContain('/radius remove');
    // source address only when it is an address on the router (behind NAT it is left to routing)
    expect(c).toContain(':if ($onRouter) do={ /radius set $mine src-address=$src }');
  });

  it('expired → pay page: the same section as the one-line setup, with this server’s values', () => {
    const c = cmd('pay-page');
    expect(c).toContain(PAY_SECTION);
    expect(renderSetupScript(MANUAL_DEFAULTS)).toContain(PAY_SECTION);
    for (const v of [
      ':local tag "isp-radius"',
      ':local appIp "198.51.100.7"',
      ':local payPort 8089',
      ':local payDomains {"pay.example.net"}',
    ])
      expect(c).toContain(v);
    expect(c.indexOf(':local errors ""')).toBeLessThan(c.indexOf(PAY_SECTION));
    expect(c).toContain('FAILED');
  });

  it('Hotspot and DHCP steps only for what was picked; RADIUS first, then the setup script’s own section', () => {
    expect(steps().some((s) => s.key === 'hotspot' || s.key === 'dhcp')).toBe(false);
    const p = { hotspotProfiles: ['hs"1'], dhcpServers: ['dhcp-static'] };
    expect(steps(p).map((s) => s.key)).toEqual([
      'preflight',
      'radius',
      'ppp-aaa',
      'coa-listener',
      'coa-firewall',
      'pay-page',
      'hotspot',
      'dhcp',
      'api-group',
      'api-user',
      'api-service',
      'readback',
    ]);
    const hs = cmd('hotspot', p);
    expect(hs).toContain(':local hotspotProfiles {"hs\\"1"}');
    expect(hs).toContain(HOTSPOT_SECTION);
    // the RADIUS entry serves Hotspot before any profile is switched
    expect(hs.indexOf('/radius set')).toBeGreaterThan(0);
    expect(hs.indexOf('/radius set')).toBeLessThan(hs.indexOf('/ip hotspot profile set'));
    expect(cmd('dhcp', p)).toContain(':local dhcpServers {"dhcp-static"}');
    expect(cmd('dhcp', p)).toContain(DHCP_SECTION);
    expect(cmd('dhcp', p)).not.toContain('/ip hotspot');
  });

  it('CoA firewall: accept from the RADIUS server then drop, above the operator’s rules; unchanged rules stay', () => {
    const c = cmd('coa-firewall');
    expect(c).toContain(':local allow {"198.51.100.7"}');
    expect(c.indexOf('action=accept comment="isp-radius: CoA from RADIUS"')).toBeLessThan(
      c.indexOf('action=drop comment="isp-radius: CoA from others"'),
    );
    expect(c).toContain(':if ($same) do={ :put "isp-radius: CoA firewall rules unchanged" }');
    // old rules are removed only after the new ones are in and moved
    expect(c.indexOf('/ip firewall filter move')).toBeLessThan(c.indexOf('/ip firewall filter remove $old'));
    expect(cmd('coa-firewall', { fallbackIp: '192.0.2.9' })).toContain(
      ':local allow {"198.51.100.7";"192.0.2.9"}',
    );
  });

  it('API group may write only over api-ssl; user and group only created when missing', () => {
    expect(cmd('api-group')).toContain('policy=api,read,write,test');
    expect(cmd('api-group', { plainApi: true })).toContain('policy=api,read,test,!write ');
    expect(cmd('api-group', { plainApi: true })).not.toContain('read,write');
    expect(cmd('api-group')).toMatch(
      /:if \(\[:len \[\/user group find where name=\$g\]\] = 0\) do=\{ \/user group add/,
    );
    const u = cmd('api-user');
    expect(u).toMatch(
      /:if \(\[:len \[\/user find where name=\$u\]\] = 0\) do=\{ \/user add name=\$u group=isp-radius-api/,
    );
    expect(u).toContain(':local from {"43.227.186.101/32";"151.158.118.179/32"}');
    expect(u).toContain('address=$from');
    expect(cmd('api-user', { apiIps: [] })).not.toContain('address=');
  });

  it('api-ssl by default (existing certificate kept); plain api only with consent; open services stay open unless asked', () => {
    const tls = cmd('api-service');
    expect(tls).toContain(':local svcName "api-ssl"');
    expect(tls).toContain(':if ($cur = "" || $cur = "none") do={');
    expect(tls).toContain('api-ssl keeps its certificate');
    expect(tls).toContain(':local restrict false');
    const plain = cmd('api-service', { plainApi: true });
    expect(plain).toContain(':local svcName "api"');
    expect(plain).not.toContain('/certificate');
    expect(cmd('api-service', { restrictApiService: true })).toContain(':local restrict true');
    // an address list the operator set is extended, never replaced
    expect(tls).toContain(
      ':foreach a in=$ips do={ :if ([:typeof [:find $addr $a]] = "nil") do={ :set addr ($addr, $a) } }',
    );
    // also when the service was off
    expect(tls).not.toContain('address=$ips disabled=no');
  });

  it('review: a certificate left unsigned by an interrupted paste is signed on the next paste', () => {
    const c = cmd('api-service');
    // sign is not tied to creating the certificate: it runs whenever there is no fingerprint yet
    expect(c).toContain(
      ':if ([:len [$fp $cn]] = 0) do={ :do { /certificate set [find where name=$cn] key-usage=digital-signature,key-encipherment,tls-server,key-cert-sign } on-error={}; :do { /certificate sign $cn } on-error={} }',
    );
    expect(c).not.toMatch(/= 0\) do=\{\s*\/certificate add[^}]*\n\s*\/certificate sign/);
  });

  it('no find-where compares a property with a variable named after a property of that menu (RouterOS reads it as the property)', () => {
    // Lab, RouterOS 6.49.23: with `:local name "api-ssl"`, `/ip service find where name=$name` matched all 8 services;
    // with `:local port "3799"`, `/ip firewall filter find where dst-port=$port` matched none.
    const props: Record<string, string[]> = {
      '/ip service': ['name', 'port', 'address', 'certificate', 'disabled', 'tls-version', 'invalid'],
      '/ip firewall filter': [
        'chain',
        'action',
        'protocol',
        'port',
        'src-port',
        'dst-port',
        'src-address',
        'dst-address',
        'comment',
        'disabled',
        'dynamic',
        'in-interface',
        'out-interface',
        'connection-state',
        'log',
        'log-prefix',
      ],
      '/radius': [
        'address',
        'secret',
        'service',
        'comment',
        'disabled',
        'timeout',
        'src-address',
        'authentication-port',
        'accounting-port',
        'called-id',
        'domain',
        'realm',
      ],
      '/user': ['name', 'group', 'address', 'password', 'comment', 'disabled'],
      '/user group': ['name', 'policy', 'skin', 'comment'],
      '/certificate': [
        'name',
        'common-name',
        'fingerprint',
        'key-usage',
        'trusted',
        'ca',
        'issuer',
        'private-key',
      ],
      '/ip address': ['address', 'interface', 'network', 'comment', 'disabled'],
    };
    const menus = Object.keys(props).sort((a, b) => b.length - a.length);
    const bad: string[] = [];
    for (const p of [{}, { plainApi: true }, { fallbackIp: '192.0.2.9' }])
      for (const s of steps(p))
        for (const line of s.command.split('\n'))
          for (const m of line.matchAll(/find where ([^\]]*)/g)) {
            // the menu of this find: the nearest known menu path before it on the line
            const before = line.slice(0, m.index);
            const menu = menus
              .map((x) => ({ x, i: before.lastIndexOf(`${x} `) }))
              .filter((c) => c.i >= 0)
              .sort((a, b) => b.i - a.i)[0]?.x;
            if (!menu) continue;
            for (const v of m[1]!.matchAll(/\$([A-Za-z][A-Za-z0-9-]*)/g))
              if (props[menu]!.includes(v[1]!)) bad.push(`${s.key}: ${menu} find where … $${v[1]}`);
          }
    expect([...new Set(bad)]).toEqual([]);
  });

  it('find-where uses the forms that match on RouterOS 6.49.23 (quoted protocol, !disabled)', () => {
    // Lab: inside find-where, protocol=udp matched 0 rules and protocol="udp" 2; disabled=no / disabled=yes matched 0,
    // !disabled 2. (dynamic=no did match.)
    const finds = [{}, { plainApi: true }, { fallbackIp: '192.0.2.9' }]
      .flatMap((p) => steps(p))
      .flatMap((s) => [...s.command.matchAll(/find where ([^\]]*)/g)].map((m) => `${s.key}: ${m[1]}`));
    expect(finds.filter((f) => /\bdisabled=(no|yes)\b/.test(f))).toEqual([]);
    expect(finds.filter((f) => /\bprotocol=[a-z]/.test(f))).toEqual([]);
  });

  it('the self-signed api-ssl certificate can sign itself on v6 (key-cert-sign), also an unsigned leftover', () => {
    // Lab: /certificate sign without key-cert-sign failed with "CA not found"; setting it on the template then signing worked.
    const c = cmd('api-service');
    expect(c).toMatch(/\/certificate add name=\$cn common-name=\$cn key-usage=[a-z-,]*key-cert-sign/);
    const set = c.indexOf('/certificate set [find where name=$cn] key-usage=');
    expect(set).toBeGreaterThan(-1);
    expect(set).toBeLessThan(c.indexOf('/certificate sign $cn'));
  });

  it('review: RADIUS is looked up by IP value; panel allow rules are add-before-remove (never duplicated)', () => {
    expect(cmd('radius')).toContain(':local ip [:toip "198.51.100.7"]');
    const c = cmd('api-service');
    expect(c).toContain(
      ':local old [/ip firewall filter find where comment~"isp-radius: $svcName from panel"]',
    );
    expect(c.indexOf('/ip firewall filter move')).toBeLessThan(c.indexOf('/ip firewall filter remove $old'));
    // disabled CoA rules do not count as "unchanged"
    expect(cmd('coa-firewall')).toContain('action=drop !disabled');
  });
});
