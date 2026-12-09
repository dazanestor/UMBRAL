<p align="center">
  <img src="docs/brand/umbral-logo.png" alt="UMBRAL" width="200">
</p>

# UMBRAL — Videoportero Open Source

Firmware y herramientas **Open Source** para reutilizar, reparar y liberar la pantalla de videoportero **Qvadis One** (módulo Raspberry Pi **CM3+ / BCM2837B0**).

Este proyecto sustituye el sistema de fábrica por **Raspberry Pi OS Lite** + una pila propia (kiosco, SIP sin nube, cámara, actualizaciones OTA con rollback y acceso remoto autoalojado), **sin depender de ningún servidor externo**.

> ⚠️ **Proyecto en desarrollo.** Puede contener errores y cambios que rompan la compatibilidad. Úsalo bajo tu propia responsabilidad.
>
> **Sin garantía de ningún tipo.** El autor **NO se hace responsable de ningún daño** (hardware, software, pérdida de datos o de servicio) causado a **cualquier equipo** por el uso de este proyecto. Trabaja **solo sobre equipos de tu propiedad** y haz una copia de seguridad antes de empezar.
>
> Proyecto comunitario **no afiliado** a Qvadis Innova, S.L. "Qvadis", "Fermax", "VDS/ADS" son marcas de sus respectivos titulares.

---

