#!/bin/bash
# Build ammonite-sound-nanny_<version>_all.deb (GNOME Shell 50 extension).
# Needs no root: uses dpkg-deb --root-owner-group. Installs nothing.
set -euo pipefail

cd "$(dirname "$0")"
PKG=ammonite-sound-nanny
UUID=ammonite-sound-nanny@webaugur.com
VERSION=$(sed -n 's/^Version: //p' debian/control)
STAGE=build/${PKG}_${VERSION}_all
EXTD="$STAGE/usr/share/gnome-shell/extensions/$UUID"
OUT=dist

rm -rf build
mkdir -p "$STAGE/DEBIAN" "$EXTD/schemas" "$STAGE/usr/share/doc/$PKG" "$OUT" \
  "$STAGE/usr/bin" "$STAGE/usr/lib/systemd/user/wireplumber.service.wants"
python3 -m py_compile preferred-audio/ammonite-preferred-audio
rm -rf preferred-audio/__pycache__

install -m 644 extension/*.js extension/metadata.json extension/stylesheet.css "$EXTD/"
install -m 644 extension/schemas/*.gschema.xml "$EXTD/schemas/"
glib-compile-schemas --strict "$EXTD/schemas"
chmod 644 "$EXTD/schemas/gschemas.compiled"

install -m 644 debian/control "$STAGE/DEBIAN/control"
echo "Installed-Size: $(du -ks "$STAGE/usr" | cut -f1)" >> "$STAGE/DEBIAN/control"

cat > "$STAGE/usr/share/doc/$PKG/copyright" <<'COPY'
Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
Upstream-Name: ammonite-sound-nanny

Files: *
Copyright: 2026 David L Norris / Ammonite
License: GPL-3+
COPY
install -m 644 README.md "$STAGE/usr/share/doc/$PKG/README.md"

# ammonite-preferred-audio daemon + user unit (webaugur/ammonite#36, ammonite-sound-nanny#2)
install -m 755 preferred-audio/ammonite-preferred-audio "$STAGE/usr/bin/ammonite-preferred-audio"
install -m 644 preferred-audio/ammonite-preferred-audio.service "$STAGE/usr/lib/systemd/user/ammonite-preferred-audio.service"
ln -s ../ammonite-preferred-audio.service "$STAGE/usr/lib/systemd/user/wireplumber.service.wants/ammonite-preferred-audio.service"

find "$STAGE" -type d -exec chmod 755 {} +
find "$STAGE/usr" -type f -exec chmod 644 {} +
chmod 755 "$STAGE/usr/bin/ammonite-preferred-audio"

dpkg-deb --root-owner-group --build "$STAGE" "$OUT/${PKG}_${VERSION}_all.deb"
