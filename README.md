# ammonite-sound-nanny

GNOME Shell 50 top-panel extension ammonite-sound-nanny@webaugur.com: sound
output switcher and watchdog.

- Panel icon: the active output's system icon (symbolic name from the device's
  Gvc GIcon, the same one GNOME's output dropdown uses), dimmed while paused.
- Menu: status line (Watching / Paused / Waiting for), every output device with
  its icon, label "description - origin", a check on the active one and
  "(pinned)" on the watched one. Clicking switches (change_output) and pins.
- Watchdog: Gvc output-added, output-removed, active-output-update,
  default-sink-changed, state-changed plus a poll every
  poll-interval-seconds (default 2). Switches back to the pinned device when
  it is present and not active. At most one switch per 1.5 s; after 5 failed
  enforcements within 15 s it backs off 10 s.
- First run pins the currently active output.
- GSettings org.gnome.shell.extensions.ammonite-sound-nanny: paused (b),
  preferred-device (s, "description|origin|port"), poll-interval-seconds (i).

Build: run-build -- ./build-deb.sh
