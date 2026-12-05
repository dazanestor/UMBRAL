#!/bin/sh
# Anota en el registro del sistema lo que la pantalla RECIBE desde la pasada anterior (journalctl -t qvadis-red) y
# repara un fallo conocido del adaptador WiFi (rtl8xxxu): tras la renovacion de la clave de grupo que hace el router
# (cada 24 h) deja de recibir difusion y multidifusion. Sigue llegando al router (ping ok), pero los demas equipos ya
# no la encuentran (no reciben su respuesta ARP) y deja de verse en la red. Medido en la placa el 2026-12-02:
# 17:20:53 renovacion de clave, 17:22 ultimo paquete general en tres dias. Reasociar la WiFi lo arregla al instante.
# Si en esta red ya han llegado paquetes generales y durante 3 pasadas seguidas no llega ninguno, se reasocia (como
# mucho una vez cada 30 min, por si la red estuviera simplemente en silencio).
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

# ---- recuperacion
SEEN=/run/qvadis-difusion-vista; ZERO=/run/qvadis-difusion-cero; LAST=/run/qvadis-difusion-reasociada
gen=$(( (bcast - pbcast) + (mcast - pmcast) ))
if [ "$gen" -gt 0 ]; then : > "$SEEN"; rm -f "$ZERO"; exit 0; fi
[ -e "$SEEN" ] || exit 0
n=$(( $(cat "$ZERO" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$ZERO"
[ "$n" -ge 3 ] || exit 0
now=$(cut -d. -f1 /proc/uptime); last=$(cat "$LAST" 2>/dev/null || echo -99999)
[ $((now - last)) -ge 1800 ] || exit 0
/usr/sbin/wpa_cli -i wlan0 status 2>/dev/null | grep -q wpa_state=COMPLETED || exit 0   # sin asociar actua wifi-reset
echo "$now" > "$LAST"; rm -f "$ZERO"
logger -t qvadis-red "no llegan mensajes generales desde hace $n pasadas: reasocio la WiFi"
/usr/sbin/wpa_cli -i wlan0 reassociate >/dev/null 2>&1
