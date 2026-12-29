# ammonite-sound-nanny

GNOME Shell 50 top-panel extension ammonite-sound-nanny@webaugur.com: sound
output switcher and watchdog.

- Panel icon: the active output's system icon (symbolic name from the device's
  Gvc GIcon, the same one GNOME's output dropdown uses), dimmed while paused.
- Menu: status line (Watching / Switching to / Paused / Waiting for / Could not
  switch to), every output device with its icon, label "description - origin",
  a check on the active one and "(pinned)" on the watched one.
- Choosing an output anywhere (this menu, GNOME quick settings, Settings,
  pactl, wpctl) makes it the pinned output. The nanny recognises these choices
  because they change PipeWire's default.configured.audio.sink. Automatic
  fallbacks do not, and the nanny switches back from those.
- Cards are identified by their stable name, such as alsa_card.pci-0000_03_00.1,
  so two cards with the same description are not confused. Outputs whose port
  is unplugged are never selected.
- The chosen card profile is restored at login and replug. Digital (iec958)
  profiles are restored only if the user chose them. If a surround profile
  fails, the nanny falls back to the last stereo profile chosen on that card,
  or to analog stereo.
- Watchdog: at most one switch per 1.5 s. After 5 failed attempts it stops
  until devices change or the user picks an output.
- First run pins the currently active output.
- GSettings org.gnome.shell.extensions.ammonite-sound-nanny: paused,
  preferred-device, preferred-card, preferred-profile, preferred-sink,
  profile-chosen, stereo-profiles, poll-interval-seconds.

Code: extension/logic.js (decisions), extension/backend.js (Gvc, GSettings,
pw-metadata), extension/extension.js (panel UI).

Tests: gjs -m tests/logic-test.js
       ~/.local/bin/sandbox-gui bash tests/pipewire-smoke.sh
Build: run-build -- ./build-deb.sh

## ammonite-preferred-audio

Since 0.3.1-1 this package also ships /usr/bin/ammonite-preferred-audio and
the user unit /usr/lib/systemd/user/ammonite-preferred-audio.service, which is
wanted by wireplumber.service through
/usr/lib/systemd/user/wireplumber.service.wants/. The daemon (originally
webaugur/ammonite#36) remembers, separately for outputs and inputs, the device
that was preferred and makes it the default again when it reconnects. It keeps
its state in ~/.local/state/ammonite-preferred-audio/state.json.

0.3.1-1 (ammonite-sound-nanny#2): the daemon parses the pw-dump --monitor
stream and re-evaluates only when a Node or the "default" Metadata object
changes, when a pending settle/recheck deadline passes, or at a 60 s safety
re-check. PipeWire client churn, including the clients created by its own
one-shot pw-dump, no longer wakes it. SIGTERM stops it promptly.

A user-local copy in ~/.local/bin/ammonite-preferred-audio started by
~/.config/systemd/user/ammonite-preferred-audio.service overrides the packaged
unit, because ~/.config/systemd/user takes precedence over
/usr/lib/systemd/user. Remove the user-local unit and script so only the
packaged daemon runs.