## Índice
1. [Qué hace](#qué-hace)
2. [Capturas](#capturas)
3. [Hardware soportado](#hardware-soportado)
4. [Instalación (liberar un equipo)](#instalación-liberar-un-equipo)
5. [Credenciales y valores por defecto](#credenciales-y-valores-por-defecto)
6. [Guía de usuario (la pantalla)](#guía-de-usuario-la-pantalla)
7. [Emparejar móviles](#emparejar-móviles)
8. [App móvil (UMBRAL)](#app-móvil-umbral)
9. [Acceso remoto (fuera de casa)](#acceso-remoto-fuera-de-casa)
10. [Home Assistant](#home-assistant)
11. [Actualizaciones (OTA A/B)](#actualizaciones-ota-ab)
12. [Seguridad](#seguridad)
13. [Arquitectura (para desarrolladores)](#arquitectura-para-desarrolladores)
14. [Estructura del repo](#estructura-del-repo)
15. [Limitaciones y hoja de ruta](#limitaciones-y-hoja-de-ruta)
16. [Licencia y créditos](#licencia-y-créditos)

---

## Qué hace

- **Pantalla táctil** 800×480, en **vertical u horizontal** (se elige en Ajustes), con kiosco a pantalla completa.
- **Aviso en pantalla**: si falta la WiFi o el registro de llamadas, aparece una **franja roja** arriba, en vertical y en horizontal, hasta que se recupera.
- **Videoportero**: cuando llaman desde la calle **suena en la pantalla y en los móviles** a la vez; se contesta en cualquiera, se habla y **se abre la puerta**.
- **Llamadas recientes** con **foto del visitante** (autocaptura al sonar; se guardan **30 días**).
- **Cámara IP externa opcional** — el equipo **no incluye cámara**; hay que instalar una **cámara IP** (en la puerta/calle). Admite **MJPEG**, **snapshot JPEG por HTTP** o **RTSP** (transcodificado en la placa con ffmpeg). Añadir una cámara convierte el portero (solo audio) en un **videoportero completo**: la imagen aparece en Inicio y de fondo en la llamada (panel y app). Si no hay cámara, se muestra **el tiempo**.
- **Puertas**: principal + auxiliar (relé) por GPIO, cada una con el **nombre que quieras**.
- **Ajustes en pantalla** (teclado táctil): WiFi (con búsqueda), fecha/hora (auto o manual), brillo/apagado por inactividad y proximidad, volumen, **tono del timbre** y micrófono, PIN, No molestar, acceso remoto/DDNS, actualizaciones.
- **Emparejar móviles** desde la pantalla: cada emparejamiento crea una **cuenta SIP** nueva con su **QR**.
- **Home Assistant** (opcional, por MQTT): timbre, última foto, última llamada y No molestar; la puerta solo si lo permites.
- **Acceso remoto** autoalojado (SIP‑TLS cifrado, HTTPS con token, push FCM) para contestar y abrir desde fuera de casa.
- **Actualizaciones OTA A/B** con **rollback automático** (si una actualización falla, el equipo vuelve solo a la versión anterior). Incluye subir de versión el propio sistema operativo.

---

## Capturas

Pantallas reales del panel (datos de ejemplo):

| Inicio | Actividad | Ajustes |
|:---:|:---:|:---:|
| ![Inicio](docs/screenshots/01-inicio.png) | ![Actividad](docs/screenshots/02-actividad.png) | ![Ajustes](docs/screenshots/03-ajustes.png) |
| **Volúmenes** | **Pantalla** | **No molestar** |
| ![Volúmenes](docs/screenshots/04-volumenes.png) | ![Pantalla](docs/screenshots/05-pantalla.png) | ![No molestar](docs/screenshots/06-no-molestar.png) |

Con cámara configurada — panel:

| Inicio con cámara | Llamada |
|:---:|:---:|
| ![Inicio con cámara](docs/screenshots/07-inicio-camara.png) | ![Llamada en el panel](docs/screenshots/08-llamada-camara.png) |

Modo horizontal (800×480):

| Inicio | Ajustes |
|:---:|:---:|
| ![Inicio en horizontal](docs/screenshots/13-horizontal-inicio.png) | ![Ajustes en horizontal](docs/screenshots/14-horizontal-ajustes.png) |

App móvil (Android):

| Inicio | Actividad | Ajustes | Llamada entrante |
|:---:|:---:|:---:|:---:|
| ![App inicio](docs/screenshots/09-app-inicio.png) | ![App actividad](docs/screenshots/11-app-actividad.png) | ![App ajustes](docs/screenshots/12-app-ajustes.png) | ![App llamada](docs/screenshots/10-app-llamada.png) |

---

## Hardware soportado

- **Qvadis One** con módulo **CM3+ (BCM2837B0)**, panel HDMI 800×480 y táctil **Goodix**.
- Audio: 2× tarjetas USB **C‑Media** (altavoz + micro, full‑dúplex).
- WiFi: **RTL8723BU** (interno de la placa portadora). Es un combo WiFi+Bluetooth; el **Bluetooth se deshabilita** a propósito (no se usa y su coexistencia en 2.4 GHz desestabiliza el WiFi).
- Retroiluminación en **GPIO7** (PWM invertido). Puertas en **GPIO24** (principal) y **GPIO26** (auxiliar). Timbre en **GPIO25**. Presencia (PIR) en **GPIO9**.

> El **adaptador QDS** (Qvadis DS Adapter) es un **módulo físico externo**, específico de los porteros **Fermax ADS/VDS** (solo audio). Su integración **todavía no está soportada** (ver [Limitaciones y hoja de ruta](#limitaciones-y-hoja-de-ruta)).

---

## Instalación (liberar un equipo)

La liberación se hace **por SSH, sin hardware adicional**. Dos pasos:

### 1) `liberar.sh` — del sistema de fábrica a Raspberry Pi OS
En un equipo de fábrica accesible por SSH, instala Raspberry Pi OS Lite en la partición libre y conmuta el arranque.

> 🔑 **Acceso al equipo de fábrica (SSH):** la liberación necesita acceso *root* por SSH al sistema de stock. Las **credenciales/clave de servicio NO se incluyen en este repositorio** (son parte del firmware propietario y una misma clave podría abrir equipos de otras personas). Cada usuario debe **conseguirlas por sus propios medios** —hilos y foros de la comunidad, grupos de Telegram, etc.— y usarlas **únicamente en equipos de su propiedad**. Como alternativa sin esa clave: acceso físico a la eMMC con **IO board + `rpiboot`** para resetear la contraseña en `/etc/shadow` o añadir tu propia clave SSH.

Primero se prepara un **paquete** en tu PC (la pantalla de fábrica no puede con la imagen completa):

```bash
# En tu PC (necesita Docker, sfdisk y xz; no hace falta sudo):
scripts/preparar-rpios.sh 2026-xx-xx-raspios-trixie-armhf-lite.img.xz rpios-bundle.tar
# Copia el paquete y este repo a la pantalla (scp) y, EN la pantalla:
sudo BUNDLE=/ruta/rpios-bundle.tar ./liberar.sh
```

`liberar.sh` te pide la contraseña del usuario `pi` y tu WiFi, y deja la pantalla lista para entrar por SSH (la placa **no tiene Ethernet**: sin WiFi no podrías entrar). Tras reiniciar (tarda ~1 min), entra con **`pi`** y **la contraseña que escribiste** (no se guarda en ningún sitio: apúntala): `ssh pi@raspberrypi.local` o la IP que tu router le asigne. Después sigue con el paso 2.

> **Estado:** `liberar.sh` se ha probado en una pantalla de fábrica real.

> ⚠️ **Operación de ida.** El boot (p1) es compartido: al poner el firmware de RPi OS, el sistema de fábrica deja de arrancar. **Haz un backup completo antes** (desde tu PC):
> ```bash
> ssh root@<ip-de-la-pantalla> 'dd if=/dev/mmcblk0 bs=4M | gzip -1' > qvadis-backup.img.gz
> ```
> La recuperación de un arranque roto requiere `rpiboot` + IO board.

### 2) `install.sh` — provisionar la pila Qvadis
Ya con Raspberry Pi OS Lite arrancado en la placa, desde la raíz de este repo:

```bash
sudo ./install.sh                      # interactivo (pregunta WiFi, SIP, PIN, zona)
sudo ./install.sh --answers config.local --yes   # desatendido (ver config.local.example)
```

> 🔒 **PIN de fábrica:** el instalador pregunta el PIN del panel y, si lo dejas vacío (o en modo desatendido sin `PANEL_PIN`), queda en **`1234`**. Como **Ajustes siempre exige PIN**, recuerda la contraseña y **cámbiala tras instalar** (Ajustes → Seguridad · PIN).

Instala dependencias, copia todo, configura panel/arranque, genera el certificado TLS, habilita servicios y monta el esquema **A/B** (segundo slot para el OTA). Reinicia y queda el videoportero funcionando.

**Se puede volver a ejecutar** (por ejemplo, para actualizar) sin perder la configuración ya hecha (WiFi, claves, PIN…).

Banderas: `--no-ab` (sin A/B), `--no-reboot`, `--yes`, `--answers FICHERO`.

---

## Credenciales y valores por defecto

El repositorio **no contiene contraseñas reales** (solo *placeholders* `CHANGE_ME`). Los secretos se fijan al instalar y puedes **personalizarlos**. Resumen de lo que trae de serie y dónde cambiarlo:

| Credencial | Valor por defecto | Cómo se fija / cambia |
|---|---|---|
| **PIN de Ajustes** | **`1234`** | Son **4 dígitos**. `install.sh` lo pregunta (vacío = `1234`) y te recuerda cambiarlo al terminar. Cambiar en **Ajustes → Seguridad · PIN**. |
| **Contraseña SIP del panel** (extensión `1000`) | la que pongas en `install.sh` (`SIP_PASS`); **si la dejas vacía se genera una aleatoria** | `config.local` o el asistente. |
| **Contraseña SIP de cada móvil** | **aleatoria** al emparejar | se muestra en el **QR**; no se edita a mano. |
| **WiFi (SSID + clave)** | la que pongas en `liberar.sh` / `install.sh` | **Ajustes → WiFi**, o `config.local`. |
| **Usuario `pi`** (SSH / rescate) | la que escribiste en `liberar.sh`; `install.sh` **no** la cambia | `passwd pi` (cámbiala tras liberar). |
| **Zona horaria** | `Europe/Madrid` | `config.local` (`TZ`) o **Ajustes → Fecha y hora**. |

Para una instalación **desatendida**, copia `config.local.example` → `config.local` y rellena:

```ini
WIFI_SSID="MiWiFi"
WIFI_PASS="mi-contrasena-wifi"
SIP_PASS="contrasena-sip"
PANEL_PIN="1234"
TZ="Europe/Madrid"
```

```bash
sudo ./install.sh --answers config.local --yes
```

> 🔒 **Cambia al menos el PIN (`1234`) y la contraseña del usuario `pi`** tras instalar. Las claves SIP de los móviles ya son aleatorias por emparejamiento.

---

## Guía de usuario (la pantalla)

### Inicio
- **Fecha y hora**, **el tiempo** (según tu ubicación) y, si hay cámara, su imagen.
- **Deslizables de apertura**, uno por puerta y con su nombre, y un botón de llamada a su lado.
- En horizontal, la mitad izquierda lleva la hora, el tiempo y las aperturas, y la derecha la cámara (o la previsión si no hay cámara).

### Cuando llaman a la puerta
Aparece una tarjeta **a pantalla completa** con el **vídeo de la cámara** de fondo (si hay): **Atender**, **Rechazar** y **Abrir**. Suena a la vez en los **móviles emparejados** y contesta quien lo haga primero. Durante la llamada puedes **Silenciar** tu micrófono (la calle deja de oírte), **Abrir** la puerta, **Colgar** o **hacer una Foto**. Si **atiendes en la pantalla**, se **corta la llamada a los móviles** (y al revés).

### Ajustes
Toca el icono de ajustes. Todo se escribe con el **teclado en pantalla**.

> 🔒 **Ajustes está protegido por PIN.** El firmware se instala con un **PIN de fábrica `1234`**, por lo que **Ajustes pide el PIN siempre** (es la entrada a toda la configuración; dentro no se vuelve a pedir). **Cámbialo en la primera instalación** (Ajustes → Seguridad · PIN).
- **WiFi**: muestra la red conectada; **Buscar redes** y cambiar escribiendo nombre + contraseña.
- **Fecha y dispositivo**: hora automática (NTP) o **manual** si la desactivas; info del equipo.
- **Pantalla**: brillo, apagado por inactividad, despertar por proximidad (PIR) y **orientación** (vertical u horizontal): elige *Horizontal* si instalas la pantalla apaisada; el cambio es inmediato y el diseño se reorganiza (menú a la izquierda y contenido en columnas).
- **Volumen** (reproduce un tono al ajustar), **tono del timbre** (8 tonos de uso libre; suenan al elegirlos) y **micrófono** (volumen + prueba).
- **Seguridad · PIN**: cambia el PIN. **De fábrica es `1234`** y, como el firmware siempre trae PIN, **la entrada a Ajustes lo pide siempre**. Cámbialo al instalar.
- **No molestar**: silencia el timbre (manual o por horario).
- **Móviles emparejados**: lista de móviles y **Emparejar** (QR). Quitar con la ✕.
- **Puertas**: pon nombre a la puerta principal y a la auxiliar, y activa la auxiliar (relé) si la tienes. Los nombres salen en Inicio, en la cámara, en las llamadas y en Home Assistant; al activar la auxiliar aparece su deslizable en Inicio.
- **Cámara**: opcional y **externa** (el equipo no trae cámara). Pega la **URL del stream** de una **cámara IP**: **MJPEG**, **snapshot JPEG por HTTP** o **RTSP** (se transcodifica en la placa). Con cámara, la imagen se ve en Inicio y de fondo al llamar — convierte el portero en un **videoportero completo**. Sin cámara, Inicio muestra el tiempo.
- **Acceso remoto**: dominio/DDNS, IP pública y estado del push (ver abajo).
- **Home Assistant**: conecta la pantalla con tu Home Assistant (opcional, ver abajo).
- **Actualización**: buscar/instalar actualizaciones; interruptor para desactivarlas.

---

## Emparejar móviles

**Ajustes → Móviles emparejados → Emparejar móvil** (Ajustes ya pide el PIN al entrar):
1. Escribe un nombre (p. ej. "Móvil de Ana").
2. Se crea una **cuenta SIP nueva** (extensión 1001, 1002… con contraseña aleatoria) y aparece un **QR + credenciales** (Servidor, Puerto, Usuario, Contraseña).
3. Configura un softphone (Linphone/Zoiper) con esos datos, **o** la app Android **UMBRAL** (en [`android/`](android/)), que **escanea el QR** y se autoconfigura.

El móvil entra automáticamente en el **grupo de llamada**: sonará cuando llamen a la puerta. Cada móvil se puede **quitar** con la ✕ (te pedirá el PIN). El QR con las credenciales se cierra solo a los 2 minutos.

---

## App móvil (UMBRAL)

App Android nativa que convierte el móvil en un telefonillo del videoportero. Código en [`android/`](android/).

- **Descarga (APK):** [**umbral.apk** (última Release)](https://github.com/dazanestor/UMBRAL/releases/latest/download/umbral.apk) — *release* firmada para `arm64‑v8a`. Instálalo activando *"orígenes desconocidos"* en el móvil.
- **Qué hace:** recibe la llamada a pantalla completa con el **vídeo de la cámara** de fondo, **atender/colgar/abrir**, manos libres y silencio; **abrir con huella/PIN**; historial con fotos que se **amplían con los dedos** y se pueden **guardar o compartir**; **hacer una foto** con la cámara del portero; la **puerta auxiliar** (si está activada); **instalar las actualizaciones de la pantalla** (con aviso cuando hay una nueva); y un **widget** de apertura rápida. Sigue registrada (servicio en primer plano) con **push FCM** de respaldo.
- **Emparejar:** **Ajustes → Móviles emparejados → Emparejar** en el panel y **escanea el QR** con la app; se autoconfigura (cuenta SIP, puertos, dominio y huella del certificado).
- **Compilar / push propio:** ver [**Compilar la app**](#compilar-la-app-e-instalar-el-push-firebase) más abajo.
- **Licencia:** la app y el APK están bajo **GPLv3** (enlazan Linphone GPLv3) — ver [`android/LICENSE`](android/LICENSE).

> La app de fábrica de Qvadis (nube cerrada) **no** sirve; UMBRAL la sustituye y habla solo con **tu** placa.

### Compilar la app e instalar el push (Firebase)

La app **no incluye `google-services.json`** (es la configuración de *tu* proyecto Firebase; cada usuario usa el suyo). Para compilarla **con notificaciones push**:

1. **Crea un proyecto** en [Firebase Console](https://console.firebase.google.com) (gratis).
2. **Añade una app Android** con el *package name* exacto **`es.qvadis.app`**.
3. **Descarga `google-services.json`** y colócalo en **`android/app/google-services.json`**.
4. En la **placa**, coloca la *service account* de **ese mismo** proyecto en **`/var/lib/qvadis/fcm-service-account.json`** (es lo que usa el panel para enviar el push). Se genera en Firebase → *Configuración del proyecto* → *Cuentas de servicio* → *Generar nueva clave privada*.
5. **Compila** (la primera vez descarga JDK 17 + Gradle portables):

```bash
cd android
./build.sh           # APK de depuración, instalable: app/build/outputs/apk/debug/app-debug.apk
./build.sh release   # APK de release (requiere tu propio keystore de firma)
```

**Notas:**
- Sin `google-services.json`, el plugin de Google de Gradle **falla al compilar**: créalo primero. Sin la *service account* en la placa, el push queda desactivado pero el resto funciona en la red local.
- El APK publicado en *Releases* es `arm64-v8a` (procesadores de 64 bits, los habituales).
- Para *release* firmada necesitas tu propio *keystore* (`keytool -genkeypair`); no se incluye el del autor.

---

## Acceso remoto (fuera de casa)

Para contestar y abrir **desde fuera**, sin nube de pago, autoalojado. Resumen:

- **Protocolos expuestos** (los que hay que **reenviar en tu router** hacia la placa):
  - **SIP‑TLS `5061/tcp`** — señalización cifrada; audio **SRTP** (cifrado).
  - **HTTPS `8443/tcp`** — cámara y abrir puerta, **con token** por móvil.
  - **Para el audio de las llamadas**: rango **RTP `10000‑10020/udp`**.
- **Dominio/DDNS**: para tener un nombre fijo aunque tu IP cambie. Con **DuckDNS** (gratis):
  1. Entra en **[duckdns.org](https://www.duckdns.org)** e inicia sesión con una cuenta (Google, GitHub, etc.).
  2. Crea un **subdominio** (p. ej. `tucasa.duckdns.org`) y copia el **token** que te muestra arriba.
  3. En el panel, **Ajustes → Acceso remoto**: elige *DuckDNS*, pon el **dominio** y el **token**. La placa actualizará tu IP pública sola.

  (También admite una URL de actualización genérica de otro proveedor de DDNS.)
- **Certificado TLS**: autofirmado; la **app lo fija por pinning** (no hace falta Let's Encrypt). Su huella se entrega al emparejar.
- **Notificaciones push (FCM)**: al sonar el timbre, la placa despierta la app aunque esté en reposo. Requiere colocar tu `fcm-service-account.json` (de tu proyecto Firebase) en `/var/lib/qvadis/`. Sin él, el push queda desactivado (el resto funciona en LAN).

> **App Android:** la app nativa **UMBRAL** que consume este backend está en [`android/`](android/) (código y guía de compilación propia). Empareja escaneando el QR; recibe la llamada (servicio en primer plano siempre registrado + push FCM de respaldo), habla con manos libres/mute, abre con deslizable, ve la cámara y el historial, y trae un widget de apertura rápida con huella/PIN.

---

## Home Assistant

Es **opcional** y viene **desactivado**. La pantalla se conecta a Home Assistant a través de un servidor **MQTT** (por ejemplo, el complemento *Mosquitto broker*).

1. En Home Assistant, instala el servidor MQTT, activa la integración **MQTT** y crea un usuario con contraseña para la pantalla.
2. En la pantalla: **Ajustes → Home Assistant**. Escribe la dirección del servidor, el usuario y la contraseña, activa **Activar** y pulsa **Guardar**. Debe aparecer **Conectado**.
3. En Home Assistant aparece solo un dispositivo llamado **UMBRAL** con: **Timbre**, **Última foto**, **Última llamada**, **No molestar** y **Conexión**.

- **Abrir la puerta** desde Home Assistant requiere activar además **Permitir abrir la puerta**. Entonces aparece una cerradura con el nombre de tu **puerta principal** que se vuelve a cerrar sola. Ten en cuenta que cualquiera que pueda usar tu servidor MQTT podrá abrirla: protégelo con contraseña. La conexión no va cifrada, así que úsala solo dentro de tu red.
- **La cámara** se añade directamente en Home Assistant, con la misma dirección que usa la pantalla.
- **Alexa y Google Home**: se configuran desde Home Assistant.
- Si desactivas la opción, el dispositivo desaparece de Home Assistant.
- Si tienes la **puerta auxiliar** activada, con el permiso de abrir también aparece como otra cerradura.

---

## Actualizaciones (OTA A/B)

La eMMC tiene **dos slots** iguales (A/B). Una actualización se instala en el **slot inactivo**, se arranca con **tryboot** y solo se promociona si arranca **sano**; si falla, **vuelve sola** al slot anterior. El registro, el WiFi y la configuración se conservan.

- **Ajustes → Actualización**: Buscar / Instalar. Comprobación automática en segundo plano.
- Soporta también **subir de versión el sistema operativo** (`apt full-upgrade` en el slot inactivo, con copia del boot y rollback). Los módulos del kernel se sincronizan a ambos slots para que el rollback siga siendo válido.
- Viene configurada para actualizarse desde este repositorio; si haces un *fork*, cambia el `REPO` en `/etc/qvadis-ota.conf`. Se puede desactivar en Ajustes → Actualización.

- **Desde la app:** cuando hay una versión nueva, la app te avisa y puedes instalarla desde **Ajustes → Actualización de la pantalla** (pide tu huella o PIN). La pantalla se reinicia y tarda unos minutos.
- **Solo se instala lo firmado:** cada versión publicada lleva una firma digital y la pantalla rechaza lo que no coincide con ella. Si haces tu propia copia del proyecto, crea tu clave con `scripts/firmar-ota.sh --nueva-clave` (guarda una copia de la clave privada, que no se sube nunca) y firma cada versión con `scripts/firmar-ota.sh` antes de publicarla.
- **Registro del sistema:** se conserva al reiniciar (hasta 50 MB), para poder investigar cortes. En la pantalla: `journalctl -t qvadis-red` muestra cada dos minutos si llegan los mensajes de la red. Si dejan de llegar (fallo conocido del adaptador WiFi tras renovar el router la clave), la pantalla reconecta la WiFi sola.

Herramienta: `qvadis-ota status|check|update|os-upgrade|confirm|rollback`.

---


## Seguridad

- **Superficie mínima**: solo **5061** (SIP‑TLS) y **8443** (HTTPS) se exponen; la API completa (HTTP 8080) y el control de baresip (4444) quedan en **localhost**.
- **HTTPS con token y allowlist**: en remoto solo pasa un conjunto cerrado de acciones —`abrir puerta`, `cámara`, `snap`, `llamadas`, `device`, `health`, el registro del token push y algunos ajustes del portero (volúmenes, timbre, no molestar)— cada una con el **token** de un móvil emparejado. Todo lo demás → 403.
- **PIN de Ajustes**: toda la configuración (móviles, WiFi, acceso remoto, reinicio, actualización) está detrás del PIN de entrada a Ajustes. **De fábrica `1234` → cámbialo en la instalación.**
- **Firewall nftables** (deny por defecto) y **fail2ban** (jail de Asterisk; SSH **no** se incluye porque **no se expone**).
- **Secretos**: el repo lleva **placeholders** (`CHANGE_ME`, `YOUR_WIFI_SSID`, …); `.gitignore` excluye claves, imágenes y backups.

---

## Arquitectura (para desarrolladores)

- **RPi OS Lite** (kernel 6.18 held), kiosco con **cog (WPE WebKit)** sobre **DRM/KMS** (`vc4-kms-v3d`), UI rotada 270° por CSS en vertical (sin rotar en horizontal).
- **`manager.js`** (Node, sin dependencias, usuario `pi`): backend en `:8080` (HTTP local) y `:8443` (HTTPS remoto). Sirve la UI y la API (puertas por `pigpio`, cámara por `ffmpeg`, tiempo por Open‑Meteo, SIP/estado por Asterisk, OTA, DDNS, push FCM). Config en `/var/lib/qvadis/config.json`.
- **SIP sin nube**: **Asterisk** (canal **PJSIP**; `noload chan_sip`), panel como endpoint `1000` vía **baresip**, móviles dinámicos vía fichero incluido + grupo de llamada por variable `QV_RING`.
- **Audio**: intercom local calle↔pantalla por **PulseAudio** con **cancelación de eco** (webrtc) sobre las dos tarjetas C‑Media (calle/pantalla, resueltas por su **puerto USB físico** para que no se intercambien entre arranques); **baresip** comparte ese audio para las llamadas a móviles. Enables de amplificador/micro por GPIO.
- **Arranque**: `plymouth` (tema *umbral*), backlight por `pigpio` (GPIO7), silencioso.
- **OTA A/B**: `qvadis-ota` + `tryboot` (`cmdline.txt`/`tryboot.txt`), servicio de confirmación.
- **WiFi**: `wpa_supplicant@wlan0` dedicado (NetworkManager no asocia el rtl8xxxu) + servicio que recarga el módulo tras un reinicio en caliente.

---

## Estructura del repo

```
deploy/            Árbol que se copia al equipo (mirror de rutas del sistema)
  opt/qvadis-ui/   manager.js, www/ (UI), sonidos, vendor
  etc/             asterisk, systemd, wpa_supplicant, sudoers, nftables, fail2ban, boot
  usr/local/sbin/  qvadis-wifi, qvadis-net, qvadis-ota
  var/lib/qvadis/  (config/estado en runtime)
android/           App Android UMBRAL (código Kotlin + build.sh)
apk/               umbral.apk (compilado para instalar)
liberar.sh         Stock → Raspberry Pi OS (por SSH, desde el paquete de preparar-rpios.sh)
scripts/preparar-rpios.sh   (en tu PC) imagen de Raspberry Pi OS → paquete para liberar.sh
install.sh         Provisiona la pila Qvadis (+ A/B)
config.local.example  Plantilla de respuestas para install.sh --answers
VERSION            Versión publicada (la OTA compara con ella)
LICENSE, THIRD-PARTY-NOTICES.txt   Licencias del proyecto y de terceros
docs/              Documentación, capturas (docs/screenshots/) y logotipo de marca (docs/brand/)
```

---

## Limitaciones y hoja de ruta

- **App Android nativa (UMBRAL)**: **implementada**, en [`android/`](android/) (Kotlin; Linphone SIP‑TLS/SRTP, OkHttp con pinning, FCM, ZXing). Compila con `android/build.sh` (JDK 17 + Gradle portables) → APK `arm64‑v8a`. Backend completo: SIP‑TLS/SRTP, HTTPS con token + pinning (puerta/cámara), push FCM al sonar, datos de emparejamiento por QR (token, huella del cert, puertos, dominio).
- **QDS (Fermax)**: integración no implementada (requiere el módulo físico).
- **`liberar.sh` e `install.sh`** se han probado en una pantalla de fábrica real. Aun así, la liberación es de ida: si te equivocas con el WiFi, la pantalla queda sin red.
- **Orientación horizontal**: el logo de los primeros segundos del arranque (antes de que cargue la interfaz) sale girado, porque se prepara una sola vez para el montaje vertical.
- **CGNAT**: si tu operador no te da IP pública, el acceso por puertos no funciona; haría falta VPN/malla o un relay (no incluido).

---

## Licencia y créditos

Proyecto comunitario de reparación y reutilización, **sin ánimo de lucro** y sin afiliación con el fabricante original.

**Licencias (por componente):**

- **Pila de la placa** (`manager.js`, `deploy/`, scripts, UI del panel): **[PolyForm Noncommercial License 1.0.0](LICENSE)** — puedes **usar, estudiar, modificar y compartir** libremente **para fines no comerciales**. **Nadie puede cobrar ni vender** productos o servicios basados en esta parte. Es *source-available* **no comercial**.
- **App Android** (`android/`) y el **APK** distribuido: **[GPLv3](android/LICENSE)**.

Componentes de terceros y sus licencias: ver [`THIRD-PARTY-NOTICES.txt`](THIRD-PARTY-NOTICES.txt).

"Qvadis", "Fermax", "VDS/ADS" son marcas de sus respectivos titulares; este proyecto no está afiliado a ellos.
