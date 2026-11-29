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
# ESE router: si se cambia de red, el nuevo tiene que haber respondido alguna vez.
set -u
# Tampoco se interviene a mitad de un cambio de IP (qvadis-net)
exec 8>/run/qvadis-net.lock; flock -n 8 || exit 0
SEEN=/run/qvadis-gw-visto      # IP del ultimo router que ha respondido en este arranque
FAILS=/run/qvadis-gw-fallos    # pasadas seguidas sin respuesta
gw_ok() {
  gw=$(ip -4 route show default dev wlan0 2>/dev/null | awk '/default/{print $3; exit}')
  [ -n "$gw" ] && ping -c1 -W2 "$gw" >/dev/null 2>&1
}
assoc=0
for i in $(seq 1 12); do
  /usr/sbin/wpa_cli -i wlan0 status 2>/dev/null | grep -q wpa_state=COMPLETED && { assoc=1; break; }
  sleep 1
done
if [ "$assoc" = 1 ]; then
  for i in $(seq 1 6); do
    gw_ok && { echo "$gw" > "$SEEN"; rm -f "$FAILS"; exit 0; }
    sleep 3
  done
  [ -e "$SEEN" ] || exit 0
  # sin ruta ($gw vacio) cuenta como caida; con OTRO router que nunca ha respondido, no
  [ -z "$gw" ] || [ "$gw" = "$(cat "$SEEN")" ] || exit 0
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
