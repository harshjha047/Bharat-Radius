import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { linkWarnings } from '../setup-state.js';
import {
  importCommand,
  LEFTOVER_CLEANUP,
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

  it('managed API user keeps exactly api,read,test', () => {
    const s = tls({ apiUser: 'isp-radius-api', apiPassword: 'x' });
    expect(s.match(/policy=[\w,]+/g)).toEqual(['policy=api,read,test', 'policy=api,read,test']);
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

describe('CHR-018: CoA senders other than the RADIUS server', () => {
  const s = () =>
    tls({
      reportUrl: 'https://x/r',
      radiusIp: '192.168.1.44',
      coaIps: ['192.168.1.44', '192.168.77.1', '192.168.77.1', '198.51.100.20'],
      fallbackIp: '198.51.100.20',
      fallbackSecret: 'Old-Secret-1',
    });

  it('deduplicates: the primary and fallback addresses already have an entry', () => {
    expect(s()).toContain(
      ':if ($ip != $radiusIp && $ip != $fallbackIp && [:typeof [:find $coaSenders $ip]] = "nil") do={ :set coaSenders ($coaSenders, $ip) }',
    );
  });

  it('registers each sender with this router’s secret and no service (never an authentication or accounting server)', () => {
    const x = s();
    expect(x).toContain(
      ':local c [/radius add address=$ip secret=$radiusSecret service="" timeout=1s comment="$tag coa$mark"]',
    );
    // no other entry for a CoA sender, and never a fallback to service=ppp for it
    expect(x.match(/\/radius add /g)).toHaveLength(3);
    const coa = code(
      x.slice(
        x.indexOf('# CoA senders: an entry without services'),
        x.indexOf(':if ($coaFail) do={\n    :foreach r'),
      ),
    );
    expect(coa.length).toBeGreaterThan(200);
    expect(coa).not.toMatch(/service=\$services|service=ppp/);
  });

  it('add-before-remove: senders are added inside the RADIUS section, before the old entries go', () => {
    const x = s();
    const i = (t: string) => x.indexOf(t);
    expect(i(':local c [/radius add address=$ip')).toBeGreaterThan(
      i(':local p [/radius add address=$radiusIp'),
    );
    expect(i(':local c [/radius add address=$ip')).toBeLessThan(i('    /radius remove $oldRadius'));
    // the whole section's rollback removes new isp-radius entries, CoA ones included
    expect(x).toContain(
      ':foreach i in=[/radius find where comment~$tag] do={ :if ([:typeof [:find $oldRadius $i]] = "nil") do={ /radius remove $i } }',
    );
  });

  it('a CoA failure keeps the previous CoA entries and the new authentication servers, and is critical', () => {
    const x = s();
    expect(x).toContain(':foreach c in=$coaAdded do={ :do { /radius remove $c } on-error={} }');
    expect(x).toContain(
      ':foreach r in=$oldRadius do={ :if ([:typeof [:find $oldCoa $r]] = "nil") do={ /radius remove $r } }',
    );
    expect(x).toContain(':set errors ($errors . "coa-sender,")');
  });

  it('an operator’s entry for the address is left alone and reported; a fallback with another secret is refused', () => {
    const x = s();
    expect(x).toContain(':foreach r in=[/radius find where address=[:toip $ip]] do={');
    expect(x).toContain(
      ':if ([:typeof [:find [:tostr [/radius get $r comment]] $tag]] = "nil") do={ :set op true }',
    );
    expect(x).toContain(':if ($coaOperator) do={ :set errors ($errors . "coa-operator,") }');
    expect(x).toContain(
      ':foreach ip in=$coaIps do={ :if ($fallbackIp != "" && $ip = $fallbackIp && $fallbackSecret != $radiusSecret) do={ :set coaOverlap true } }',
    );
  });

  it('final readback checks every sender; the remove script removes only owned entries', () => {
    expect(s()).toContain(':set errors ($errors . "final-coa-sender,")');
    const rm = renderRemoveScript();
    expect(rm).toContain('/radius remove [find where comment~$tag]');
    expect(code(rm).match(/\/radius remove/g)).toHaveLength(1);
  });

  it('no secret in any message', () => {
    for (const l of s()
      .split('\n')
      .filter((l) => l.includes(':put')))
      expect(l).not.toMatch(/\$(radiusSecret|fallbackSecret)\b/);
  });
});
