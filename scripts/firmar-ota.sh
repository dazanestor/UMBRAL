#!/bin/bash
# Firma la version que se va a publicar: las pantallas solo instalan lo firmado con la clave de
# deploy/etc/qvadis-ota.pub. La clave PRIVADA no va nunca en el repositorio; guarda una copia.
#   scripts/firmar-ota.sh --nueva-clave   crea la clave (una sola vez) y escribe la publica en deploy/
#   scripts/firmar-ota.sh                 genera MANIFEST y MANIFEST.sig (despues: git add + commit)
#   scripts/firmar-ota.sh --comprobar     comprueba que lo firmado coincide con el arbol actual
set -euo pipefail
cd "$(dirname "$0")/.."
KEY="${UMBRAL_OTA_KEY:-$HOME/.config/umbral/ota.key}"
PUB=deploy/etc/qvadis-ota.pub
manifest(){ git ls-files -z VERSION deploy | LC_ALL=C sort -z | xargs -0 sha256sum; }
sueltos(){ git ls-files --others --exclude-standard deploy; }
# los hashes se calculan sobre el arbol de trabajo: si hay cambios sin anadir, el commit no seria lo firmado
sin_anadir(){ git diff --name-only -- deploy VERSION; }
case "${1:-}" in
  --nueva-clave)
    [ ! -e "$KEY" ] || { echo "ya existe $KEY: no se sobrescribe"; exit 1; }
    mkdir -p "$(dirname "$KEY")"; ( umask 077; openssl genpkey -algorithm ed25519 -out "$KEY" )
    openssl pkey -in "$KEY" -pubout -out "$PUB"; echo "clave privada: $KEY (haz una copia)"; echo "clave publica: $PUB" ;;
  --comprobar)
    [ -z "$(sueltos)" ] || { echo "ficheros sin anadir a git en deploy/:"; sueltos; exit 1; }
    [ -z "$(sin_anadir)" ] || { echo "cambios sin anadir (git add) en:"; sin_anadir; exit 1; }
    openssl pkeyutl -verify -pubin -inkey "$PUB" -rawin -in MANIFEST -sigfile MANIFEST.sig >/dev/null
    cmp -s <(manifest 2>/dev/null) MANIFEST || { echo "el arbol ha cambiado desde la firma: ejecuta scripts/firmar-ota.sh"; exit 1; }
    echo "firma correcta" ;;
  "")
    [ -f "$KEY" ] || { echo "no encuentro la clave privada en $KEY"; exit 1; }
    [ -z "$(sueltos)" ] || { echo "anade antes a git estos ficheros:"; sueltos; exit 1; }
    [ -z "$(sin_anadir)" ] || { echo "haz antes git add de estos cambios:"; sin_anadir; exit 1; }
    cmp -s <(openssl pkey -in "$KEY" -pubout) "$PUB" || { echo "la clave privada no corresponde a $PUB"; exit 1; }
    manifest > MANIFEST
    openssl pkeyutl -sign -inkey "$KEY" -rawin -in MANIFEST -out MANIFEST.sig
    echo "firmado: $(wc -l < MANIFEST) ficheros" ;;
  *) echo "uso: firmar-ota.sh [--nueva-clave|--comprobar]"; exit 2 ;;
esac
