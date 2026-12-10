#!/bin/sh
set -eu

if [ "${CDS_PREVIEW_SSO_TRUST_GATEWAY:-}" = 1 ] && [ "${CdsSso__Enabled:-}" = true ]; then
    # CDS reaches the API via a loopback-only port on the Docker host.
    # The bridge is replaced on redeploy, so trust just its current gateway.
    if ! gateway_octets=$(awk '
        $2 == "00000000" && $3 != "00000000" && length($3) == 8 && $3 !~ /[^0-9A-Fa-f]/ {
            count++
            gateway = $3
        }
        END {
            if (count != 1) exit 1
            print "0x" substr(gateway,7,2), "0x" substr(gateway,5,2), "0x" substr(gateway,3,2), "0x" substr(gateway,1,2)
        }
    ' /proc/net/route); then
        echo 'Cannot determine a unique gateway for CDS preview SSO' >&2
        exit 1
    fi
    read -r a b c d <<EOF
$gateway_octets
EOF
    CdsSso__TrustedProxyIps__0=$(printf '%d.%d.%d.%d' "$a" "$b" "$c" "$d")
    export CdsSso__TrustedProxyIps__0
fi

exec dotnet PrdAgent.Api.dll "$@"
