# why-log

- 2026-12-13: Created ammonite-sound-nanny 0.1.0-1 after Tower5810 audio came out of an unexpected device (default sink was the Radeon HDMI output at inspection time). David asked for a top-panel nanny that switches and watchdogs the output port, shows GNOME's device icons, lists all outputs, and has a Pause toggle.
- 2026-12-27 (Indiana, webaugur/ammonite#71): ammonite-sound-nanny 0.2.0-1 follows intentional profile changes on the same card instead of reverting live AC-3/DTS back to iec958-stereo, persists preferred-card and preferred-profile across logout/login/replug, falls back to iec958-stereo if a surround profile fails to start, and coordinates with ammonite-preferred-audio (~/.local/state/ammonite-preferred-audio/state.json).
