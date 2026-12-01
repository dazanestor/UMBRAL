#!/bin/sh
# Cuerpo de qvadis-wifi-reset.service, en fichero aparte para poder envolverlo ENTERO con flock
# (ver el .service): antes 'flock -n lock true' solo comprobaba el lock un instante y soltaba el
# candado antes de tocar el modulo/supplicant, asi que si qvadis-wifi (scan/connect) tomaba el
# lock mientras este script esperaba los 12s, el modprobe/restart corria igual a mitad de un
# cambio de red en curso: justo la colision que el candado decia evitar.
#
# Dos averias: no asociado, o asociado SIN pasar datos (visto en la placa como causa probable de un corte:
# el panel decia "Conectado, -48 dBm" y no respondia en la red). La segunda solo se juzga si el router ha
# respondido al ping desde el arranque (hay routers que no responden: no se reiniciaria sin motivo). Vale para
# ESE router en ESA red (SSID): si se cambia, el nuevo tiene que haber respondido alguna vez.
set -u
. /usr/local/sbin/qvadis-apply-verify.sh
/usr/local/sbin/qvadis-net-diag.sh 2>/dev/null || true   # solo anota
SEEN=/run/qvadis-gw-visto      # ultimo router que ha respondido en este arranque: linea 1 IP, linea 2 SSID
FAILS=/run/qvadis-gw-fallos    # pasadas seguidas sin respuesta
gw_ok() { gw=$(qv_gw_ip wlan0); [ -n "$gw" ] && ping -c1 -W2 "$gw" >/dev/null 2>&1; }
assoc=0
for i in $(seq 1 12); do
  st=$(/usr/sbin/wpa_cli -i wlan0 status 2>/dev/null)
  echo "$st" | grep -q wpa_state=COMPLETED && { assoc=1; ssid=$(echo "$st" | sed -n 's/^ssid=//p'); break; }
  sleep 1
done
if [ "$assoc" = 1 ]; then
  # varios intentos solo si una caida puede acabar en reinicio: mientras, los candados dejan el panel en "busy"
  tries=6; [ -e "$SEEN" ] || tries=1
  for i in $(seq 1 $tries); do
    gw_ok && { printf '%s\n%s\n' "$gw" "$ssid" > "$SEEN"; rm -f "$FAILS"; exit 0; }
    [ "$i" = "$tries" ] || sleep 3
  done
  [ -e "$SEEN" ] || exit 0
  # sin ruta ($gw vacio) cuenta como caida; en OTRA red o con OTRO router que nunca ha respondido, no
  [ "$ssid" = "$(sed -n 2p "$SEEN")" ] || exit 0
  [ -z "$gw" ] || [ "$gw" = "$(sed -n 1p "$SEEN")" ] || exit 0
  n=$(( $(cat "$FAILS" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$FAILS"
  # 3 intentos seguidos; despues solo 1 de cada 15 pasadas (~30 min): si lo caido es el router, no insistir
  [ "$n" -le 3 ] || [ $((n % 15)) -eq 0 ] || exit 0
  logger -t qvadis-wifi-reset "asociado pero el router no responde ($n): reinicio la WiFi"
fi
systemctl stop wpa_supplicant@wlan0
/sbin/modprobe -r rtl8xxxu
sleep 2
/sbin/modprobe rtl8xxxu
sleep 2
systemctl start wpa_supplicant@wlan0
# modprobe -r/+ destruye y recrea el netdev wlan0: qvadis-wifi-powersave.service es oneshot y no
# vuelve a correr solo (ya esta "active (exited)" de antes), asi que el ahorro de energia del
# kernel se reactiva en la interfaz nueva. Lo reaplicamos aqui mismo tras recrearla.
/sbin/iw dev wlan0 set power_save off 2>/dev/null || true
