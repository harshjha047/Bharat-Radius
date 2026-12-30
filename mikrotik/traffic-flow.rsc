# isp-platform connection records — RouterOS v6.49+ and v7.x. Opt-in per router (DoT log retention).
# Sends one IPFIX record per connection and direction (Traffic Flow) to our collector (UDP 4739): time, customer and
# public IP:port, destination, bytes. Replaces NAT logging, which has no end time and misses one-way traffic.
#   1. Edit the values below.  2. On the server: sudo /opt/isp-logs/logs-allow.sh add <this router's public IP> <pop-name>
#   3. /import file-name=traffic-flow.rsc        Undo: /import traffic-flow-remove.rsc
# It adds one Traffic Flow target and turns Traffic Flow on. Nothing else on the router changes: a target and settings
# that are already there stay. Try it on one router first and watch its CPU (docs/runbooks/compliance-logs.md).
{
# Address of your Bharat Radius server (the one that keeps the logs). Required.
:local serverIp ""
# Source IP of the records; must be the IP added with logs-allow.sh ("" = routing decides)
:local srcAddress ""
:local serverPort 4739

:if ([:len $serverIp] = 0) do={
  :error "isp-flow: nothing changed. Set serverIp at the top of traffic-flow.rsc to your server's address, then import it again."
}
# Importing again replaces our own target only
/ip traffic-flow target remove [find where port=$serverPort]
:if ($srcAddress = "") do={
  /ip traffic-flow target add dst-address=$serverIp port=$serverPort version=ipfix
} else={
  /ip traffic-flow target add dst-address=$serverIp port=$serverPort version=ipfix src-address=$srcAddress
}
/ip traffic-flow set enabled=yes
:put "isp-flow: done. Check: /ip traffic-flow print ; /ip traffic-flow target print"
}
