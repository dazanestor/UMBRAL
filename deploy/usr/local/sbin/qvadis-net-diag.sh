#!/bin/sh
# Diagnostico de cortes: anota en el registro del sistema lo que la pantalla RECIBE desde la pasada anterior.
# Visto en la placa: llegaba al router (ping ok) pero otros equipos no la encontraban. Si "arp" y "difusion" se
# quedan en +0 durante el corte, no le llegan los mensajes generales; si siguen subiendo, el problema esta en la red.
# Consultar: journalctl -t qvadis-red
set -u
PREV=/run/qvadis-net-diag
nft list table arp qvadis_diag >/dev/null 2>&1 || nft -f - <<'EOF' 2>/dev/null
table arp qvadis_diag {
  chain in {
    type filter hook input priority 0; policy accept;
    iifname "wlan0" counter;
  }
}
EOF
arp=$(nft list table arp qvadis_diag 2>/dev/null | sed -n 's/.*counter packets \([0-9]*\).*/\1/p')
set -- $(awk '$1=="IpExt:" { if (!n) { for (i=2;i<=NF;i++) h[i]=$i; n=1 } else { for (i=2;i<=NF;i++) v[h[i]]=$i } }
  END { print v["InBcastPkts"]+0, v["InMcastPkts"]+0 }' /proc/net/netstat)
bcast=${1:-0}; mcast=${2:-0}; arp=${arp:-0}
{ [ -f "$PREV" ] && read -r parp pbcast pmcast < "$PREV"; } || { parp=$arp; pbcast=$bcast; pmcast=$mcast; }
# si el cortafuegos se recarga el contador de ARP vuelve a cero
[ "$arp" -ge "$parp" ] || parp=0
echo "$arp $bcast $mcast" > "$PREV"
gw=$(ip -4 route show default dev wlan0 2>/dev/null | awk '/default/{print $3; exit}')
ok=no; [ -n "$gw" ] && ping -c1 -W2 "$gw" >/dev/null 2>&1 && ok=si
sig=$(/sbin/iw dev wlan0 link 2>/dev/null | awk '/signal/{print $2}')
logger -t qvadis-red "router=$ok senal=${sig:-?} arp=+$((arp - parp)) difusion=+$((bcast - pbcast)) multidifusion=+$((mcast - pmcast))"
