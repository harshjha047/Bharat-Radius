/**
 * RouterOS setup script (v6.49+ and v7). One template for both the panel-generated one-line install and the manual
 * `mikrotik/setup.rsc` (rendered with MANUAL_DEFAULTS; a unit test keeps that file in step).
 */

export interface SetupParams {
  /** Comment lines at the top (without "# "). */
  header: string[];
  radiusIp: string;
  radiusSecret: string;
  authPort: number;
  acctPort: number;
  srcAddress: string;
  fallbackIp: string;
  fallbackSecret: string;
  fallbackAuthPort: number;
  fallbackAcctPort: number;
  hotspotProfiles: string[];
  dhcpServers: string[];
  appIp: string;
  payPort: number;
  apiIps: string[];
  /** Addresses CoA / Disconnect may come from (every outbound address of the app server); [] = appIp. */
  coaIps: string[];
  /** api-ssl for the panel: give it a self-signed certificate if it has none, turn it on if off (apiIps only). */
  apiTls: boolean;
  /** Turn on a disabled plain (unencrypted) api service for apiIps. Explicit opt-in. */
  enablePlainApi: boolean;
  /** RouterOS user the panel logs in with ("" = do not create one). */
  apiUser: string;
  apiPassword: string;
  strictExpired: boolean;
  payDomains: string[];
  /** Where the script reports what it found ("" = no report). */
  reportUrl: string;
}

export const PAY_GATEWAY_DOMAINS = [
  'api.razorpay.com',
  'checkout.razorpay.com',
  'cdn.razorpay.com',
  'lumberjack.razorpay.com',
  'api.cashfree.com',
  'sdk.cashfree.com',
  'payments.cashfree.com',
];

export const API_USER = 'isp-radius-api';
export const SETUP_FILE = 'isp-radius-setup.rsc';

export const MANUAL_DEFAULTS: SetupParams = {
  header: [
    'isp-platform MikroTik setup — RouterOS v6.49+ and v7.x',
    'Idempotent: everything it creates is tagged "isp-radius" and replaced on re-run. Rollback: /import remove.rsc',
    'Easiest: Routers → Set up in the panel gives a one-line install with every value filled in.',
    'By hand: edit the values below, upload the file, then:  /import file-name=setup.rsc',
    'Existing PPPoE server, profiles and IP pools are not touched (Framed-Pool names must match /ip pool names).',
    'Hotspot and Static IP (IPoE / DHCP by MAC) customers: set hotspotProfiles / dhcpServers below.',
  ],
  radiusIp: '154.49.142.251',
  radiusSecret: 'CHANGE_ME_router_secret',
  authPort: 1812,
  acctPort: 1813,
  srcAddress: '',
  fallbackIp: '',
  fallbackSecret: '',
  fallbackAuthPort: 1812,
  fallbackAcctPort: 1813,
  hotspotProfiles: [],
  dhcpServers: [],
  appIp: '154.49.142.251',
  payPort: 8089,
  apiIps: [],
  coaIps: [],
  apiTls: false,
  enablePlainApi: false,
  apiUser: '',
  apiPassword: '',
  strictExpired: false,
  payDomains: [...PAY_GATEWAY_DOMAINS, 'bharatradius.com', 'new.bharatradius.com'],
  reportUrl: '',
};

/** RouterOS double-quoted string. */
export function rosString(s: string): string {
  return `"${s.replace(/[\\"$]/g, (c) => `\\${c}`).replace(/[\r\n\t]/g, ' ')}"`;
}

/** RouterOS array literal: {"a";"b"} ({} when empty). */
export function rosList(items: readonly string[]): string {
  return `{${items.map(rosString).join(';')}}`;
}

/** RouterOS "\\XX" escapes for the control characters JSON forbids (0x01-0x1F, 0x7F). */
const CTRL =
  Array.from({ length: 31 }, (_, i) => `\\${(i + 1).toString(16).toUpperCase().padStart(2, '0')}`).join('') +
  '\\7F';

