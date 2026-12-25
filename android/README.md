# vnsite para tablet Android (spike)

Cuarta modalidad de vnsite, solo para tablet: la misma idea que la app
GTK (.deb) y la de Windows (Tauri), una ventana monousuario sin
contraseña con el cliente web de siempre y la libreta local. No está
pensada para teléfono: el manifiesto declara pantallas grandes
(`requiresSmallestWidthDp=600`) y el diseño es libreta lateral +
escritorio remoto, que en móvil no cabe.

Estado: **spike en rama, sin mergear**. Valida que IronRDP WASM y noVNC
respiran en el WebView de Android con un puente nativo mínimo. SSH
queda fuera de esta primera vuelta.

## Por qué Kotlin nativo y no Tauri Mobile

En Windows y Linux el backend Node va empaquetado junto a la ventana.
En Android no hay sidecar Node viable, así que el backend hay que
reescribirlo en nativo en cualquier caso. Tauri Mobile añadiría Rust,
NDK y su capa de plugins para acabar escribiendo el mismo puente en
Rust. En Kotlin, en cambio, todo lo necesario es de la plataforma:

- `WebView` con WebAssembly para IronRDP y canvas para noVNC.
- `Socket` para el TCP crudo de VNC y `SSLSocket` para el TLS de RDP,
  con la cadena de certificados que RDCleanPath debe devolver.
- Android KeyStore para cifrar las contraseñas de la libreta en reposo.
- Sin AndroidX ni dependencias de terceros: solo JUnit en tests.

## Arquitectura

```
Tablet
└── App vnsite (Kotlin)
    ├── WebView ── http://127.0.0.1:<puerto libre>/   (solo loopback)
    └── LocalServer (Kotlin, en el mismo proceso)
        ├── Estáticos desde assets: public/ + noVNC + IronRDP WASM + xterm
        │   (copiados en compilación, mismas rutas que server.js)
        ├── API monousuario: /api/me, /api/entries, /api/groups,
        │   export/import de libreta, preferencias
        ├── /websockify  WebSocket <-> TCP        (VNC)
        ├── /rdp         WebSocket <-> RDCleanPath + TLS  (RDP)
        └── /ssh         cerrado con motivo claro (fuera del spike)
    Libreta: libreta.json en el almacenamiento privado de la app,
    secretos cifrados AES-GCM con clave del Android KeyStore.
```

El cliente web no se toca: el servidor interno inyecta `/tablet.css`
al servir el índice (libreta lateral de 320px, objetivos táctiles de
44px, barra adaptable en vertical) y el resto es el `public/` de
siempre. Como el origen es loopback, es contexto seguro y WebCrypto
funciona para la exportación cifrada de la libreta, igual que en el
.deb.

Qué hace cada archivo:

- `MainActivity.kt` — ventana WebView, enlaces externos al navegador,
  pantalla encendida durante la sesión.
- `LocalServer.kt` — HTTP loopback, API, estáticos y upgrade WebSocket.
- `WebSocket.kt` — RFC 6455 mínimo del lado servidor.
- `Bridges.kt` — puentes VNC (TCP) y RDP (RDCleanPath + TLS).
- `RdcleanPath.kt` — DER y negociación X.224, puerto fiel de
  `rdp-proxy.js` con tests contra vectores generados por el código Node.
- `AddressBook.kt` — libreta local, grupos, export/import v1 y cifrado.

## Qué está verificado y qué no

Verificado sin tablet:

- El DER de RDCleanPath y el parseo de negociación coinciden byte a
  byte con `rdp-proxy.js` (tests JVM en `app/src/test/`).
- Las rutas, formas JSON de la API y mensajes de error replican
  `server.js` en modo monousuario; el cliente compartido no necesita
  cambios.
- El manifiesto limita la app a pantallas >= 600dp.

Sin verificar hasta probarlo en una tablet real:

- Que el WebView de la tablet ejecute IronRDP WASM (4,9 MB) con
  rendimiento suficiente y que CredSSP/NLA complete contra un PC real.
- Que noVNC pinte y responda bien al tacto, ratón Bluetooth y teclado.
- El handshake TLS de RDP con `SSLSocket` y la cadena devuelta.
- Portapapeles, pantalla completa, rotación y sesiones en segundo plano
  (si Android mata el proceso, la sesión cae: no hay servicio en
  primer plano en el spike).
- La compilación del APK: el entorno donde se preparó el spike no
  tenía JDK ni Android SDK, así que el código Kotlin no se ha
  compilado todavía. Es el primer paso al retomarlo.

## Compilar el APK

Requisitos: JDK 17, Android SDK con plataforma 35 y build-tools,
Node para `npm ci`. En la máquina de desarrollo de Jon
(omarchy-huawei) ya hay JDK y SDK de Arnold; basta la plataforma 35.

```bash
# En la raíz del repo, en la rama del spike
npm ci
cd android
# El wrapper de Gradle no va en el repo (binario): generarlo una vez
# si hay Gradle instalado, o copiar gradlew + gradle/wrapper/ de Arnold.
gradle wrapper --gradle-version 8.11.1   # solo la primera vez
./gradlew assembleDebug
# APK en app/build/outputs/apk/debug/app-debug.apk
./gradlew testDebugUnitTest              # tests del DER
```

Instalar en la tablet con depuración USB:

```bash
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

O copiar el APK a la tablet e instalarlo a mano (permitir orígenes
desconocidos). Es un APK de depuración, sin firmar para tienda.

## Lista de pruebas en la tablet

1. La app abre, intro y libreta lateral visibles, sin login.
2. VNC contra un PC real: conecta, pinta, ratón y teclado responden,
   calidad y pantalla completa funcionan.
3. RDP con credenciales (NLA): conecta directo.
4. RDP sin credenciales contra un PC que exige NLA: aparece el diálogo
   de credenciales y reintenta, igual que en escritorio.
5. RDP sin credenciales contra un PC que no exige NLA: se ve su logon.
6. Libreta: crear PC y grupo, guardar contraseña, cerrar y reabrir la
   app, la libreta sigue ahí y conecta con lo guardado.
7. Exportar la libreta e importarla en el .deb o la webapp.
8. Rotar la tablet y cambiar de app y volver: qué pasa con la sesión.
9. Teclado y ratón Bluetooth: clic derecho, rueda, Ctrl+Alt+Supr.

## Fuera del spike, para después

- SSH/SFTP/Terminal sync: necesita librería SSH en Android
  (sshj o JSch) y portar `ssh.js`; el terminal xterm ya viaja en los
  assets.
- Servicio en primer plano para que Android no mate sesiones.
- Guardar la libreta exportada con el selector de archivos del sistema
  (Storage Access Framework) en vez de la descarga del WebView.
- Icono propio, firma release y, si se quiere tienda, ficha de tablet.
- Interacción táctil fina: trackpad virtual, zoom con pinza en VNC/RDP.
