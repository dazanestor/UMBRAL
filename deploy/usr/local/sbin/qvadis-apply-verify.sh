#!/bin/bash
# qvadis-apply-verify.sh - Biblioteca SOURCEADA (no se ejecuta sola) por qvadis-wifi, qvadis-net y qvadis-ota.
# Antes el patron "aplicar -> verificar -> si falla, revertir y reaplicar" estaba reimplementado
# a mano en 3 sitios (connect de qvadis-wifi, dhcp y static de qvadis-net): aqui queda en un solo
# lugar para que un futuro cambio en ese patron no haya que repetirlo ni se pueda olvidar en uno
# de los sitios.
#
# Contrato: quien llama ya ha escrito la configuracion NUEVA en "$CONF" y, si habia una anterior,
# la ha copiado a "$CONF.qvbak" ANTES de sobrescribir (ese paso varia poco entre casos como para
# ganar factorizandolo, y asi el candado de "quien escribe que" queda claro en cada script).
#
# Uso:
#   qv_apply_verify_or_revert <fichero_config> <funcion_aplicar> <funcion_verificar>
# funcion_aplicar: sin argumentos, aplica la config ya escrita (reinicia un servicio, recarga...).
# funcion_verificar: sin argumentos, devuelve 0 si la config aplicada funciona; puede imprimir algo
#   por stdout al tener EXITO (p.ej. la IP obtenida), que el llamador captura envolviendo la
#   llamada a qv_apply_verify_or_revert en "$(...)" (ver verify_connect en qvadis-wifi). En el
#   camino de revert esa salida se descarta (se llama con stdout a /dev/null), asi que no hace
#   falta ninguna variable global para sacar el dato.
# Devuelve 0 si verifico bien (y ya borro el .qvbak); 1 si hubo que revertir (y ya esta revertido
# y reaplicado, mejor esfuerzo).
qv_apply_verify_or_revert() {
  local conf="$1" apply_fn="$2" verify_fn="$3"
  "$apply_fn"
  if "$verify_fn"; then rm -f "$conf.qvbak"; return 0; fi
  [ -f "$conf.qvbak" ] && mv -f "$conf.qvbak" "$conf"
  "$apply_fn"
  "$verify_fn" >/dev/null 2>&1
  return 1
}

# Para los subcomandos que cambian la red: uno a la vez (candado $1; "ERR busy" y salida 3 si esta cogido) y sin
# cortarse a medias. Si quien llama se cansa de esperar, sudo reenvia SIGTERM y la configuracion mala se quedaria
# puesta sin revertir (la placa solo tiene WiFi): trap '' = ignorar hasta terminar.
qv_lock_uncut() { exec 9>"$1"; flock -n 9 || { echo "ERR busy"; exit 3; }; trap '' HUP INT TERM PIPE; }

# Puerta de enlace de la ruta por defecto (de una interfaz, o global sin argumento)
qv_gw_ip() { ip -4 route show default ${1:+dev "$1"} 2>/dev/null | awk '/default/{print $3; exit}'; }

# qv_gw_ping_ok [interfaz] [timeout_ping_segundos]: hay puerta de enlace y responde al ping
qv_gw_ping_ok() {
  local gw
  gw=$(qv_gw_ip "${1:-}")
  [ -n "$gw" ] && ping -c1 -W"${2:-1}" "$gw" >/dev/null 2>&1
}
