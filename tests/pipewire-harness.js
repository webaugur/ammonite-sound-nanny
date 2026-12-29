// Driven by tests/pipewire-smoke.sh inside sandbox-gui.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';
import {NannyBackend} from '../extension/backend.js';

const src = Gio.SettingsSchemaSource.new_from_directory(ARGV[0], Gio.SettingsSchemaSource.get_default(), false);
const settings = new Gio.Settings({settings_schema: src.lookup('org.gnome.shell.extensions.ammonite-sound-nanny', false)});
settings.set_int('poll-interval-seconds', 1);
settings.set_string('preferred-device', 'one||');
settings.set_string('preferred-sink', 'one');

const sh = cmd => GLib.spawn_command_line_sync(cmd);
const cur = () => new TextDecoder().decode(sh('pactl get-default-sink')[1]).trim();
const sleep = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { r(); return false; }));
let failed = 0;
const check = (what, got, want) => { const ok = got === want; if (!ok) failed++; print((ok ? 'ok   ' : 'FAIL ') + what + ': ' + got); };

const loop = GLib.MainLoop.new(null, false);
const b = new NannyBackend(settings, () => {});
(async () => {
    await sleep(4000);
    check('metadata monitor attached', b.nanny.monitor, true);
    check('pinned sink enforced at start', cur(), 'one');
    check('state', b.nanny.state, 'watching');
    sh('pactl set-default-sink two');
    await sleep(4000);
    check('external selection kept', cur(), 'two');
    check('external selection adopted', settings.get_string('preferred-sink'), 'two');
    const id = [...b.devices.entries()].find(([, d]) => d.get_description() === 'one')?.[0];
    b.select(id);
    await sleep(4000);
    check('menu selection applied', cur(), 'one');
    check('menu selection pinned', settings.get_string('preferred-sink'), 'one');
    // Simulate drift: pretend 'two' was already configured and move the default.
    b.nanny.configured = 'two';
    sh('pactl set-default-sink two');
    await sleep(5000);
    check('drift corrected', cur(), 'one');
    b.destroy();
    loop.quit();
})().catch(e => { print('FAIL ' + e + '\n' + e.stack); failed++; loop.quit(); });
loop.run();
System.exit(failed ? 1 : 0);
