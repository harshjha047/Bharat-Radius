# Rollback for setup.rsc: removes everything tagged "isp-radius". PPP AAA and RADIUS incoming are left enabled
# (BharatRadius needs them too); disable by hand if required:  /ppp aaa set use-radius=no
# Hotspot profiles and DHCP servers switched to RADIUS are left as they are; revert by hand if required:
#   /ip hotspot profile set [find name=<p>] use-radius=no ;  /ip dhcp-server set [find name=<d>] use-radius=no
# Panel IPs added to /ip service api / api-ssl "address" (apiIps) stay; remove them there by hand if required.
{
:local tag "isp-radius"
:local major [:tonum [:pick [/system resource get version] 0 1]]
/radius remove [find where comment~$tag]
/ip firewall filter remove [find where comment~$tag]
/ip firewall nat remove [find where comment~$tag]
/ip firewall address-list remove [find where comment~$tag]
# the panel's API user
/user remove [find where name="isp-radius-api"]
:do { /user group remove [find where name="isp-radius-api"] } on-error={}
# Our api-ssl certificates (name isp-radius-{api,ca}-<marker>-..., common-name isp-radius-{api,ca}.<marker>) go only when
# no service uses them; a CA only when nothing it issued is left. Any other certificate is never touched.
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
:local ours do={
  :local pre ("isp-radius-" . $3 . ".")
  :if ([:pick $2 0 [:len $pre]] != $pre) do={ :return false }
  :local m [:pick $2 [:len $pre] [:len $2]]
  :if ([:len $m] < 8) do={ :return false }
  :local npre ("isp-radius-" . $3 . "-" . $m . "-")
  :return ([:pick $1 0 [:len $npre]] = $npre)
}
:do {
  :foreach c in=[/certificate find where common-name~"isp-radius-api"] do={
    :local nm [/certificate get $c name]
    :if ([$ours $nm [/certificate get $c common-name] "api"]) do={
      :if ([$inUse $nm $major]) do={ :put "certificate $nm is still in use (api-ssl?): kept" } else={ /certificate remove $c }
    }
  }
  :foreach c in=[/certificate find where common-name~"isp-radius-ca"] do={
    :local nm [/certificate get $c name]
    :if ([$ours $nm [/certificate get $c common-name] "ca"] && ![$inUse $nm $major]) do={
      :local issued false
      :do {
        :foreach x in=[/certificate find] do={ :if ($x != $c && [:tostr [/certificate get $x ca]] = $nm) do={ :set issued true } }
      } on-error={ :set issued true }
      :if (!$issued) do={ /certificate remove $c }
    }
  }
} on-error={ :put "isp-radius: certificates kept (could not check them)" }
# logging.rsc
# (isp-archive: its name before RouterOS allowed only letters and digits. The check matters: for an unknown action name
# RouterOS 7.25 finds the default rules.)
:foreach a in={"isp-archive";"isparchive"} do={
  :if ([:len [/system logging action find where name=$a]] > 0) do={
    /system logging remove [find where action=$a]
    /system logging action remove [find where name=$a]
  }
}
/ip firewall nat set [find where log-prefix="ISPNAT"] log=no log-prefix=""
:put "isp-radius entries removed"
}
