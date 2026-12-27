import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { linkWarnings } from '../setup-state.js';
import {
  importCommand,
  LEFTOVER_CLEANUP,
  MANUAL_DEFAULTS,
  oneLineCommand,
  PAY_SECTION,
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
    expect(rosList([])).toBe('[:toarray ""]');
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
      certMarker: 'a1b2c3d4e5f6',
      certSuffix: '0f1e2d',
      attemptId: '9a8b7c6d',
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
    expect(s).toContain('/user group add name=$apiGroup policy=api,read,write,test');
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
    const c = oneLineCommand('https://x/api/v1/nas-setup/abc');
    expect(
      c.startsWith(
        '{ /tool fetch url="https://x/api/v1/nas-setup/abc" check-certificate=yes-without-crl dst-path=isp-radius-setup.rsc; :delay 2s; ',
      ),
    ).toBe(true);
    expect(c.endsWith('; /file remove isp-radius-setup.rsc }')).toBe(true);
    expect(c.match(/; \/file remove isp-radius-setup\.rsc/g)).toHaveLength(1);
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
    order('/radius add address=$radiusIp', '/radius remove $drop');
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

  it('CoA is accepted from the configured source address, which must be the RADIUS address (F2, CHR-018)', () => {
    const s = renderSetupScript({ ...MANUAL_DEFAULTS, coaIps: ['198.51.100.1'] });
    expect(s).toContain(':local coaIps {"198.51.100.1"}');
    expect(s).toContain(':foreach ip in=$coaIps do={');
    expect(s).toContain('src-address=$ip action=accept comment="$tag: CoA from app server$mark"');
    expect(s).toContain(':if ([:len $coaIps] = 0) do={ :set coaIps [:toarray $radiusIp] }');
  });

  it('plain api is turned on only when asked; api-ssl certificate never replaces the operator’s (F4)', () => {
    const s = renderSetupScript(MANUAL_DEFAULTS);
    expect(s).toContain(':if ($enablePlainApi) do={');
    expect(s).toContain(':if ($cur != "" && $cur != "none" && !$mine) do={');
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

const tls = (o: Partial<Parameters<typeof renderSetupScript>[0]> = {}) =>
  renderSetupScript({
    ...MANUAL_DEFAULTS,
    apiIps: ['192.0.2.10'],
    apiTls: true,
    certMarker: 'a1b2c3d4e5f6',
    certSuffix: '0f1e2d',
    attemptId: '9a8b7c6d',
    ...o,
  });
const body = (s: string) => s.replace(/^#.*$/gm, '');

describe('CHR round 2', () => {
  it('CHR-001: no {} used as a value anywhere (RouterOS rejects it); empty lists are [:toarray ""]', () => {
    for (const s of [renderSetupScript(MANUAL_DEFAULTS), tls(), renderRemoveScript()]) {
      // {} is fine only as an empty code block (on-error={})
      expect(body(s)).not.toMatch(/(:local \w+ |:set \w+ |\(|, ?)\{\}/);
      expect(body(s)).not.toMatch(/(?<!on-error)=\{\}/);
    }
    expect(renderSetupScript(MANUAL_DEFAULTS)).toContain(':local hotspotProfiles [:toarray ""]');
    expect(renderSetupScript(MANUAL_DEFAULTS)).toContain(':local apiIps [:toarray ""]');
    expect(tls({ hotspotProfiles: ['a"b'] })).toContain(':local hotspotProfiles {"a\\"b"}');
  });

  it('CHR-002: our own CA signs the api-ssl certificate, checked before it is assigned', () => {
    const s = tls();
    const at = (x: string) => {
      const i = s.indexOf(x);
      expect(i, x).toBeGreaterThan(0);
      return i;
    };
    const caAdd = at(
      '/certificate add name=$caName common-name=$caCn key-usage=key-cert-sign,crl-sign days-valid=3650',
    );
    const caSign = at('/certificate sign $caName\n');
    const srvAdd = at(
      '/certificate add name=$srvName common-name=$srvCn key-usage=digital-signature,key-encipherment,tls-server',
    );
    const srvSign = at('/certificate sign $srvName ca=$caName');
    const ready = at(':if ([$certOk $srvId "tls-server"]) do={ :set ready true } else={ :delay 1s }');
    const assign = at('/ip service set $ssl certificate=$srvName');
    const readback = at(
      ':if ([:tostr [/ip service get $ssl certificate]] != $srvName) do={ :error "assignment not applied" }',
    );
    expect(
      caAdd < caSign &&
        caSign < srvAdd &&
        srvAdd < srvSign &&
        srvSign < ready &&
        ready < assign &&
        assign < readback,
    ).toBe(true);
    // usable = private key + fingerprint + not expired + key usage
    expect(s).toContain('[/certificate get $id private-key]');
    expect(s).toContain('[/certificate get $id fingerprint]');
    expect(s).toContain('[/certificate get $id expired]');
    // failure stage is reported, never a plaintext fallback
    expect(s).toContain(':set errors ($errors . "api-tls-$stage,")');
    const tlsSection = s.slice(s.indexOf(':if ($apiTls) do={'), s.indexOf(':if ($enablePlainApi) do={'));
    expect(tlsSection).not.toContain('name="api"');
  });

  it('CHR-003: ownership by marker; foreign / ambiguous certificates and CAs are never changed or removed', () => {
    const s = tls();
    expect(s).toContain(':local srvCn "isp-radius-api.$certMarker"');
    expect(s).toContain(':local srvPre "isp-radius-api-$certMarker-"');
    // a certificate on api-ssl that is not ours is kept
    expect(s).toContain(':put "api-ssl uses certificate $cur: kept as it is"');
    // no renaming
    expect(s).not.toMatch(/\/certificate set .*name=/);
    // the only removals: a fresh unready server cert of this run, and our unused older server certs
    const removes = body(s).match(/\/certificate remove[^\n]*/g) ?? [];
    expect(removes).toEqual(['/certificate remove [find where name=$srvName]', '/certificate remove $c }']);
    expect(s).toContain(':if (![$inUse $nm $major]) do={ /certificate remove $c }');
    // an unusable CA is never removed; a new one is created next to it
    expect(s).toContain('an unusable CA is never removed');
    // dependency check: unreadable menus count as "in use"
    expect(s).toContain('} on-error={ :set used true }');
    // a marker is required when apiTls
    expect(s).toContain(':if ($apiTls && ([:len $certMarker] < 8 || [:len $certSuffix] < 4)) do={ :put');
  });

  it('CHR-003: the remove script only removes our certificates nobody uses; a CA only when nothing it issued is left', () => {
    const r = renderRemoveScript();
    expect(r).toContain(
      ':if ([$inUse $nm $major]) do={ :put "certificate $nm is still in use (api-ssl?): kept" } else={ /certificate remove $c }',
    );
    expect(r).toContain(':if ($x != $c && [:tostr [/certificate get $x ca]] = $nm) do={ :set issued true }');
    expect(r).toContain('} on-error={ :set issued true }');
  });

  it('marks the RADIUS entries with the attempt id (proof of this attempt)', () => {
    expect(tls()).toContain(':local attempt "9a8b7c6d"');
    expect(tls()).toContain('comment="$tag primary$mark"]');
    expect(tls()).toContain(':if ($attempt != "") do={ :set mark " a=$attempt" }');
  });

  it('report carries the certificate ownership and fingerprint', () => {
    const s = tls({ reportUrl: 'https://x/r' });
    expect(s).toContain('\\"apiSslManaged\\"');
    expect(s).toContain('\\"apiSslFingerprint\\"');
  });

  it('manual upload: import, then delete the file whatever happened; leftover cleanup command', () => {
    const c = importCommand();
    expect(c.startsWith('{ :local ok false; ')).toBe(true);
    expect(c.endsWith('; /file remove isp-radius-setup.rsc }')).toBe(true);
    expect(LEFTOVER_CLEANUP).toBe('/file remove [find where name~"isp-radius-setup"]');
  });

  it('over api-ssl the panel login may write, so a later one-line setup keeps what one-click gave', () => {
    const s = tls({ apiUser: 'isp-radius-api', apiPassword: 'x' });
    expect(s.match(/policy=[\w,!]+/g)).toEqual(['policy=api,read,write,test', 'policy=api,read,write,test']);
  });

  it('DHCP servers ask RADIUS on v7 too: "accounting" there never authorises a lease (lab, 7.24.7)', () => {
    expect(tls({ dhcpServers: ['d'] })).toContain('/ip dhcp-server set $ds use-radius=yes');
    expect(tls({ dhcpServers: ['d'] })).not.toContain('use-radius=accounting');
  });

  it('write only over api-ssl: a router that may use the unencrypted api keeps a read-only login', () => {
    for (const plain of [{ enablePlainApi: true }, { apiTls: false }]) {
      const s = tls({ apiUser: 'isp-radius-api', apiPassword: 'x', ...plain });
      expect(s.match(/policy=[\w,!]+/g)).toEqual([
        'policy=api,read,test,!write',
        'policy=api,read,test,!write',
      ]);
    }
  });

  it('link warnings: loopback is the router itself; private needs a route; public none', () => {
    expect(linkWarnings('http://localhost:3000')[0]).toMatch(/router itself/);
    expect(linkWarnings('http://127.0.0.1')[0]).toMatch(/router itself/);
    expect(linkWarnings('https://10.20.0.5')[0]).toMatch(/needs a route/);
    expect(linkWarnings('https://panel.lan')[0]).toMatch(/needs a route/);
    expect(linkWarnings('https://10.20.0.5')[0]).not.toMatch(/router itself|unreachable/);
    expect(linkWarnings('https://bharatradius.com')).toEqual([]);
  });
});

/** RouterOS source with string literals and comments blanked: what the parser compiles at import time. */
const code = (s: string) => s.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/^\s*#.*$/gm, '');

describe('CHR round 3', () => {
  const scripts = () => ({ setup: tls({ reportUrl: 'https://x/r' }), remove: renderRemoveScript() });

  it('CHR-007: version-specific SSTP / OpenVPN reads are compiled at run time, never parsed at import', () => {
    for (const [name, s] of Object.entries(scripts())) {
      const c = code(s);
      // v7 rejects `ovpn-server server get certificate` (several servers), v6 rejects `find` there: neither form may
      // reach the import-time parser, in either branch.
      expect(c, name).not.toMatch(/ovpn-server server/);
      expect(c, name).not.toMatch(/sstp-server server/);
      expect(s, name).toContain(':local f [:parse $code]');
      expect(s, name).toContain(':if ([$f n=$n]) do={ :set used true }');
      // the v7 form only on v7 (the decision is at run time, the parse too)
      expect(s, name).toContain(
        ':if ($2 >= 7) do={ :set ovpn ":local u false; :foreach i in=[/interface ovpn-server server find] do={',
      );
      // variables inside the code strings are escaped: resolved when the code runs, not when the string is made
      expect(s, name).toContain('get certificate]] = \\$n)"');
      expect(s, name).not.toMatch(/get certificate\]\] = \$n\)"/);
      // a parse or read failure keeps the certificate
      expect(s, name).toContain('} on-error={ :set used true }');
    }
    expect(scripts().remove).toContain(':local major [:tonum [:pick [/system resource get version] 0 1]]');
  });

  it('CHR-006: the bootstrap shows RouterOS’ reason on v7.13+, v6 / older v7 get a hint, the file always goes', () => {
    const c = oneLineCommand('https://x/api/v1/nas-setup/abc');
    // :onerror exists from 7.13: it is only inside a string compiled at run time
    expect(code(c)).not.toContain(':onerror');
    expect(c).toContain(
      '[[:parse ":onerror e in={ /import file-name=isp-radius-setup.rsc } do={ :put (\\"isp-radius: setup FAILED: \\" . \\$e) }"]]',
    );
    expect(c).toContain('RouterOS v6 does not show the reason here');
    // braces balance outside strings
    expect(code(c).split('{').length).toBe(code(c).split('}').length);
    // validation messages are printed before the script stops
    expect(tls()).toContain(
      ':put "isp-radius: radiusIp $radiusIp is not an IPv4 address; nothing changed"; :error',
    );
  });

  it('diagnostics never print secrets, passwords or the report URL (token)', () => {
    const s = tls({
      reportUrl: 'https://x/api/v1/nas-setup/TOKEN/report',
      apiUser: 'isp-radius-api',
      apiPassword: 'pw',
    });
    const puts = s.split('\n').filter((l) => l.includes(':put'));
    expect(puts.length).toBeGreaterThan(10);
    for (const l of puts)
      expect(l).not.toMatch(/\$(radiusSecret|apiPassword|fallbackSecret|reportUrl|json)\b/);
    for (const c of [oneLineCommand('https://x/api/v1/nas-setup/TOKEN'), importCommand()])
      expect(c.match(/:put[^;]*/g)!.join(' ')).not.toContain('TOKEN');
  });

  it('CHR-012: PPP AAA is read back after it is set, and a final readback runs before the report', () => {
    const s = tls({ reportUrl: 'https://x/r' });
    const at = (x: string) => {
      const i = s.indexOf(x);
      expect(i, x).toBeGreaterThan(0);
      return i;
    };
    const set = at('/ppp aaa set use-radius=yes accounting=yes interim-update=5m');
    const read = at(':local ur [/ppp aaa get use-radius]');
    const mismatch = at(':set errors ($errors . "ppp-aaa-mismatch,")');
    const finalPpp = at(':set errors ($errors . "final-ppp,")');
    at(':set errors ($errors . "final-radius,")');
    at(':set errors ($errors . "final-coa,")');
    const report = at('/tool fetch url=$reportUrl');
    expect(set < read && read < mismatch && mismatch < finalPpp && finalPpp < report).toBe(true);
    expect(s).toContain('isp-radius: PPP AAA did not take: use-radius=$ur accounting=$ac interim-update=$iu');
  });

  it('CHR-013: the report checks the panel’s certificate (no insecure callback)', () => {
    const s = tls({ reportUrl: 'https://x/r' });
    expect(s).toContain('/tool fetch url=$reportUrl check-certificate=yes-without-crl http-method=post');
    expect(s.match(/\/tool fetch/g)).toHaveLength(1);
  });

  it('CHR-008: a certificate is usable only when every property was read: expiry, key, fingerprint, key usage, issuer', () => {
    const s = tls();
    const fn = s.slice(s.indexOf(':local certOk do={'), s.indexOf('# used by any service'));
    expect(fn).toContain(':local exp "unknown"');
    expect(fn).toContain('$exp = "false"');
    expect(fn).toContain(':local ok false');
    // an unreadable expiry is never treated as "not expired"
    expect(fn).not.toMatch(/on-error=\{ *:set (exp "false"|ok true)/);
    // reuse of our server certificate also needs a usable issuing CA of ours
    expect(s).toContain(':if (!$caOk) do={ :set usable false }');
    expect(s).toContain('[:tostr [/certificate get $c issuer]] $caCn');
  });

  it('CHR-003: the working certificate stays assigned until the new one is signed, checked and assigned', () => {
    const s = tls();
    const i = (x: string) => s.indexOf(x);
    expect(i('/ip service set $ssl certificate=$srvName')).toBeGreaterThan(i(':if (!$ready) do={'));
    // cleanup runs after the assignment and skips the assigned one and anything in use
    expect(i(':set stage "cleanup"')).toBeGreaterThan(i(':set keep $srvName'));
    expect(s).toContain(':if ([:pick $nm 0 [:len $srvPre]] = $srvPre && $nm != $keep) do={');
  });

  it('CHR-014: API services open to everyone are limited only on opt-in; existing address lists are extended', () => {
    expect(tls()).toContain(':local restrictApi false');
    expect(tls({ restrictApiService: true })).toContain(':local restrictApi true');
    const s = tls();
    expect(s).toContain(':if ([:len $cur] = 0 && $restrictApi) do={');
    expect(s).toContain('/ip service set $id address=$apiAllow');
    // an operator list is kept and the panel IPs appended
    expect(s).toContain(':if ([:typeof [:find $cur "$ip/32"]] = "nil") do={ :set cur ($cur, "$ip/32") }');
    // no drop rule for the API ports (the only drop is the existing CoA one on UDP 3799)
    for (const l of code(s)
      .split('\n')
      .filter((x) => x.includes('action=drop')))
      expect(l).toContain('dst-port=3799');
  });
});

describe('CHR-015', () => {
  const fn = () => {
    const s = tls();
    return s.slice(s.indexOf(':local certOk do={'), s.indexOf('# used by any service'));
  };

  it('nil "expired" (empty string on 6.49.23 / 7.24.7) falls back to expires-after; "true" is rejected', () => {
    const f = fn();
    expect(f).toContain(':do { :set exp [:tostr [/certificate get $id expired]] } on-error={}');
    // the fallback runs for unreadable and nil, never for an explicit value
    expect(f).toContain(':if ($exp = "unknown" || $exp = "") do={');
    expect(f).not.toMatch(/\$exp = "true"/);
    // only "false" passes, and only the fallback can set it when RouterOS gave nil
    expect(f).toContain('&& $exp = "false") do={');
    expect(f.match(/:set exp "false"/g)).toHaveLength(1);
  });

  it('the fallback needs a readable, positive remaining validity', () => {
    const f = fn();
    // typeof time excludes nil / missing; > 0s excludes zero and negative; a read error leaves exp unset
    expect(f).toContain(
      ':do { :local ea [/certificate get $id expires-after]; :if ([:typeof $ea] = "time" && $ea > 0s) do={ :set exp "false" } } on-error={}',
    );
  });

  it('the same check is used for the CA and the server certificate; no other expiry check exists', () => {
    const s = tls();
    expect(s.match(/\/certificate get \$id expired/g)).toHaveLength(1);
    expect(s).toContain('[$certOk $caId "key-cert-sign"]');
    expect(s).toContain('[$certOk $srvId "tls-server"]');
    expect(renderRemoveScript()).not.toContain('expired]');
  });
});

describe('CHR-016: configured /ip service lookup with live API connections', () => {
  const setup = () => tls({ reportUrl: 'https://x/r', restrictApiService: true, enablePlainApi: true });

  /**
   * Model of the generated svcId (its two finds read from the script text) against a service table. v6 has no
   * "dynamic" property: a filter on it matches nothing there (as measured on 6.49.23).
   */
  type Entry = { name: string; dynamic?: boolean };
  const lookup = (table: Entry[], name: string, major: number) => {
    const fn = setup().slice(setup().indexOf(':local svcId do={'));
    const body = fn.slice(0, fn.indexOf('\n}') + 2);
    const v7 = /:if \(\$2 >= 7\) do=\{ :return \[\/ip service find where (.+?)\] \}/.exec(body)![1]!;
    const other = /\n {2}:return \[\/ip service find where (.+?)\]\n/.exec(body)![1]!;
    const cond = major >= 7 ? v7 : other;
    return table
      .map((e, i) => ({ e, i }))
      .filter(({ e }) =>
        cond.split(' ').every((c) => {
          if (c === 'name=$1') return e.name === name;
          if (c === 'dynamic=no') return major >= 7 ? e.dynamic === false : false;
          throw new Error(`unmodelled condition ${c}`);
        }),
      )
      .map(({ i }) => i);
  };
  const v7 = (live: number): Entry[] => [
    { name: 'api', dynamic: false },
    { name: 'api-ssl', dynamic: false },
    ...Array.from({ length: live }, () => ({ name: 'api-ssl', dynamic: true })),
    { name: 'winbox', dynamic: false },
  ];
  const v6: Entry[] = [{ name: 'api' }, { name: 'api-ssl' }, { name: 'winbox' }];

  it('v7 with 0, 1 and several live API connections: exactly the configured service', () => {
    for (const live of [0, 1, 3]) expect(lookup(v7(live), 'api-ssl', 7), `live=${live}`).toEqual([1]);
    expect(lookup(v7(2), 'api', 7)).toEqual([0]);
  });

  it('v6: the name alone (the dynamic filter would match nothing there)', () => {
    expect(lookup(v6, 'api-ssl', 6)).toEqual([1]);
    expect(lookup(v6, 'api', 6)).toEqual([0]);
  });

  it('missing or ambiguous configured service gives a list the callers refuse (not one id)', () => {
    expect(lookup([{ name: 'api-ssl', dynamic: true }], 'api-ssl', 7)).toEqual([]);
    expect(lookup([{ name: 'api' }], 'api-ssl', 6)).toEqual([]);
    expect(lookup([{ name: 'api-ssl' }, { name: 'api-ssl' }], 'api-ssl', 6)).toHaveLength(2);
  });

  it('every /ip service get or set goes through svcId and needs exactly one entry', () => {
    const s = setup();
    // no direct lookups by name any more
    expect(code(s)).not.toMatch(/\/ip service (find|get|set) \[?find name=/);
    expect(code(s)).not.toMatch(/\[find name=\$svc\]|\[find name=""\]/);
    for (const g of [
      // certificate validation / assignment
      ':local ssl [$svcId "api-ssl" $major]\n      :if ([:len $ssl] != 1) do={ :error "api-ssl service not found or ambiguous" }',
      // plaintext api
      ':local a [$svcId "api" $major]\n      :if ([:len $a] != 1) do={ :error "api service not found or ambiguous" }',
      // api restriction / allow list
      ':local id [$svcId $svc $major]\n      :if ([:len $id] != 1) do={ :error "$svc service not found or ambiguous" }',
      // firewall: skipped (no error), CoA rules unaffected
      ':if ([:len $id] = 1 && ![/ip service get $id disabled]) do={',
      // report
      ':if ([:len $api] = 1) do={ :set apiAddr [:tostr [/ip service get $api address]] }',
      ':if ([:len $apiSsl] = 1) do={ :set sslCert [:tostr [/ip service get $apiSsl certificate]] }',
    ])
      expect(s).toContain(g);
    // each get/set takes one of the checked lists
    for (const m of code(s).matchAll(/\/ip service (?:get|set) (\$\w+|\[)/g))
      expect(['$ssl', '$a', '$id', '$api', '$apiSsl', '$i'], m[0]).toContain(m[1]);
  });

  it('firewall: a missing or ambiguous service never fails the firewall section; it is reported', () => {
    const s = setup();
    const fw = s.slice(s.indexOf(':local oldFilter'), s.indexOf('# ---- Read-only API user'));
    expect(fw).not.toContain(':error');
    expect(fw).toContain(':set svcMissing true');
    expect(fw).toContain(':if ($svcMissing) do={ :set errors ($errors . "api-service,") }');
  });

  it('report: fields of a missing service are left out and "api-service" reported; no get on it', () => {
    const s = setup();
    expect(s).toContain(
      ':if (([:len $api] != 1 || [:len $apiSsl] != 1) && [:typeof [:find $errors "api-service,"]] = "nil") do={ :set errors ($errors . "api-service,") }',
    );
    expect(s).toContain(':if ([:len $api] = 1) do={ :set json ($json . ",\\"apiPort');
    expect(s).toContain(':if ([:len $apiSsl] = 1) do={ :set json ($json . ",\\"apiSslPort');
  });

  it('dependency detection skips live connection entries on v7 (setup and remove scripts)', () => {
    for (const s of [setup(), renderRemoveScript()]) {
      expect(s).toContain(':local svcs [/ip service find]');
      expect(s).toContain(':if ($2 >= 7) do={ :set svcs [/ip service find where dynamic=no] }');
      expect(s).toContain(':foreach i in=$svcs do={ :if ([:tostr [/ip service get $i certificate]] = $n)');
    }
  });

  it('CHR-015 stays: nil expiry falls back to a positive expires-after', () => {
    expect(setup()).toContain(':if ($exp = "unknown" || $exp = "") do={');
  });
});

describe('CHR-018: CoA only from the RADIUS server', () => {
  const s = (coaIps: string[] = []) => tls({ reportUrl: 'https://x/r', radiusIp: '192.168.1.44', coaIps });

  it('no CoA-only RADIUS entries: only the primary (and fallback) are added', () => {
    const x = s(['192.168.1.44']);
    expect(x.match(/\/radius add /g)).toHaveLength(2);
    expect(x).not.toContain('service=""');
    expect(x).not.toContain('comment="$tag coa');
  });

  it('CoA defaults to the RADIUS address; any other source stops the script before any change', () => {
    const x = s();
    expect(x).toContain(':if ([:len $coaIps] = 0) do={ :set coaIps [:toarray $radiusIp] }');
    expect(x).toContain(
      ':if ($ip != $radiusIp) do={ :put "isp-radius: CoA from $ip is not supported: the router answers CoA only from its RADIUS server ($radiusIp). Send CoA from $radiusIp; nothing changed"; :error',
    );
    const check = x.indexOf(':if ($ip != $radiusIp) do={');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(x.indexOf(':local oldRadius'));
  });

  it('re-runs remove CoA-only entries of earlier versions (they carry the isp-radius comment), add-before-remove', () => {
    const x = s();
    expect(x).toContain(':local oldRadius [/radius find where comment~$tag]');
    expect(x.indexOf(':if ([:len $drop] > 0) do={ /radius remove $drop }')).toBeGreaterThan(
      x.indexOf(':local p [/radius add address=$radiusIp'),
    );
    // a leftover (e.g. the RADIUS section failed and kept the old entries) is reported, critical
    expect(x).toContain(':if ([:len [/radius find where comment~"$tag coa"]] > 0) do={');
    expect(x).toContain(':set errors ($errors . "final-coa-leftover,")');
    expect(renderRemoveScript()).toContain('/radius remove [find where comment~$tag]');
  });

  it('the firewall still lets CoA in only from the RADIUS address (and the migration fallback)', () => {
    const x = s();
    expect(x).toContain(
      ':foreach ip in=$coaIps do={\n    :set newFilter ($newFilter, [/ip firewall filter add chain=input protocol=udp dst-port=3799 src-address=$ip action=accept',
    );
  });
});

describe('pay-page NAT rule', () => {
  it('the server’s address goes into the list before the names, which may resolve to it', () => {
    // RouterOS refuses an address that is already there through a name ("already have such entry").
    expect(PAY_SECTION).toContain(':local want ($appIp, $payDomains)');
    expect(PAY_SECTION).toContain(
      ':if ([:len [/ip firewall address-list find where list=isp-pay-allow address=$d]] = 0) do={',
    );
  });

  it('is placed above the first rule that is not dynamic, by its ID, before the old one goes', () => {
    const s = renderSetupScript(MANUAL_DEFAULTS);
    const at = s.indexOf(':local oldNat');
    const block = s.slice(at, s.indexOf('/ip firewall nat remove $oldNat', at));
    // A console number (place-before=0) can point to a rule that is gone: the repeat setup then fails.
    expect(code(s)).not.toMatch(/place-before|destination=\d/);
    const steps = [
      ':local first [/ip firewall nat find where dynamic=no]',
      ':local newNat [/ip firewall nat add chain=dstnat src-address-list=expired',
      ':if ([:len $first] > 0) do={ /ip firewall nat move numbers=$newNat destination=[:pick $first 0] }',
    ].map((x) => block.indexOf(x));
    expect(steps).not.toContain(-1);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    expect(block.match(/nat add /g)).toHaveLength(1);
  });
});

describe('CHR-019: firewall rule order', () => {
  type Rule = { id: string; comment: string; dynamic?: boolean };
  /**
   * Model of the generated firewall section on a RouterOS filter list: `add` appends, `move numbers=X destination=Y`
   * puts X just above Y, `remove $oldFilter` drops the previous managed rules. The adds (one per line, loops taken
   * once with the sample addresses), the anchor rule and the move loop are read from the script text.
   */
  const run = (script: string, initial: Rule[], coaIps: string[], fallback: boolean, strict: boolean) => {
    const block = script.slice(
      script.indexOf(':local oldFilter'),
      script.indexOf('/ip firewall filter remove $oldFilter'),
    );
    expect(block).toContain(
      ':local f [/ip firewall filter find where dynamic=no]; :if ([:len $f] > 0) do={ :set anchor [:pick $f 0] }',
    );
    expect(block).toContain(
      ':foreach r in=$newFilter do={ /ip firewall filter move numbers=$r destination=$anchor }',
    );
    expect(code(block)).not.toMatch(/place-before/);
    const list = [...initial];
    const old = list.filter((r) => r.comment.startsWith('isp-radius')).map((r) => r.id);
    const anchor = list.find((r) => !r.dynamic)?.id ?? '';
    const added: Rule[] = [];
    let n = 0;
    for (const line of block.split('\n')) {
      const m = /\/ip firewall filter add .*comment="\$tag: ([^"]+)"/.exec(line);
      if (!m) continue;
      const c = m[1]!.replace('$mark', '');
      const times = c === 'CoA from app server' ? coaIps.length : c.startsWith('$svc') ? 2 : 1;
      if (c.includes('fallback') && !fallback) continue;
      if (c.startsWith('expired') && !strict) continue;
      for (let i = 0; i < times; i++) added.push({ id: `*n${n++}`, comment: `isp-radius: ${c}` });
    }
    list.push(...added);
    if (anchor)
      for (const r of added) {
        list.splice(list.indexOf(r), 1);
        list.splice(
          list.findIndex((x) => x.id === anchor),
          0,
          r,
        );
      }
    return list.filter((r) => !old.includes(r.id)).map((r) => r.comment);
  };
  const script = () =>
    renderSetupScript({
      ...MANUAL_DEFAULTS,
      coaIps: ['192.168.1.44'],
      radiusIp: '192.168.1.44',
      strictExpired: true,
    });
  const managed = (l: string[]) => l.filter((c) => c.startsWith('isp-radius'));
  const expectOrder = (l: string[]) => {
    const i = (c: string) => l.indexOf(`isp-radius: ${c}`);
    expect(i('CoA from app server')).toBeGreaterThanOrEqual(0);
    expect(i('CoA from app server')).toBeLessThan(i('CoA from others'));
    expect(i('CoA from fallback (migration)')).toBeLessThan(i('CoA from others'));
    expect(i('expired DNS udp')).toBeLessThan(i('expired DNS tcp'));
    expect(i('expired DNS tcp')).toBeLessThan(i('expired pay'));
    expect(i('expired pay')).toBeLessThan(i('expired est'));
    expect(i('expired est')).toBeLessThan(i('expired block'));
  };

  it('empty filter list: rules appended in their final order', () => {
    const l = run(script(), [], ['192.168.1.44'], true, true);
    expectOrder(l);
    expect(l).toHaveLength(managed(l).length);
  });

  it('managed rules only (re-run): new rules in order, old ones gone', () => {
    const before: Rule[] = [
      { id: '*1', comment: 'isp-radius: CoA from others' },
      { id: '*2', comment: 'isp-radius: CoA from app server' },
      { id: '*3', comment: 'isp-radius: expired block' },
    ];
    const l = run(script(), before, ['192.168.1.44'], false, true);
    expectOrder(l);
    expect(l.filter((c) => c === 'isp-radius: CoA from others')).toHaveLength(1);
  });

  it('operator rules (and a dynamic rule): managed rules on top in order, operator rules keep their order', () => {
    const before: Rule[] = [
      { id: '*0', comment: 'special dummy rule to show fasttrack counters', dynamic: true },
      { id: '*a', comment: 'op: accept established' },
      { id: '*b', comment: 'op: drop invalid' },
      { id: '*c', comment: 'isp-radius: CoA from others' },
      { id: '*d', comment: 'op: drop all input' },
    ];
    const l = run(script(), before, ['192.168.1.44'], true, true);
    expectOrder(l);
    // the lab's failure: drop above allow
    expect(l.indexOf('isp-radius: CoA from app server')).toBeLessThan(
      l.indexOf('isp-radius: CoA from others'),
    );
    // every managed rule above the first operator rule; operator order unchanged; dynamic rule untouched at the top
    expect(l[0]).toBe('special dummy rule to show fasttrack counters');
    const firstOp = l.indexOf('op: accept established');
    expect(Math.max(...managed(l).map((c) => l.indexOf(c)))).toBeLessThan(firstOp);
    expect(l.filter((c) => c.startsWith('op:'))).toEqual([
      'op: accept established',
      'op: drop invalid',
      'op: drop all input',
    ]);
  });

  it('rollback stays: on any error the new rules go and the old ones stay', () => {
    expect(script()).toContain(
      ':foreach i in=[/ip firewall filter find where comment~$tag] do={ :if ([:typeof [:find $oldFilter $i]] = "nil") do={ /ip firewall filter remove $i } }',
    );
  });
});

describe('CHR-020: re-runs keep working RADIUS settings', () => {
  const x = () =>
    tls({ reportUrl: 'https://x/r', fallbackIp: '198.51.100.20', fallbackSecret: 'Old-Secret-1' });

  it('a matching isp-radius entry is kept: every setting compared, exactly one per role, read errors = not matching', () => {
    const s = x();
    const fn = s.slice(s.indexOf(':local sameRadius do={'), s.indexOf(':local keepP'));
    for (const c of [
      '[/radius find where comment~"isp-radius $1"]',
      '[:tostr [/radius get $r address]] = $2',
      '[/radius get $r secret] = $3',
      '[/radius get $r authentication-port] = $4',
      '[/radius get $r accounting-port] = $5',
      '[:tostr [/radius get $r service]] = [:tostr [:toarray $6]]',
      '[/radius get $r timeout] = 1s',
      '![/radius get $r disabled]',
      ':if ($src != $7) do={ :set ok false }',
      ':if ([:tostr [/radius get $r require-message-auth]] != "yes-for-request-resp") do={ :set ok false }',
      '} on-error={}',
      ':if ($n != 1) do={ :return "" }',
    ])
      expect(fn, c).toContain(c);
    // the secret is compared, never printed
    expect(fn).not.toContain(':put');
  });

  it('kept entries get no add, no set and no remove; others go only after the new ones are in', () => {
    const s = x();
    expect(s).toContain(
      ':local keepP [$sameRadius "primary" $radiusIp $radiusSecret $authPort $acctPort $services $srcAddress $wantMsgAuth]',
    );
    // the fallback is kept only behind a kept primary (the order of the entries matters)
    expect(s).toContain(':if ($fallbackIp != "" && $keepP != "") do={ :set keepF [$sameRadius "fallback"');
    expect(s).toContain(':if ($keepP = "") do={\n    :local p [/radius add address=$radiusIp');
    expect(s).toContain(
      ':if ($fallbackIp != "" && $keepF = "") do={\n    :local f [/radius add address=$fallbackIp',
    );
    // require-message-auth only on new entries
    expect(s).toContain(':if ($wantMsgAuth && [:len $added] > 0) do={');
    expect(s).toContain(
      ':foreach r in=$oldRadius do={ :if ($r != $keepP && $r != $keepF) do={ :set drop ($drop, $r) } }',
    );
    const i = (t: string) => s.indexOf(t);
    expect(i(':if ([:len $drop] > 0) do={ /radius remove $drop }')).toBeGreaterThan(
      i(':local f [/radius add address=$fallbackIp'),
    );
    // rollback removes only new entries (kept ones are in oldRadius)
    expect(s).toContain(
      ':foreach i in=[/radius find where comment~$tag] do={ :if ([:typeof [:find $oldRadius $i]] = "nil") do={ /radius remove $i } }',
    );
  });

  it('hotspot / dhcp that our entry for this server already serves are kept without a tick', () => {
    const s = x();
    const i = (t: string) => {
      expect(s).toContain(t);
      return s.indexOf(t);
    };
    const read = i(
      ':foreach r in=[/radius find where comment~$tag address=[:toip $radiusIp]] do={ :set served ($served . [:tostr [/radius get $r service]]) }',
    );
    const hotspot = i(
      ':if ([:len $hotspotProfiles] > 0 || [:typeof [:find $served "hotspot"]] != "nil") do={ :set services "$services,hotspot" }',
    );
    const dhcp = i(
      ':if ([:len $dhcpServers] > 0 || [:typeof [:find $served "dhcp"]] != "nil") do={ :set services "$services,dhcp" }',
    );
    // RouterOS lists them as ppp, hotspot, dhcp: another order would never match, and every run would replace the entry
    expect(read).toBeLessThan(hotspot);
    expect(hotspot).toBeLessThan(dhcp);
    expect(dhcp).toBeLessThan(i(':local keepP'));
    // only the ticked names are ever switched
    expect(s).toContain(':local hotspotProfiles [:toarray ""]');
    expect(s).toContain(':local dhcpServers [:toarray ""]');
    expect(s.match(/hotspot profile set/g)).toHaveLength(1);
    expect(s.match(/dhcp-server set/g)).toHaveLength(1);
  });

  it('PPP AAA and RADIUS incoming are written only when they differ; the readback still runs', () => {
    const s = x();
    expect(s).toContain(
      ':if (![/ppp aaa get use-radius] || ![/ppp aaa get accounting] || ($iu0 != "00:05:00" && $iu0 != "5m")) do={\n    /ppp aaa set use-radius=yes accounting=yes interim-update=5m\n  }',
    );
    expect(s.indexOf(':local ur [/ppp aaa get use-radius]')).toBeGreaterThan(
      s.indexOf('/ppp aaa set use-radius=yes'),
    );
    expect(s).toContain(
      ':if (![/radius incoming get accept] || [/radius incoming get port] != 3799) do={ /radius incoming set accept=yes port=3799 }',
    );
    expect(s.match(/\/ppp aaa set /g)).toHaveLength(1);
  });

  it('this attempt’s mark is also on the CoA firewall rule (evidence when RADIUS entries are kept)', () => {
    expect(x()).toContain('comment="$tag: CoA from app server$mark"');
  });
});