/** Removes entries tagged in this run (not in the `old` id list): a failed section leaves the previous config. */
const undoNew = (path: string, old: string) =>
  `:foreach i in=[${path} find where comment~$tag] do={ :if ([:typeof [:find $${old} $i]] = "nil") do={ ${path} remove $i } }`;

/** JSON array of names into local `v`, from `find` over `path`, reading property `prop` of each. */
const jsonNames = (v: string, path: string, prop: string, where = '') =>
  [
    `:local ${v} ""`,
    `:do { :foreach i in=[${path} find${where ? ` where ${where}` : ''}] do={`,
    `  :if ($${v} != "") do={ :set ${v} ($${v} . ",") }`,
    `  :set ${v} ($${v} . "\\"" . [$esc [${path} get $i ${prop}] $ctrl] . "\\"")`,
    `} } on-error={}`,
  ]
    .map((l) => `  ${l}`)
    .join('\n');

export function renderSetupScript(p: SetupParams): string {
  return `${p.header.map((l) => `# ${l}`).join('\n')}
{
:local radiusIp ${rosString(p.radiusIp)}
:local radiusSecret ${rosString(p.radiusSecret)}
# production 1812/1813, staging 11812/11813
:local authPort ${p.authPort}
:local acctPort ${p.acctPort}
# Source IP for RADIUS packets: the router IP registered in the panel. Left to routing when it is not an address
# on this router (router behind NAT).
:local srcAddress ${rosString(p.srcAddress)}
# BharatRadius as fallback during migration ("" = none)
:local fallbackIp ${rosString(p.fallbackIp)}
:local fallbackSecret ${rosString(p.fallbackSecret)}
:local fallbackAuthPort ${p.fallbackAuthPort}
:local fallbackAcctPort ${p.fallbackAcctPort}
# Hotspot customers: /ip hotspot profile names to switch to RADIUS, e.g. {"hsprof1"} ({} = none)
:local hotspotProfiles ${rosList(p.hotspotProfiles)}
# Static IP customers: /ip dhcp-server names that ask RADIUS by client MAC, e.g. {"dhcp-static"} ({} = none).
# Only MACs registered as Static IP subscribers get a lease (their static IP); add a /ip dhcp-server network for it.
:local dhcpServers ${rosList(p.dhcpServers)}
# App server: walled-garden page on HTTP port payPort (staging: the RADIUS VPS)
:local appIp ${rosString(p.appIp)}
:local payPort ${p.payPort}
# Addresses CoA / Disconnect come from: every outbound address of the app server ({} = appIp only)
:local coaIps ${rosList(p.coaIps)}
# IPs the panel connects to the router API from (Routers page shows them; br-prod: {"43.227.186.101";"151.158.118.179"}).
# Added to /ip service api and api-ssl "address" (existing entries kept) and allowed in the firewall. {} = leave the API alone.
:local apiIps ${rosList(p.apiIps)}
# true = encrypted API for the panel: api-ssl gets a self-signed certificate if it has none and is turned on if off
:local apiTls ${p.apiTls}
# true = turn on a disabled plain (unencrypted) api service, reachable from apiIps only
:local enablePlainApi ${p.enablePlainApi}
# Read-only RouterOS user for the panel's live graphs (policies api, read, test; "" = do not create one)
:local apiUser ${rosString(p.apiUser)}
:local apiPassword ${rosString(p.apiPassword)}
# true = expired users reach only DNS, the pay page and payment gateways; false = web traffic redirected, rest at slow speed
:local strictExpired ${p.strictExpired}
:local payDomains ${rosList(p.payDomains)}
# The panel's one-time report link ("" = none)
:local reportUrl ${rosString(p.reportUrl)}

:local tag "isp-radius"
# ---- Check every address before changing anything (an :error here stops the import with the router untouched)
:if ([:typeof [:toip $radiusIp]] != "ip") do={ :error "isp-radius: radiusIp $radiusIp is not an IPv4 address; nothing changed" }
:if ([:typeof [:toip $appIp]] != "ip") do={ :error "isp-radius: appIp $appIp is not an IPv4 address; nothing changed" }
:if ($fallbackIp != "" && [:typeof [:toip $fallbackIp]] != "ip") do={ :error "isp-radius: fallbackIp is not an IPv4 address; nothing changed" }
:foreach ip in=($apiIps, $coaIps) do={
  :if ([:typeof [:toip $ip]] != "ip") do={ :error "isp-radius: $ip is not an IPv4 address; nothing changed" }
}
:if ([:len $coaIps] = 0) do={ :set coaIps [:toarray $appIp] }

:local errors ""
:local ver [/system resource get version]
:local major [:tonum [:pick $ver 0 [:find $ver "."]]]
:local rest [:pick $ver ([:find $ver "."] + 1) [:len $ver]]
:local minor [:tonum [:pick $rest 0 [:find $rest "."]]]
:if ([:typeof $minor] = "nil") do={ :set minor [:tonum [:pick $rest 0 [:find $rest " "]]] }
:put "RouterOS $ver"

# ---- Source address: only when it is an address on this router
:local natted false
:if ($srcAddress != "") do={
  :local onRouter false
  :foreach a in=[/ip address find] do={
    :local x [/ip address get $a address]
    :if ([:pick $x 0 [:find $x "/"]] = $srcAddress) do={ :set onRouter true }
  }
  :if (!$onRouter) do={
    :put "$srcAddress is not an address on this router (behind NAT?): RADIUS source left to routing"
    :set srcAddress ""
    :set natted true
  }
}

# ---- RADIUS servers (primary first; fallback answers only when primary times out).
# New entries are added before the previous ones are removed; on any error the new ones go and the old ones stay.
:local services "ppp"
:if ([:len $hotspotProfiles] > 0) do={ :set services "$services,hotspot" }
:if ([:len $dhcpServers] > 0) do={ :set services "$services,dhcp" }
:local oldRadius [/radius find where comment~$tag]
:do {
  :local p [/radius add address=$radiusIp secret=$radiusSecret service=$services authentication-port=$authPort accounting-port=$acctPort timeout=1s comment="$tag primary"]
  :local added [:toarray ""]
  :set added ($added, $p)
  :if ($srcAddress != "") do={ /radius set $p src-address=$srcAddress }
  :if ($fallbackIp != "") do={
    :local f [/radius add address=$fallbackIp secret=$fallbackSecret service=$services authentication-port=$fallbackAuthPort accounting-port=$fallbackAcctPort timeout=1s comment="$tag fallback (BharatRadius)"]
    :set added ($added, $f)
    :if ($srcAddress != "") do={ /radius set $f src-address=$srcAddress }
  }
  # Blast-RADIUS (CVE-2024-3596): RouterOS 7.15+ can require Message-Authenticator; our server always sends it.
  :if (($major > 7) || ($major = 7 && $minor >= 15)) do={
    :do { /radius set $added require-message-auth=yes-for-request-resp } on-error={ :put "require-message-auth not supported on this build" }
  }
  /radius remove $oldRadius
} on-error={
  ${undoNew('/radius', 'oldRadius')}
  :set errors ($errors . "radius,")
  :put "isp-radius: RADIUS servers FAILED - the previous entries are kept"
}

# ---- PPP AAA and accounting every 5 minutes
:do { /ppp aaa set use-radius=yes accounting=yes interim-update=5m } on-error={ :set errors ($errors . "ppp-aaa,") }

# ---- Hotspot: login page checks RADIUS; accounting every 5 minutes. Login method (http-chap/pap) is left as is.
:foreach h in=$hotspotProfiles do={
  :do {
    :local hp [/ip hotspot profile find where name=$h]
    :if ([:len $hp] = 0) do={ :put "hotspot profile $h not found - skipped" } else={
      /ip hotspot profile set $hp use-radius=yes radius-accounting=yes radius-interim-update=5m
      :put "hotspot profile $h -> RADIUS"
    }
  } on-error={ :set errors ($errors . "hotspot,") }
}

# ---- Static IP / IPoE: DHCP server authorises each client MAC; RADIUS gives the static IP, speed and lease time
# (Session-Timeout, at most 1 h, so suspend / expiry apply at the next renewal). v7 also sends accounting.
:foreach d in=$dhcpServers do={
  :do {
    :local ds [/ip dhcp-server find where name=$d]
    :if ([:len $ds] = 0) do={ :put "dhcp-server $d not found - skipped" } else={
      :if ($major >= 7) do={
        :do { /ip dhcp-server set $ds use-radius=accounting } on-error={ /ip dhcp-server set $ds use-radius=yes }
      } else={
        /ip dhcp-server set $ds use-radius=yes
      }
      :put "dhcp-server $d -> RADIUS (by MAC)"
    }
  } on-error={ :set errors ($errors . "dhcp,") }
}

# ---- CoA / Disconnect: listen on 3799
:do { /radius incoming set accept=yes port=3799 } on-error={ :set errors ($errors . "coa,") }

# ---- Router API service: allow the panel's IPs; optionally encrypt (api-ssl) or turn on plain api
:local apiEnabledByScript false
:if ([:len $apiIps] > 0) do={
  :local apiAllow [:toarray ""]
  :foreach ip in=$apiIps do={ :set apiAllow ($apiAllow, "$ip/32") }
  :if ($apiTls) do={
    :do {
      :local ssl [/ip service find name="api-ssl"]
      :local cert [:tostr [/ip service get $ssl certificate]]
      :if ($cert = "" || $cert = "none") do={
        # The operator's own certificate is never replaced.
        :if ([:len [/certificate find where name="isp-radius-api"]] = 0) do={
          /certificate add name="isp-radius-api" common-name="isp-radius-api" days-valid=3650 key-usage=tls-server
          /certificate sign "isp-radius-api"
        }
        /ip service set $ssl certificate="isp-radius-api"
      }
      # A service that was off had no users: turning it on for the panel only changes nothing else.
      :if ([/ip service get $ssl disabled]) do={
        /ip service set $ssl address=$apiAllow disabled=no
        :set apiEnabledByScript true
        :put "api-ssl turned on, reachable from the panel only"
      }
    } on-error={ :set errors ($errors . "api-tls,"); :put "isp-radius: api-ssl certificate / service FAILED" }
  }
  :if ($enablePlainApi) do={
    :do {
      :if ([/ip service get [find name="api"] disabled]) do={
        /ip service set [find name="api"] address=$apiAllow disabled=no
        :set apiEnabledByScript true
        :put "plain api turned on (unencrypted), reachable from the panel only"
      }
    } on-error={ :set errors ($errors . "api-plain,") }
  }
  :do {
    :foreach svc in={"api";"api-ssl"} do={
      :local cur [/ip service get [find name=$svc] address]
      :if ([:typeof $cur] = "str") do={ :set cur [:toarray $cur] }
      # empty = open to every address: restricting it is left to the operator
      :if ([:len $cur] > 0) do={
        :foreach ip in=$apiIps do={
          :if ([:typeof [:find $cur "$ip/32"]] = "nil") do={ :set cur ($cur, "$ip/32") }
        }
        /ip service set [find name=$svc] address=$cur
      }
    }
  } on-error={ :set errors ($errors . "api-allow,") }
}

# ---- Firewall: CoA only from the app server, API from the panel, strict walled garden.
# Previous isp-radius rules stay until the new ones are in; on any error the new ones are removed instead.
:local oldFilter [/ip firewall filter find where comment~$tag]
:local hasFilter ([:len [/ip firewall filter find]] > [:len $oldFilter])
:do {
  :if ($hasFilter) do={
    /ip firewall filter add chain=input protocol=udp dst-port=3799 action=drop comment="$tag: CoA from others" place-before=0
    :foreach ip in=$coaIps do={
      /ip firewall filter add chain=input protocol=udp dst-port=3799 src-address=$ip action=accept comment="$tag: CoA from app server" place-before=0
    }
    :if ($fallbackIp != "") do={
      /ip firewall filter add chain=input protocol=udp dst-port=3799 src-address=$fallbackIp action=accept comment="$tag: CoA from fallback (migration)" place-before=0
    }
  } else={
    :foreach ip in=$coaIps do={
      /ip firewall filter add chain=input protocol=udp dst-port=3799 src-address=$ip action=accept comment="$tag: CoA from app server"
    }
    # During migration the old RADIUS (fallback) still sends its own kicks and speed changes.
    :if ($fallbackIp != "") do={
      /ip firewall filter add chain=input protocol=udp dst-port=3799 src-address=$fallbackIp action=accept comment="$tag: CoA from fallback (migration)"
    }
    /ip firewall filter add chain=input protocol=udp dst-port=3799 action=drop comment="$tag: CoA from others"
  }
  :foreach svc in={"api";"api-ssl"} do={
    :if (![/ip service get [find name=$svc] disabled]) do={
      :local port [/ip service get [find name=$svc] port]
      :foreach ip in=$apiIps do={
        :if ($hasFilter) do={
          /ip firewall filter add chain=input protocol=tcp dst-port=$port src-address=$ip action=accept comment="$tag: $svc from panel" place-before=0
        } else={
          /ip firewall filter add chain=input protocol=tcp dst-port=$port src-address=$ip action=accept comment="$tag: $svc from panel"
        }
      }
    }
  }
  :if ($strictExpired) do={
    # Added bottom-up with place-before=0 so the final order is: DNS, pay, established, reject.
    /ip firewall filter add chain=forward src-address-list=expired action=reject reject-with=icmp-admin-prohibited comment="$tag: expired block" place-before=0
    /ip firewall filter add chain=forward src-address-list=expired connection-state=established,related action=accept comment="$tag: expired est" place-before=0
    /ip firewall filter add chain=forward src-address-list=expired dst-address-list=isp-pay-allow action=accept comment="$tag: expired pay" place-before=0
    /ip firewall filter add chain=forward src-address-list=expired protocol=tcp dst-port=53 action=accept comment="$tag: expired DNS tcp" place-before=0
    /ip firewall filter add chain=forward src-address-list=expired protocol=udp dst-port=53 action=accept comment="$tag: expired DNS udp" place-before=0
  }
  /ip firewall filter remove $oldFilter
} on-error={
  ${undoNew('/ip firewall filter', 'oldFilter')}
  :set errors ($errors . "firewall,")
  :put "isp-radius: firewall rules FAILED - the previous rules are kept"
}

# ---- Read-only API user for the panel (updated in place when it exists)
:if ($apiUser != "") do={
  :do {
    :local apiGroup "isp-radius-api"
    :if ([:len [/user group find where name=$apiGroup]] = 0) do={
      /user group add name=$apiGroup policy=api,read,test comment=$tag
    } else={
      /user group set [find where name=$apiGroup] policy=api,read,test
    }
    :if ([:len [/user find where name=$apiUser]] = 0) do={
      /user add name=$apiUser group=$apiGroup password=$apiPassword comment=$tag
    } else={
      /user set [find where name=$apiUser] group=$apiGroup password=$apiPassword
    }
    :if ([:len $apiIps] > 0) do={
      :local userAllow [:toarray ""]
      :foreach ip in=$apiIps do={ :set userAllow ($userAllow, "$ip/32") }
      /user set [find where name=$apiUser] address=$userAllow
    }
    :put "API user $apiUser ready (api, read, test)"
  } on-error={ :set errors ($errors . "api-user,"); :put "isp-radius: API user FAILED" }
}

# ---- Walled garden for expired users (RADIUS puts them in address list "expired"): missing entries are added,
# stale isp-radius entries removed; nothing is removed before its replacement exists.
:do {
  :local want ($payDomains, $appIp)
  :foreach d in=$want do={
    :if ([:len [/ip firewall address-list find where list=isp-pay-allow address=$d dynamic=no]] = 0) do={
      /ip firewall address-list add list=isp-pay-allow address=$d comment=$tag
    }
  }
  :foreach i in=[/ip firewall address-list find where comment~$tag dynamic=no] do={
    :if ([:typeof [:find $want [/ip firewall address-list get $i address]]] = "nil") do={ /ip firewall address-list remove $i }
  }
} on-error={ :set errors ($errors . "walled-garden,") }

:local oldNat [/ip firewall nat find where comment~$tag]
:local hasNat ([:len [/ip firewall nat find where chain=dstnat]] > [:len $oldNat])
:do {
  :if ($hasNat) do={
    /ip firewall nat add chain=dstnat src-address-list=expired protocol=tcp dst-port=80 dst-address-list=!isp-pay-allow action=dst-nat to-addresses=$appIp to-ports=$payPort comment="$tag: expired -> pay page" place-before=0
  } else={
    /ip firewall nat add chain=dstnat src-address-list=expired protocol=tcp dst-port=80 dst-address-list=!isp-pay-allow action=dst-nat to-addresses=$appIp to-ports=$payPort comment="$tag: expired -> pay page"
  }
  /ip firewall nat remove $oldNat
} on-error={
  ${undoNew('/ip firewall nat', 'oldNat')}
  :set errors ($errors . "nat,")
}

:if ($errors != "") do={ :put "isp-radius: finished WITH ERRORS in: $errors (previous config kept there; fix and re-run)" }

# ---- Report to the panel: version, API service, pools, hotspot profiles, DHCP servers, PPPoE and uplink ports
:if ($reportUrl != "") do={
  # Whatever fails here, the setup above is already done.
  :do {
  :local ctrl "${CTRL}"
  :local esc do={
    :local s [:tostr $1]
    :local o ""
    :if ([:len $s] > 0) do={
      :for i from=0 to=([:len $s] - 1) do={
        :local c [:pick $s $i]
        :if ($c = "\\"" || $c = "\\\\") do={ :set o ($o . "\\\\" . $c) } else={
          :if ([:typeof [:find $2 $c]] = "nil") do={ :set o ($o . $c) } else={ :set o ($o . " ") }
        }
      }
    }
    :return $o
  }
${jsonNames('jPools', '/ip pool', 'name')}
${jsonNames('jHotspot', '/ip hotspot profile', 'name')}
${jsonNames('jDhcp', '/ip dhcp-server', 'name')}
${jsonNames('jPppoe', '/interface pppoe-server server', 'interface')}
  :local up1 ""
  :local up1b 0
  :local up2 ""
  :local up2b 0
  :do {
    :foreach i in=[/interface find where running=yes dynamic=no] do={
      :local t [/interface get $i type]
      :if ($t = "ether" || $t = "vlan" || $t = "bond" || $t = "pppoe-out" || $t = "lte") do={
        :local b [/interface get $i rx-byte]
        :local n [/interface get $i name]
        :if ($b > $up1b) do={ :set up2 $up1; :set up2b $up1b; :set up1 $n; :set up1b $b } else={
          :if ($b > $up2b) do={ :set up2 $n; :set up2b $b }
        }
      }
    }
  } on-error={}
  :local jUp ""
  :if ($up1 != "") do={ :set jUp ("\\"" . [$esc $up1 $ctrl] . "\\"") }
  :if ($up2 != "") do={ :set jUp ($jUp . ",\\"" . [$esc $up2 $ctrl] . "\\"") }
  :local api [/ip service find name="api"]
  :local apiSsl [/ip service find name="api-ssl"]
  :local apiAddr [:tostr [/ip service get $api address]]
  :local sslCert [:tostr [/ip service get $apiSsl certificate]]
  :local json ("{\\"identity\\":\\"" . [$esc [/system identity get name] $ctrl] . "\\",\\"version\\":\\"" . [$esc $ver $ctrl] . "\\",\\"board\\":\\"" . [$esc [/system resource get board-name] $ctrl] . "\\"")
  :set json ($json . ",\\"apiPort\\":\\"" . [/ip service get $api port] . "\\",\\"apiDisabled\\":\\"" . [/ip service get $api disabled] . "\\",\\"apiOpenToAll\\":\\"" . ($apiAddr = "") . "\\"")
  :set json ($json . ",\\"apiSslPort\\":\\"" . [/ip service get $apiSsl port] . "\\",\\"apiSslDisabled\\":\\"" . [/ip service get $apiSsl disabled] . "\\",\\"apiSslCertificate\\":\\"" . ($sslCert != "" && $sslCert != "none") . "\\"")
  :set json ($json . ",\\"natted\\":\\"" . $natted . "\\",\\"apiEnabledByScript\\":\\"" . $apiEnabledByScript . "\\",\\"errors\\":\\"" . $errors . "\\"")
  :set json ($json . ",\\"pools\\":[" . $jPools . "],\\"hotspotProfiles\\":[" . $jHotspot . "],\\"dhcpServers\\":[" . $jDhcp . "],\\"pppoeInterfaces\\":[" . $jPppoe . "],\\"uplinks\\":[" . $jUp . "]}")
  :do {
    /tool fetch url=$reportUrl http-method=post http-header-field="Content-Type: application/json" http-data=$json output=none
    :put "isp-radius: reported to the panel"
  } on-error={ :put "isp-radius: could not report to the panel (the setup above is done; Re-test in the panel)" }
  } on-error={ :put "isp-radius: could not collect the report (the setup above is done)" }
}

:put "isp-radius: done. Check: /radius print detail ; /ppp aaa print ; /radius incoming print ; /ip service print detail ; /ip hotspot profile print ; /ip dhcp-server print"
}
`;
}

/** Rollback for either script; mikrotik/remove.rsc is this text (unit-tested). */
export function renderRemoveScript(): string {
  return `# Rollback for setup.rsc: removes everything tagged "isp-radius". PPP AAA and RADIUS incoming are left enabled
# (BharatRadius needs them too); disable by hand if required:  /ppp aaa set use-radius=no
# Hotspot profiles and DHCP servers switched to RADIUS are left as they are; revert by hand if required:
#   /ip hotspot profile set [find name=<p>] use-radius=no ;  /ip dhcp-server set [find name=<d>] use-radius=no
# Panel IPs added to /ip service api / api-ssl "address" (apiIps) stay; remove them there by hand if required.
{
:local tag "isp-radius"
/radius remove [find where comment~$tag]
/ip firewall filter remove [find where comment~$tag]
/ip firewall nat remove [find where comment~$tag]
/ip firewall address-list remove [find where comment~$tag]
# the panel's read-only API user
/user remove [find where name="${API_USER}"]
:do { /user group remove [find where name="${API_USER}"] } on-error={}
# api-ssl keeps working with the certificate until another one is set; remove it by hand if required:
#   /certificate remove [find name="isp-radius-api"]
# logging.rsc
/system logging remove [find where action="isp-archive"]
/system logging action remove [find where name="isp-archive"]
/ip firewall nat set [find where log-prefix="ISPNAT"] log=no log-prefix=""
:put "isp-radius entries removed"
}
`;
}

/**
 * What the panel shows: verified HTTPS fetch (the file holds the RADIUS secret), import, and delete even when the
 * import fails. A router without the panel's CA in its trust store refuses the fetch: use the file upload instead.
 */
export function oneLineCommand(url: string): string {
  return `/tool fetch url="${url}" check-certificate=yes-without-crl dst-path=${SETUP_FILE}; :delay 2s; :do { /import file-name=${SETUP_FILE} } on-error={ :put "isp-radius: setup failed, see above" }; /file remove ${SETUP_FILE}`;
}
