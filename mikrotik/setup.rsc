# isp-platform MikroTik setup — RouterOS v6.49+ and v7.x
# Idempotent: everything it creates is tagged "isp-radius" and replaced on re-run. Rollback: /import remove.rsc
# Easiest: Routers → Set up in the panel gives a one-line install with every value filled in.
# By hand: edit the values below, upload the file, then:  /import file-name=setup.rsc
# Existing PPPoE server, profiles and IP pools are not touched (Framed-Pool names must match /ip pool names).
# Hotspot and Static IP (IPoE / DHCP by MAC) customers: set hotspotProfiles / dhcpServers below.
{
:local radiusIp "154.49.142.251"
:local radiusSecret "CHANGE_ME_router_secret"
# production 1812/1813, staging 11812/11813
:local authPort 1812
:local acctPort 1813
# Source IP for RADIUS packets: the router IP registered in the panel. Left to routing when it is not an address
# on this router (router behind NAT).
:local srcAddress ""
# BharatRadius as fallback during migration ("" = none)
:local fallbackIp ""
:local fallbackSecret ""
:local fallbackAuthPort 1812
:local fallbackAcctPort 1813
# Hotspot customers: /ip hotspot profile names to switch to RADIUS, e.g. {"hsprof1"} ([:toarray ""] = none)
:local hotspotProfiles [:toarray ""]
# Static IP customers: /ip dhcp-server names that ask RADIUS by client MAC, e.g. {"dhcp-static"} ([:toarray ""] = none).
# Only MACs registered as Static IP subscribers get a lease (their static IP); add a /ip dhcp-server network for it.
:local dhcpServers [:toarray ""]
# App server: walled-garden page on HTTP port payPort (staging: the RADIUS VPS)
:local appIp "154.49.142.251"
:local payPort 8089
# Address CoA / Disconnect come from ([:toarray ""] = radiusIp). Must be radiusIp: RouterOS checks CoA with the sender's
# /radius entry, and only the RADIUS server's entry exists (a CoA-only entry also gets authentication during an outage).
:local coaIps [:toarray ""]
# IPs the panel connects to the router API from (Routers page shows them; br-prod: {"43.227.186.101";"151.158.118.179"}).
# Added to a non-empty /ip service api / api-ssl "address" (an empty one stays open to all), allowed in the firewall, and
# the only addresses the managed API user may log in from. [:toarray ""] = leave the API alone.
:local apiIps [:toarray ""]
# true = encrypted API for the panel: api-ssl gets our own CA-signed certificate if it has none and is turned on if off
:local apiTls false
# Ownership marker of our certificates (random hex, from the panel) and this attempt's suffix for new ones
:local certMarker ""
:local certSuffix ""
# This attempt (the panel reads it back from the RADIUS entry comment as proof the attempt ran)
:local attempt ""
# true = turn on a disabled plain (unencrypted) api service, reachable from apiIps only
:local enablePlainApi false
# true = limit api / api-ssl services that are open to every address to apiIps (cuts off other API tools; admin opt-in)
:local restrictApi false
# Read-only RouterOS user for the panel's live graphs (policies api, read, test; "" = do not create one)
:local apiUser ""
:local apiPassword ""
# true = expired users reach only DNS, the pay page and payment gateways; false = web traffic redirected, rest at slow speed
:local strictExpired false
:local payDomains {"api.razorpay.com";"checkout.razorpay.com";"cdn.razorpay.com";"lumberjack.razorpay.com";"api.cashfree.com";"sdk.cashfree.com";"payments.cashfree.com";"bharatradius.com";"new.bharatradius.com"}
# The panel's one-time report link ("" = none)
:local reportUrl ""

:local tag "isp-radius"
# ---- Check every address before changing anything (an :error here stops the import with the router untouched)
:if ([:typeof [:toip $radiusIp]] != "ip") do={ :put "isp-radius: radiusIp $radiusIp is not an IPv4 address; nothing changed"; :error "isp-radius: radiusIp $radiusIp is not an IPv4 address; nothing changed" }
:if ([:typeof [:toip $appIp]] != "ip") do={ :put "isp-radius: appIp $appIp is not an IPv4 address; nothing changed"; :error "isp-radius: appIp $appIp is not an IPv4 address; nothing changed" }
:if ($fallbackIp != "" && [:typeof [:toip $fallbackIp]] != "ip") do={ :put "isp-radius: fallbackIp is not an IPv4 address; nothing changed"; :error "isp-radius: fallbackIp is not an IPv4 address; nothing changed" }
:foreach ip in=($apiIps, $coaIps) do={
  :if ([:typeof [:toip $ip]] != "ip") do={ :put "isp-radius: $ip is not an IPv4 address; nothing changed"; :error "isp-radius: $ip is not an IPv4 address; nothing changed" }
}
:if ([:len $coaIps] = 0) do={ :set coaIps [:toarray $radiusIp] }
:foreach ip in=$coaIps do={
  :if ($ip != $radiusIp) do={ :put "isp-radius: CoA from $ip is not supported: the router answers CoA only from its RADIUS server ($radiusIp). Send CoA from $radiusIp; nothing changed"; :error "isp-radius: CoA source $ip is not radiusIp; nothing changed" }
}
:if ($apiTls && ([:len $certMarker] < 8 || [:len $certSuffix] < 4)) do={ :put "isp-radius: apiTls needs certMarker and certSuffix; nothing changed"; :error "isp-radius: apiTls needs certMarker and certSuffix; nothing changed" }

:local errors ""
:local ver [/system resource get version]
:local major [:tonum [:pick $ver 0 [:find $ver "."]]]
:local rest [:pick $ver ([:find $ver "."] + 1) [:len $ver]]
:local minor [:tonum [:pick $rest 0 [:find $rest "."]]]
:if ([:typeof $minor] = "nil") do={ :set minor [:tonum [:pick $rest 0 [:find $rest " "]]] }
:put "RouterOS $ver"
# configured service(s) by name; callers need exactly one (v7 also lists live API connections, dynamic)
:local svcId do={
  :if ($2 >= 7) do={ :return [/ip service find where name=$1 dynamic=no] }
  :return [/ip service find where name=$1]
}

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
# An isp-radius entry that already has exactly the wanted settings is kept as it is: a re-run does not recreate or
# touch working RADIUS entries (CHR-020). Otherwise new entries are added before the previous ones are removed; on any
# error the new ones go and the old ones stay. This attempt's mark is also on the CoA firewall rule (kept entries keep
# their earlier mark).
# hotspot / dhcp that our entry for this server already serves (pasted commands, an unfinished run) stay.
:local served ""
:foreach r in=[/radius find where comment~$tag address=[:toip $radiusIp]] do={ :set served ($served . [:tostr [/radius get $r service]]) }
:local services "ppp"
:if ([:len $hotspotProfiles] > 0 || [:typeof [:find $served "hotspot"]] != "nil") do={ :set services "$services,hotspot" }
:if ([:len $dhcpServers] > 0 || [:typeof [:find $served "dhcp"]] != "nil") do={ :set services "$services,dhcp" }
:local oldRadius [/radius find where comment~$tag]
:local mark ""
:if ($attempt != "") do={ :set mark " a=$attempt" }
:local wantMsgAuth (($major > 7) || ($major = 7 && $minor >= 15))
# $1 role (primary / fallback), $2 address, $3 secret, $4 auth port, $5 acct port, $6 services, $7 source address,
# $8 require-message-auth wanted: the one isp-radius entry for the role with exactly these settings, else "".
:local sameRadius do={
  :local hit ""
  :local n 0
  :foreach r in=[/radius find where comment~"isp-radius $1"] do={
    :set n ($n + 1)
    :do {
      :local src [:tostr [/radius get $r src-address]]
      :local ok ([:tostr [/radius get $r address]] = $2 && [/radius get $r secret] = $3 && [/radius get $r authentication-port] = $4 && [/radius get $r accounting-port] = $5 && [:tostr [/radius get $r service]] = [:tostr [:toarray $6]] && [/radius get $r timeout] = 1s && ![/radius get $r disabled])
      :if ($7 = "") do={ :if ($src != "" && $src != "0.0.0.0" && $src != "::") do={ :set ok false } } else={ :if ($src != $7) do={ :set ok false } }
      :if ($8) do={ :if ([:tostr [/radius get $r require-message-auth]] != "yes-for-request-resp") do={ :set ok false } }
      :if ($ok) do={ :set hit $r }
    } on-error={}
  }
  :if ($n != 1) do={ :return "" }
  :return $hit
}
:local keepP [$sameRadius "primary" $radiusIp $radiusSecret $authPort $acctPort $services $srcAddress $wantMsgAuth]
:local keepF ""
:if ($fallbackIp != "" && $keepP != "") do={ :set keepF [$sameRadius "fallback" $fallbackIp $fallbackSecret $fallbackAuthPort $fallbackAcctPort $services $srcAddress $wantMsgAuth] }
:local radiusKept false
:do {
  :local added [:toarray ""]
  :if ($keepP = "") do={
    :local p [/radius add address=$radiusIp secret=$radiusSecret service=$services authentication-port=$authPort accounting-port=$acctPort timeout=1s comment="$tag primary$mark"]
    :set added ($added, $p)
    :if ($srcAddress != "") do={ /radius set $p src-address=$srcAddress }
  } else={
    :set radiusKept true
    :put "isp-radius: RADIUS server $radiusIp unchanged (kept)"
  }
  :if ($fallbackIp != "" && $keepF = "") do={
    :local f [/radius add address=$fallbackIp secret=$fallbackSecret service=$services authentication-port=$fallbackAuthPort accounting-port=$fallbackAcctPort timeout=1s comment="$tag fallback (BharatRadius)$mark"]
    :set added ($added, $f)
    :if ($srcAddress != "") do={ /radius set $f src-address=$srcAddress }
  }
  # Blast-RADIUS (CVE-2024-3596): RouterOS 7.15+ can require Message-Authenticator; our server always sends it.
  :if ($wantMsgAuth && [:len $added] > 0) do={
    :do { /radius set $added require-message-auth=yes-for-request-resp } on-error={ :put "require-message-auth not supported on this build" }
  }
  # Old entries other than the kept ones go (also CoA-only entries made by earlier versions, CHR-018).
  :local drop [:toarray ""]
  :foreach r in=$oldRadius do={ :if ($r != $keepP && $r != $keepF) do={ :set drop ($drop, $r) } }
  :if ([:len $drop] > 0) do={ /radius remove $drop }
} on-error={
  :foreach i in=[/radius find where comment~$tag] do={ :if ([:typeof [:find $oldRadius $i]] = "nil") do={ /radius remove $i } }
  :set errors ($errors . "radius,")
  :put "isp-radius: RADIUS servers FAILED - the previous entries are kept"
}

# ---- PPP AAA and accounting every 5 minutes
:do {
  # Set only when different: an unchanged router gets no PPP AAA write on a re-run (CHR-020).
  :local iu0 [:tostr [/ppp aaa get interim-update]]
  :if (![/ppp aaa get use-radius] || ![/ppp aaa get accounting] || ($iu0 != "00:05:00" && $iu0 != "5m")) do={
    /ppp aaa set use-radius=yes accounting=yes interim-update=5m
  }
  # Read back what was set: a value that did not take is reported, never assumed (CHR-012).
  :local ur [/ppp aaa get use-radius]
  :local ac [/ppp aaa get accounting]
  :local iu [:tostr [/ppp aaa get interim-update]]
  :if (!$ur || !$ac || ($iu != "00:05:00" && $iu != "5m")) do={
    :set errors ($errors . "ppp-aaa-mismatch,")
    :put "isp-radius: PPP AAA did not take: use-radius=$ur accounting=$ac interim-update=$iu"
  }
} on-error={ :set errors ($errors . "ppp-aaa,"); :put "isp-radius: PPP AAA FAILED" }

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
# (Session-Timeout, at most 1 h, so suspend / expiry apply at the next renewal).
:foreach d in=$dhcpServers do={
  :do {
    :local ds [/ip dhcp-server find where name=$d]
    :if ([:len $ds] = 0) do={ :put "dhcp-server $d not found - skipped" } else={
      /ip dhcp-server set $ds use-radius=yes
      :put "dhcp-server $d -> RADIUS (by MAC)"
    }
  } on-error={ :set errors ($errors . "dhcp,") }
}

# ---- CoA / Disconnect: listen on 3799
:do {
  :if (![/radius incoming get accept] || [/radius incoming get port] != 3799) do={ /radius incoming set accept=yes port=3799 }
} on-error={ :set errors ($errors . "coa,") }

# ---- Router API service: allow the panel's IPs; optionally encrypt (api-ssl) or turn on plain api
:local apiEnabledByScript false
:if ([:len $apiIps] > 0) do={
  :local apiAllow [:toarray ""]
  :foreach ip in=$apiIps do={ :set apiAllow ($apiAllow, "$ip/32") }
  :if ($apiTls) do={
    # Our certificates: name isp-radius-{ca,api}-<marker>-<suffix>, common-name isp-radius-{ca,api}.<marker>.
    # Anything else is the operator's (or ambiguous) and is never changed or removed. No renaming: a new server
    # certificate gets a new name, is checked, assigned, and only then are our older unused ones removed.
    :local srvCn "isp-radius-api.$certMarker"
    :local caCn "isp-radius-ca.$certMarker"
    :local srvPre "isp-radius-api-$certMarker-"
    :local caPre "isp-radius-ca-$certMarker-"
    # usable: private key, fingerprint, not expired, key usage $2. Anything unreadable = not usable (CHR-008).
    :local certOk do={
      :local id $1
      :local ok false
      :do {
        :local exp "unknown"
        :do { :set exp [:tostr [/certificate get $id expired]] } on-error={}
        # RouterOS 6.49 / 7.24 give nil for "expired" on valid certificates ([:tostr] = ""): only a positive
        # expires-after then counts as not expired; "true" never reaches this (CHR-015).
        :if ($exp = "unknown" || $exp = "") do={
          :do { :local ea [/certificate get $id expires-after]; :if ([:typeof $ea] = "time" && $ea > 0s) do={ :set exp "false" } } on-error={}
        }
        :if ([/certificate get $id private-key] && [:len [:tostr [/certificate get $id fingerprint]]] > 0 && $exp = "false") do={
          :if ([:typeof [:find [:tostr [/certificate get $id key-usage]] $2]] != "nil") do={ :set ok true }
        }
      } on-error={}
      :return $ok
    }
    # used by any service; when a menu cannot be read the answer is "used" (keep the certificate)
    :local inUse do={
      :local n $1
      :local used false
      :local sstp ":return ([:tostr [/interface sstp-server server get certificate]] = \$n)"
      :local ovpn ":return ([:tostr [/interface ovpn-server server get certificate]] = \$n)"
      :if ($2 >= 7) do={ :set ovpn ":local u false; :foreach i in=[/interface ovpn-server server find] do={ :if ([:tostr [/interface ovpn-server server get \$i certificate]] = \$n) do={ :set u true } }; :return \$u" }
      :do {
        # v7 lists live API connections as dynamic /ip service entries: only configured services hold certificates
        :local svcs [/ip service find]
        :if ($2 >= 7) do={ :set svcs [/ip service find where dynamic=no] }
        :foreach i in=$svcs do={ :if ([:tostr [/ip service get $i certificate]] = $n) do={ :set used true } }
        :foreach i in=[/ip hotspot profile find] do={ :if ([:tostr [/ip hotspot profile get $i ssl-certificate]] = $n) do={ :set used true } }
        :foreach i in=[/ip ipsec identity find] do={ :if ([:tostr [/ip ipsec identity get $i certificate]] = $n) do={ :set used true } }
        :foreach code in=($sstp, $ovpn) do={
          :local f [:parse $code]
          :if ([$f n=$n]) do={ :set used true }
        }
      } on-error={ :set used true }
      :return $used
    }
    # first free name: <prefix><suffix>, -b, -c (a re-imported file reuses the suffix)
    :local freeName do={
      :local out ""
      :foreach x in={"";"-b";"-c"} do={
        :if ($out = "" && [:len [/certificate find where name=($1 . $2 . $x)]] = 0) do={ :set out ($1 . $2 . $x) }
      }
      :return $out
    }
    :local stage "check"
    :do {
      :local ssl [$svcId "api-ssl" $major]
      :if ([:len $ssl] != 1) do={ :error "api-ssl service not found or ambiguous" }
      :local cur [:tostr [/ip service get $ssl certificate]]
      :local mine false
      :local usable false
      :if ($cur != "" && $cur != "none") do={
        :local c [/certificate find where name=$cur]
        :if ([:len $c] = 1) do={
          :if ([/certificate get $c common-name] = $srvCn && [:pick $cur 0 [:len $srvPre]] = $srvPre) do={
            :set mine true
            :set usable [$certOk $c "tls-server"]
            # issued by our CA (by name, else by issuer CN), which is itself still usable; unreadable = not usable
            :local caOk false
            :do {
              :local iss [:tostr [/certificate get $c ca]]
              :if ([:pick $iss 0 [:len $caPre]] = $caPre) do={
                :local ic [/certificate find where name=$iss]
                :if ([:len $ic] = 1) do={ :set caOk [$certOk $ic "key-cert-sign"] }
              }
            } on-error={}
            :if (!$caOk) do={
              :do {
                :if ([:typeof [:find [:tostr [/certificate get $c issuer]] $caCn]] != "nil") do={
                  :foreach ic in=[/certificate find where common-name=$caCn] do={
                    :if ([:pick [/certificate get $ic name] 0 [:len $caPre]] = $caPre && [$certOk $ic "key-cert-sign"]) do={ :set caOk true }
                  }
                }
              } on-error={}
            }
            :if (!$caOk) do={ :set usable false }
          }
        }
      }
      :local keep $cur
      :if ($cur != "" && $cur != "none" && !$mine) do={
        :put "api-ssl uses certificate $cur: kept as it is"
      } else={
        :if (!$usable) do={
          # Issuer: our usable CA, else a new one (an unusable CA is never removed: it may have issued others)
          :set stage "ca"
          :local caName ""
          :foreach c in=[/certificate find where common-name=$caCn] do={
            :local nm [/certificate get $c name]
            :if ($caName = "" && [:pick $nm 0 [:len $caPre]] = $caPre && [$certOk $c "key-cert-sign"]) do={ :set caName $nm }
          }
          :if ($caName = "") do={
            :set caName [$freeName $caPre $certSuffix]
            :if ($caName = "") do={ :error "no free CA name" }
            /certificate add name=$caName common-name=$caCn key-usage=key-cert-sign,crl-sign days-valid=3650
            :set stage "ca-sign"
            /certificate sign $caName
            :local caId [/certificate find where name=$caName]
            :local ready false
            :for t from=1 to=30 do={ :if (!$ready) do={ :if ([$certOk $caId "key-cert-sign"]) do={ :set ready true } else={ :delay 1s } } }
            :if (!$ready) do={ :error "CA not ready" }
          }
          :set stage "server"
          :local srvName [$freeName $srvPre $certSuffix]
          :if ($srvName = "") do={ :error "no free certificate name" }
          /certificate add name=$srvName common-name=$srvCn key-usage=digital-signature,key-encipherment,tls-server days-valid=3650
          :set stage "server-sign"
          :do {
            /certificate sign $srvName ca=$caName
          } on-error={}
          :local srvId [/certificate find where name=$srvName]
          :local ready false
          :for t from=1 to=30 do={ :if (!$ready) do={ :if ([$certOk $srvId "tls-server"]) do={ :set ready true } else={ :delay 1s } } }
          :if (!$ready) do={
            # fresh, ours and unused: safe to drop; the working certificate stays assigned
            /certificate remove [find where name=$srvName]
            :error "certificate not ready"
          }
          :set stage "assign"
          /ip service set $ssl certificate=$srvName
          :if ([:tostr [/ip service get $ssl certificate]] != $srvName) do={ :error "assignment not applied" }
          :set keep $srvName
          :put "api-ssl certificate $srvName (signed by $caName) assigned"
        }
        # Our older server certificates nobody uses any more (interrupted or replaced runs)
        :set stage "cleanup"
        :do {
          :foreach c in=[/certificate find where common-name=$srvCn] do={
            :local nm [/certificate get $c name]
            :if ([:pick $nm 0 [:len $srvPre]] = $srvPre && $nm != $keep) do={
              :if (![$inUse $nm $major]) do={ /certificate remove $c }
            }
          }
        } on-error={ :put "isp-radius: old api-ssl certificates kept (cleanup failed)" }
      }
      # A service that was off had no users: turning it on for the panel only changes nothing else.
      :set stage "service"
      :local assigned [:tostr [/ip service get $ssl certificate]]
      :if ([/ip service get $ssl disabled] && $assigned != "" && $assigned != "none") do={
        /ip service set $ssl address=$apiAllow disabled=no
        :set apiEnabledByScript true
        :put "api-ssl turned on, reachable from the panel only"
      }
    } on-error={
      :set errors ($errors . "api-tls-$stage,")
      :put "isp-radius: api-ssl FAILED at $stage - service and its certificate left as they were"
    }
  }
  :if ($enablePlainApi) do={
    :do {
      :local a [$svcId "api" $major]
      :if ([:len $a] != 1) do={ :error "api service not found or ambiguous" }
      :if ([/ip service get $a disabled]) do={
        /ip service set $a address=$apiAllow disabled=no
        :set apiEnabledByScript true
        :put "plain api turned on (unencrypted), reachable from the panel only"
      }
    } on-error={ :set errors ($errors . "api-plain,") }
  }
  :do {
    :foreach svc in={"api";"api-ssl"} do={
      :local id [$svcId $svc $major]
      :if ([:len $id] != 1) do={ :error "$svc service not found or ambiguous" }
      :local cur [/ip service get $id address]
      :if ([:typeof $cur] = "str") do={ :set cur [:toarray $cur] }
      # empty = open to every address: limited to the panel only when the admin asked (it cuts off other API tools)
      :if ([:len $cur] = 0 && $restrictApi) do={
        /ip service set $id address=$apiAllow
        :put "$svc limited to the panel's IPs (admin choice)"
      }
      :if ([:len $cur] > 0) do={
        :foreach ip in=$apiIps do={
          :if ([:typeof [:find $cur "$ip/32"]] = "nil") do={ :set cur ($cur, "$ip/32") }
        }
        /ip service set $id address=$cur
      }
    }
  } on-error={ :set errors ($errors . "api-allow,") }
}

# ---- Firewall: CoA only from the app server, API from the panel, strict walled garden.
# Previous isp-radius rules stay until the new ones are in; on any error the new ones are removed instead.
# New rules are added in their final top-down order, then (when the router already has rules) moved one by one above
# the first existing rule by its ID: each lands just above that rule, so their order is kept, and the operator's rules
# keep theirs below. Numeric place-before=0 refers to console numbering that does not follow the adds (CHR-019).
:local oldFilter [/ip firewall filter find where comment~$tag]
:local svcMissing false
:local anchor ""
:do { :local f [/ip firewall filter find where dynamic=no]; :if ([:len $f] > 0) do={ :set anchor [:pick $f 0] } } on-error={}
:local newFilter [:toarray ""]
:do {
  :foreach ip in=$coaIps do={
    :set newFilter ($newFilter, [/ip firewall filter add chain=input protocol=udp dst-port=3799 src-address=$ip action=accept comment="$tag: CoA from app server$mark"])
  }
  # During migration the old RADIUS (fallback) still sends its own kicks and speed changes.
  :if ($fallbackIp != "") do={
    :set newFilter ($newFilter, [/ip firewall filter add chain=input protocol=udp dst-port=3799 src-address=$fallbackIp action=accept comment="$tag: CoA from fallback (migration)"])
  }
  :set newFilter ($newFilter, [/ip firewall filter add chain=input protocol=udp dst-port=3799 action=drop comment="$tag: CoA from others"])
  :foreach svc in={"api";"api-ssl"} do={
    :local id [$svcId $svc $major]
    # not exactly one configured service: no allow rule for it (the CoA rules still go in)
    :if ([:len $id] != 1) do={ :set svcMissing true; :put "isp-radius: $svc service not found or ambiguous - no panel allow rule for it" }
    :if ([:len $id] = 1 && ![/ip service get $id disabled]) do={
      :local port [/ip service get $id port]
      :foreach ip in=$apiIps do={
        :set newFilter ($newFilter, [/ip firewall filter add chain=input protocol=tcp dst-port=$port src-address=$ip action=accept comment="$tag: $svc from panel"])
      }
    }
  }
  :if ($strictExpired) do={
    # Final order: DNS, pay, established, reject.
    :set newFilter ($newFilter, [/ip firewall filter add chain=forward src-address-list=expired protocol=udp dst-port=53 action=accept comment="$tag: expired DNS udp"])
    :set newFilter ($newFilter, [/ip firewall filter add chain=forward src-address-list=expired protocol=tcp dst-port=53 action=accept comment="$tag: expired DNS tcp"])
    :set newFilter ($newFilter, [/ip firewall filter add chain=forward src-address-list=expired dst-address-list=isp-pay-allow action=accept comment="$tag: expired pay"])
    :set newFilter ($newFilter, [/ip firewall filter add chain=forward src-address-list=expired connection-state=established,related action=accept comment="$tag: expired est"])
    :set newFilter ($newFilter, [/ip firewall filter add chain=forward src-address-list=expired action=reject reject-with=icmp-admin-prohibited comment="$tag: expired block"])
  }
  :if ($anchor != "") do={
    :foreach r in=$newFilter do={ /ip firewall filter move numbers=$r destination=$anchor }
  }
  /ip firewall filter remove $oldFilter
} on-error={
  :foreach i in=[/ip firewall filter find where comment~$tag] do={ :if ([:typeof [:find $oldFilter $i]] = "nil") do={ /ip firewall filter remove $i } }
  :set errors ($errors . "firewall,")
  :put "isp-radius: firewall rules FAILED - the previous rules are kept"
}
:if ($svcMissing) do={ :set errors ($errors . "api-service,") }

# ---- API user for the panel: it may write (IP pools, Hotspot, DHCP) only over api-ssl; otherwise read-only
:if ($apiUser != "") do={
  :do {
    :local apiGroup "isp-radius-api"
    :if ([:len [/user group find where name=$apiGroup]] = 0) do={
      /user group add name=$apiGroup policy=api,read,test,!write comment=$tag
    } else={
      /user group set [find where name=$apiGroup] policy=api,read,test,!write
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
    :put "API user $apiUser ready"
  } on-error={ :set errors ($errors . "api-user,"); :put "isp-radius: API user FAILED" }
}

# ---- Walled garden for expired users (RADIUS puts them in address list "expired"): missing entries are added,
# stale isp-radius entries removed; nothing is removed before its replacement exists. The server's address goes first:
# a name that resolves to it brings it as a dynamic entry, and RouterOS then refuses ours.
:do {
  :local want ($appIp, $payDomains)
  :foreach d in=$want do={
    :if ([:len [/ip firewall address-list find where list=isp-pay-allow address=$d]] = 0) do={
      /ip firewall address-list add list=isp-pay-allow address=$d comment=$tag
    }
  }
  :foreach i in=[/ip firewall address-list find where comment~$tag dynamic=no] do={
    :if ([:typeof [:find $want [/ip firewall address-list get $i address]]] = "nil") do={ /ip firewall address-list remove $i }
  }
} on-error={ :set errors ($errors . "walled-garden,") }

# Our rule goes above the first rule that is not dynamic (a Hotspot adds dynamic ones on top), by its ID as above:
# place-before=0 can point to a rule that is gone, and then a repeat setup fails.
:local oldNat [/ip firewall nat find where comment~$tag]
:do {
  :local first [/ip firewall nat find where dynamic=no]
  :local newNat [/ip firewall nat add chain=dstnat src-address-list=expired protocol=tcp dst-port=80 dst-address-list=!isp-pay-allow action=dst-nat to-addresses=$appIp to-ports=$payPort comment="$tag: expired -> pay page"]
  :if ([:len $first] > 0) do={ /ip firewall nat move numbers=$newNat destination=[:pick $first 0] }
  /ip firewall nat remove $oldNat
} on-error={
  :foreach i in=[/ip firewall nat find where comment~$tag] do={ :if ([:typeof [:find $oldNat $i]] = "nil") do={ /ip firewall nat remove $i } }
  :set errors ($errors . "nat,")
}

# ---- Final readback of what RADIUS service needs (CHR-012)
:do {
  :if (![/ppp aaa get use-radius] || ![/ppp aaa get accounting]) do={
    :set errors ($errors . "final-ppp,")
    :put "isp-radius: final check: PPP AAA is not using RADIUS"
  }
  :if ([:len [/radius find where comment~$tag address=[:toip $radiusIp]]] = 0) do={
    :set errors ($errors . "final-radius,")
    :put "isp-radius: final check: no isp-radius RADIUS entry for $radiusIp"
  }
  :if (![/radius incoming get accept]) do={
    :set errors ($errors . "final-coa,")
    :put "isp-radius: final check: RADIUS incoming (CoA) is not accepting"
  }
  # A CoA-only entry left by an earlier version is also used for authentication when the primary is down.
  :if ([:len [/radius find where comment~"$tag coa"]] > 0) do={
    :set errors ($errors . "final-coa-leftover,")
    :put "isp-radius: final check: an old isp-radius CoA-only RADIUS entry is still there"
  }
} on-error={ :set errors ($errors . "final-check,") }

:if ($errors != "") do={ :put "isp-radius: finished WITH ERRORS in: $errors (previous config kept there; fix and re-run)" }

# ---- Report to the panel: version, API service, pools, hotspot profiles, DHCP servers, PPPoE and uplink ports
:if ($reportUrl != "") do={
  # Whatever fails here, the setup above is already done.
  :do {
  :local ctrl "\01\02\03\04\05\06\07\08\09\0A\0B\0C\0D\0E\0F\10\11\12\13\14\15\16\17\18\19\1A\1B\1C\1D\1E\1F\7F"
  :local esc do={
    :local s [:tostr $1]
    :local o ""
    :if ([:len $s] > 0) do={
      :for i from=0 to=([:len $s] - 1) do={
        :local c [:pick $s $i]
        :if ($c = "\"" || $c = "\\") do={ :set o ($o . "\\" . $c) } else={
          :if ([:typeof [:find $2 $c]] = "nil") do={ :set o ($o . $c) } else={ :set o ($o . " ") }
        }
      }
    }
    :return $o
  }
  :local jPools ""
  :do { :foreach i in=[/ip pool find] do={
    :if ($jPools != "") do={ :set jPools ($jPools . ",") }
    :set jPools ($jPools . "\"" . [$esc [/ip pool get $i name] $ctrl] . "\"")
  } } on-error={}
  :local jHotspot ""
  :do { :foreach i in=[/ip hotspot profile find] do={
    :if ($jHotspot != "") do={ :set jHotspot ($jHotspot . ",") }
    :set jHotspot ($jHotspot . "\"" . [$esc [/ip hotspot profile get $i name] $ctrl] . "\"")
  } } on-error={}
  :local jDhcp ""
  :do { :foreach i in=[/ip dhcp-server find] do={
    :if ($jDhcp != "") do={ :set jDhcp ($jDhcp . ",") }
    :set jDhcp ($jDhcp . "\"" . [$esc [/ip dhcp-server get $i name] $ctrl] . "\"")
  } } on-error={}
  :local jPppoe ""
  :do { :foreach i in=[/interface pppoe-server server find] do={
    :if ($jPppoe != "") do={ :set jPppoe ($jPppoe . ",") }
    :set jPppoe ($jPppoe . "\"" . [$esc [/interface pppoe-server server get $i interface] $ctrl] . "\"")
  } } on-error={}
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
  :if ($up1 != "") do={ :set jUp ("\"" . [$esc $up1 $ctrl] . "\"") }
  :if ($up2 != "") do={ :set jUp ($jUp . ",\"" . [$esc $up2 $ctrl] . "\"") }
  # Exactly one configured service each, else its fields are left out (the panel keeps its defaults) and
  # "api-service" is reported (CHR-016).
  :local api [$svcId "api" $major]
  :local apiSsl [$svcId "api-ssl" $major]
  :if (([:len $api] != 1 || [:len $apiSsl] != 1) && [:typeof [:find $errors "api-service,"]] = "nil") do={ :set errors ($errors . "api-service,") }
  :local apiAddr ""
  :local sslCert ""
  :if ([:len $api] = 1) do={ :set apiAddr [:tostr [/ip service get $api address]] }
  :if ([:len $apiSsl] = 1) do={ :set sslCert [:tostr [/ip service get $apiSsl certificate]] }
  :local sslFp ""
  :local sslMine false
  :do {
    :local sc [/certificate find where name=$sslCert]
    :if ([:len $sc] = 1) do={
      :set sslFp [:tostr [/certificate get $sc fingerprint]]
      :set sslMine ([:pick $sslCert 0 [:len "isp-radius-api-$certMarker-"]] = "isp-radius-api-$certMarker-" && $certMarker != "")
    }
  } on-error={}
  :local json ("{\"identity\":\"" . [$esc [/system identity get name] $ctrl] . "\",\"version\":\"" . [$esc $ver $ctrl] . "\",\"board\":\"" . [$esc [/system resource get board-name] $ctrl] . "\"")
  :if ([:len $api] = 1) do={ :set json ($json . ",\"apiPort\":\"" . [/ip service get $api port] . "\",\"apiDisabled\":\"" . [/ip service get $api disabled] . "\",\"apiOpenToAll\":\"" . ($apiAddr = "") . "\"") }
  :if ([:len $apiSsl] = 1) do={ :set json ($json . ",\"apiSslPort\":\"" . [/ip service get $apiSsl port] . "\",\"apiSslDisabled\":\"" . [/ip service get $apiSsl disabled] . "\",\"apiSslCertificate\":\"" . ($sslCert != "" && $sslCert != "none") . "\",\"apiSslManaged\":\"" . $sslMine . "\",\"apiSslFingerprint\":\"" . [$esc $sslFp $ctrl] . "\"") }
  :set json ($json . ",\"natted\":\"" . $natted . "\",\"apiEnabledByScript\":\"" . $apiEnabledByScript . "\",\"errors\":\"" . $errors . "\"")
  :set json ($json . ",\"pools\":[" . $jPools . "],\"hotspotProfiles\":[" . $jHotspot . "],\"dhcpServers\":[" . $jDhcp . "],\"pppoeInterfaces\":[" . $jPppoe . "],\"uplinks\":[" . $jUp . "]}")
  :do {
    # The panel's certificate is checked; without a trusted CA the report fails and the panel checks the router
    # over the API instead (CHR-013).
    /tool fetch url=$reportUrl check-certificate=yes-without-crl http-method=post http-header-field="Content-Type: application/json" http-data=$json output=none
    :put "isp-radius: reported to the panel"
  } on-error={ :put "isp-radius: could not report to the panel (certificate not trusted, or no route). The setup above is done; the panel checks the router itself." }
  } on-error={ :put "isp-radius: could not collect the report (the setup above is done)" }
}

:put "isp-radius: done. Check: /radius print detail ; /ppp aaa print ; /radius incoming print ; /ip service print detail ; /ip hotspot profile print ; /ip dhcp-server print"
}
