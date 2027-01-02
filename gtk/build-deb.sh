#!/bin/sh
# Construye vnsite-gtk_<versión>_<arch>.deb para Debian 12/13.
# Uso: gtk/build-deb.sh [versión]   (desde la raíz del repo o desde gtk/)
# Requiere: dpkg-deb, curl, tar, npm (para node_modules de producción).
# Incluye Node 22 LTS oficial: Debian trae Node < 22.5 y vnsite usa
# node:sqlite (DatabaseSync), así el paquete no depende del Node del sistema.
set -eu
VERSION="${1:-0.1.0}"
NODE_VERSION="${NODE_VERSION:-22.14.0}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ARCH="$(dpkg --print-architecture)"
case "$ARCH" in
  amd64) NODE_ARCH=x64 ;;
  arm64) NODE_ARCH=arm64 ;;
  *) echo "Arquitectura no soportada: $ARCH" >&2; exit 1 ;;
esac
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

# Dependencias JS de producción (noVNC, IronRDP WASM, xterm, ws, ssh2).
if [ ! -d "$ROOT/node_modules/@novnc" ]; then
  (cd "$ROOT" && npm ci --omit=dev)
fi

# Node oficial con verificación de checksum.
NODE_TARBALL="node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
curl -fsSL -o "$STAGE/$NODE_TARBALL" \
  "https://nodejs.org/dist/v${NODE_VERSION}/$NODE_TARBALL"
curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" \
  | grep " $NODE_TARBALL\$" > "$STAGE/SHASUMS256.txt"
(cd "$STAGE" && sha256sum -c SHASUMS256.txt)
mkdir -p "$STAGE/pkg/usr/lib/vnsite"
tar -xJf "$STAGE/$NODE_TARBALL" -C "$STAGE/pkg/usr/lib/vnsite"
mv "$STAGE/pkg/usr/lib/vnsite/node-v${NODE_VERSION}-linux-${NODE_ARCH}" \
   "$STAGE/pkg/usr/lib/vnsite/node"
rm -rf "$STAGE/pkg/usr/lib/vnsite/node/include" \
       "$STAGE/pkg/usr/lib/vnsite/node/share"

# Aplicación web (backend + cliente) en /usr/share/vnsite.
mkdir -p "$STAGE/pkg/usr/share/vnsite"
cp "$ROOT/server.js" "$ROOT/db.js" "$ROOT/ssh.js" "$ROOT/mcp.js" "$ROOT/rdp-proxy.js" "$ROOT/address-book-transfer.js" \
   "$ROOT/package.json" "$STAGE/pkg/usr/share/vnsite/"
cp -r "$ROOT/public" "$ROOT/node_modules" "$STAGE/pkg/usr/share/vnsite/"

# Lanzador GTK, entrada .desktop e icono.
mkdir -p "$STAGE/pkg/usr/bin" \
         "$STAGE/pkg/usr/share/applications" \
         "$STAGE/pkg/usr/share/icons/hicolor/scalable/apps"
install -m 0755 "$ROOT/gtk/vnsite_gtk.py" "$STAGE/pkg/usr/bin/vnsite-gtk"
install -m 0644 "$ROOT/gtk/vnsite.desktop" \
  "$STAGE/pkg/usr/share/applications/pro.gutierrez.vnsite.desktop"
install -m 0644 "$ROOT/public/app-icon.svg" \
  "$STAGE/pkg/usr/share/icons/hicolor/scalable/apps/vnsite.svg"

mkdir -p "$STAGE/pkg/DEBIAN"
cat > "$STAGE/pkg/DEBIAN/control" <<EOF
Package: vnsite-gtk
Version: $VERSION
Section: net
Priority: optional
Architecture: $ARCH
Maintainer: Jon Gutierrez <jon.gutierrezlopez@gmail.com>
Depends: python3, python3-gi, gir1.2-gtk-4.0, gir1.2-webkit-6.0 | gir1.2-webkit2-4.1
Description: Cliente VNC, RDP y SSH de escritorio (GTK, monousuario)
 App GTK4 para Debian que embebe el cliente web de vnsite contra su
 backend local en loopback, sin contraseña y con libreta local en
 ~/.local/share/vnsite. Incluye Node 22 (vnsite usa node:sqlite).
EOF

chmod -R a+rX,go-w "$STAGE/pkg"
chmod 0755 "$STAGE" "$STAGE/pkg" "$STAGE/pkg/DEBIAN"
OUT="$ROOT/vnsite-gtk_${VERSION}_${ARCH}.deb"
dpkg-deb --build --root-owner-group "$STAGE/pkg" "$OUT"
echo "Paquete creado: $OUT"
echo "Instalar: sudo apt install $OUT"
