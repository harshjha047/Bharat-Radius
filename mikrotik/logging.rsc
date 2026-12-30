# isp-platform router logging — RouterOS v6.49+ and v7.x. Opt-in per router (DoT/DPDP log retention, WP 4.6).
# Sends PPP logins/logouts, router logins, errors and (optionally) one NAT line per new connection to our log
# archive over syslog (UDP 514). The server keeps everything 3 years.
#   1. Edit the values below.  2. On the server: sudo /opt/isp-logs/logs-allow.sh add <this router's public IP> <pop-name>
#   3. /import file-name=logging.rsc        Rollback: /import remove.rsc (turns NAT logging off, removes the action)
# NAT logging adds log=yes + log-prefix=ISPNAT to this router's existing srcnat masquerade/src-nat rules (nothing else
# about them changes). It logs the first packet of every connection: try it on one router first and watch its CPU.
{
# Address of your Bharat Radius server (the one that keeps the logs). Required.
:local syslogIp ""
:local syslogPort 514
# Source IP for syslog packets; must be the IP added with logs-allow.sh ("" = routing decides)
:local srcAddress ""
# false = PPP/system logs only. NAT connections are recorded better by traffic-flow.rsc (end time, less router CPU);
# true = log NAT translations here as well, one line per new connection
:local natLog false
:local act "isparchive"

:if ([:len $syslogIp] = 0) do={
  :error "isp-logs: nothing changed. Set syslogIp at the top of logging.rsc to your server's address, then import it again."
}

# isp-archive: its name before RouterOS allowed only letters and digits. The check matters: for an unknown action name
# RouterOS 7.25 finds the default rules.
:foreach a in={"isp-archive";$act} do={
  :if ([:len [/system logging action find where name=$a]] > 0) do={
    /system logging remove [find where action=$a]
    /system logging action remove [find where name=$a]
  }
}
:local add "/system logging action add name=$act target=remote remote=$syslogIp remote-port=$syslogPort syslog-facility=local5"
:if ($srcAddress != "") do={ :set add "$add src-address=$srcAddress" }
# Newer v7 renamed bsd-syslog=yes to remote-log-format=syslog
:do { [[:parse "$add bsd-syslog=yes"]] } on-error={ [[:parse "$add remote-log-format=syslog"]] }
/system logging add topics=ppp action=$act
/system logging add topics=account action=$act
/system logging add topics=system,info action=$act
/system logging add topics=critical action=$act
/system logging add topics=error action=$act
/system logging add topics=warning action=$act

/ip firewall nat set [find where log-prefix="ISPNAT"] log=no log-prefix=""
:if ($natLog) do={
  /system logging add topics=firewall action=$act
  :local rules [/ip firewall nat find where chain=srcnat and (action=masquerade or action=src-nat) and !disabled]
  :if ([:len $rules] > 0) do={
    /ip firewall nat set $rules log=yes log-prefix="ISPNAT"
    :put ("isp-logs: NAT logging on " . [:len $rules] . " srcnat rule(s)")
  } else={
    :put "isp-logs: no srcnat masquerade/src-nat rule here (customers have public IPs?)"
  }
}
:put "isp-logs: done. Check: /system logging print ; /system logging action print ; /ip firewall nat print where log=yes"
}
