#!/bin/bash
# Integration smoke test against a private PipeWire with virtual sinks.
# Run: ~/.local/bin/sandbox-gui bash tests/pipewire-smoke.sh
set -u
ulimit -c 0
[ -n "${SANDBOX_GUI_DIR:-}" ] || { echo "run inside sandbox-gui"; exit 2; }
cd "$(dirname "$0")/.."
T=$SANDBOX_GUI_DIR
pids=()
cleanup() {
    for ((i=${#pids[@]}-1; i>=0; i--)); do kill "${pids[$i]}" 2>/dev/null; wait "${pids[$i]}" 2>/dev/null; done
    for m in doc gvfs; do fusermount3 -uz "$XDG_RUNTIME_DIR/$m" 2>/dev/null || true; done
}
trap cleanup EXIT
mkdir -p "$T/schemas"; cp extension/schemas/*.xml "$T/schemas/"; glib-compile-schemas --strict "$T/schemas"
pipewire >"$T/pw.log" 2>&1 & pids+=($!)
sleep 1
wireplumber -p policy >"$T/wp.log" 2>&1 & pids+=($!)
pipewire-pulse >"$T/pulse.log" 2>&1 & pids+=($!)
sleep 2
for s in one two; do pactl load-module module-null-sink sink_name=$s sink_properties=device.description=$s >/dev/null; done
pactl set-default-sink two
sleep 1
GI_TYPELIB_PATH=/usr/lib/gnome-shell LD_LIBRARY_PATH=/usr/lib/gnome-shell timeout 60 gjs -m tests/pipewire-harness.js "$T/schemas"
rc=$?
[ $rc = 0 ] || tail -n 5 "$T"/pw.log "$T"/wp.log "$T"/pulse.log

# Load the extension in a nested headless GNOME Shell.
U=ammonite-sound-nanny@webaugur.com
E=$XDG_DATA_HOME/gnome-shell/extensions/$U
mkdir -p "$E"; cp -r extension/. "$E/"; cp "$T/schemas/gschemas.compiled" "$E/schemas/"
export GSETTINGS_BACKEND=keyfile
gsettings set org.gnome.shell enabled-extensions "['$U']"
gsettings set org.gnome.shell disable-user-extensions false
gsettings set org.gnome.shell disabled-extensions "[]"
gnome-shell --headless --virtual-monitor 1280x720 >"$T/shell.log" 2>&1 & pids+=($!)
sleep 12
gnome-extensions info $U | grep -E 'State' | grep ACTIVE || { echo "FAIL extension not active"; rc=1; }
pactl set-default-sink two; sleep 4
got=$(gsettings --schemadir "$E/schemas" get org.gnome.shell.extensions.ammonite-sound-nanny preferred-sink)
if [ "$got" = "'two'" ]; then echo "ok   gnome-shell extension adopted external selection"; else echo "FAIL gnome-shell preferred-sink=$got"; rc=1; fi
grep -iE 'sound-nanny|JS ERROR' "$T/shell.log" | head -20
[ $rc = 0 ] || tail -n 15 "$T/shell.log"
exit $rc
