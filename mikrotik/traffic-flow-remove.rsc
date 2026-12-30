# isp-platform: undo of traffic-flow.rsc — RouterOS v6.49+ and v7.x.    /import file-name=traffic-flow-remove.rsc
# Removes our Traffic Flow target (port 4739) and turns Traffic Flow off, unless another target still uses it.
{
/ip traffic-flow target remove [find where port=4739]
:if ([:len [/ip traffic-flow target find]] = 0) do={ /ip traffic-flow set enabled=no }
:put "isp-flow: removed"
}
