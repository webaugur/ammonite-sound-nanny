// Connects the Nanny logic to Gvc, GSettings and PipeWire's default metadata.
// Has no GNOME Shell imports so it can run under plain gjs.
// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gvc from 'gi://Gvc';

import {Nanny, cardKeyFromSink, cardIndexForDevice, parseMetadataLine, parseShortCards} from './logic.js';

const PORT_UNAVAILABLE = 1; // PA_PORT_AVAILABLE_NO on Gvc card ports

function safe(fn, dflt) {
    try {
        const v = fn();
        return v === undefined || v === null ? dflt : v;
    } catch (e) {
        return dflt;
    }
}

export function devicePort(device) {
    const p = safe(() => device.get_port(), '');
    return typeof p === 'string' ? p : (p.port ?? '');
}

export function fingerprint(device) {
    return [device.get_description() ?? '', device.get_origin() ?? '', devicePort(device)].join('|');
}

function launcher(flags) {
    const l = new Gio.SubprocessLauncher({flags});
    l.setenv('LC_ALL', 'C', true);
    return l;
}

export class NannyBackend {
    constructor(settings, onUpdate) {
        this._settings = settings;
        this._onUpdate = onUpdate;
        this.devices = new Map();
        this.activeId = null;
        this.snap = null;
        this._cardNames = new Map();
        this._cardSig = '';
        this._writing = false;
        this._refreshId = 0;
        this._pollId = 0;
        this._monRetryId = 0;
        this._mon = null;
        this._dead = false;
        this._cancel = new Gio.Cancellable();

        this.nanny = new Nanny({
            getPref: () => this.getPref(),
            setPref: p => this._setPref(p),
            isPaused: () => this._settings.get_boolean('paused'),
            setDefault: id => {
                const s = this._control.lookup_stream_id(id);
                if (s)
                    this._control.set_default_sink(s);
            },
            changeOutput: id => {
                const d = this._control.lookup_output_id(id);
                if (d)
                    this._control.change_output(d);
            },
            changeProfile: (index, profile) => {
                const c = this._control.get_cards().find(x => x.get_index() === index);
                if (c)
                    c.change_profile(profile);
            },
            now: () => GLib.get_monotonic_time() / 1000,
            log: msg => console.log(msg),
        });

        this._settingsId = settings.connect('changed', (s, key) => {
            if (key === 'poll-interval-seconds')
                this._restartPoll();
            else if (key === 'paused')
                this.nanny.resetFails();
            else if (!this._writing && ['preferred-device', 'preferred-card', 'preferred-profile', 'preferred-sink'].includes(key))
                this.nanny.externalChange();
            this.schedule();
        });

        const c = this._control = new Gvc.MixerControl({name: 'Ammonite Sound Nanny'});
        const on = (sig, cb) => c.connect(sig, cb);
        this._ids = [
            on('state-changed', () => this.schedule()),
            on('output-added', (ctrl, id) => {
                const d = ctrl.lookup_output_id(id);
                if (d)
                    this.devices.set(id, d);
                this.schedule();
            }),
            on('output-removed', (ctrl, id) => {
                this.devices.delete(id);
                this.schedule();
            }),
            on('active-output-update', (ctrl, id) => {
                this.activeId = id;
                this.schedule();
            }),
            on('default-sink-changed', () => this.schedule()),
            on('stream-added', () => this.schedule()),
            on('stream-removed', () => this.schedule()),
        ];
        c.open();
        this._startMonitor();
        this._restartPoll();
    }

    getPref() {
        const s = this._settings;
        return {
            device: s.get_string('preferred-device'),
            card: s.get_string('preferred-card'),
            profile: s.get_string('preferred-profile'),
            sink: s.get_string('preferred-sink'),
            chosen: s.get_boolean('profile-chosen'),
            stereo: s.get_value('stereo-profiles').deepUnpack(),
        };
    }

    _setPref(p) {
        const s = this._settings;
        const cur = this.getPref();
        this._writing = true;
        try {
            for (const [k, key] of [['device', 'preferred-device'], ['card', 'preferred-card'],
                ['profile', 'preferred-profile'], ['sink', 'preferred-sink']]) {
                if (cur[k] !== p[k])
                    s.set_string(key, p[k]);
            }
            if (cur.chosen !== p.chosen)
                s.set_boolean('profile-chosen', p.chosen);
            if (JSON.stringify(cur.stereo) !== JSON.stringify(p.stereo))
                s.set_value('stereo-profiles', new GLib.Variant('a{ss}', p.stereo));
        } finally {
            this._writing = false;
        }
    }

    // --- PipeWire configured default ---

    _startMonitor() {
        const pw = GLib.find_program_in_path('pw-metadata');
        if (!pw || this._dead)
            return;
        const argv = [pw, '-m', '-n', 'default'];
        const stdbuf = GLib.find_program_in_path('stdbuf');
        if (stdbuf)
            argv.unshift(stdbuf, '-oL');
        const setpriv = GLib.find_program_in_path('setpriv');
        if (setpriv)
            argv.unshift(setpriv, '--pdeathsig', 'TERM');
        let proc;
        try {
            proc = launcher(Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE).spawnv(argv);
        } catch (e) {
            console.log('ammonite-sound-nanny: cannot watch PipeWire metadata: ' + e.message);
            return;
        }
        this._mon = proc;
        const stream = new Gio.DataInputStream({base_stream: proc.get_stdout_pipe(), close_base_stream: true});
        let startedAt = 0;
        const next = () => stream.read_line_async(GLib.PRIORITY_DEFAULT, this._cancel, (st, res) => {
            let line = null;
            try {
                [line] = st.read_line_finish_utf8(res);
            } catch (e) {
                line = null;
            }
            if (this._dead || this._mon !== proc)
                return;
            if (line === null) {
                this._mon = null;
                this.nanny.monitorStopped();
                this._monRetryId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
                    this._monRetryId = 0;
                    this._startMonitor();
                    return GLib.SOURCE_REMOVE;
                });
                return;
            }
            const now = GLib.get_monotonic_time() / 1000;
            if (line.startsWith('Found ')) {
                startedAt = now;
                this.nanny.monitorStarted();
            } else {
                const ev = parseMetadataLine(line);
                if (ev) {
                    // Values printed right after attaching are existing state.
                    this.nanny.configuredChanged(ev.name, now - startedAt < 500);
                    this.schedule();
                }
            }
            next();
        });
        next();
    }

    // --- Stable card names ---

    _refreshCardNames(cards) {
        const sig = cards.map(c => c.get_index()).sort().join(',');
        if (sig === this._cardSig)
            return;
        this._cardSig = sig;
        const pactl = GLib.find_program_in_path('pactl');
        if (!pactl || !sig)
            return;
        try {
            const proc = launcher(Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE)
                .spawnv([pactl, 'list', 'short', 'cards']);
            proc.communicate_utf8_async(null, this._cancel, (p, res) => {
                try {
                    const [, out] = p.communicate_utf8_finish(res);
                    if (this._dead)
                        return;
                    this._cardNames = parseShortCards(out);
                    this.schedule();
                } catch (e) {
                    // Sink names still identify active cards.
                }
            });
        } catch (e) {
            // ignore
        }
    }

    ready() {
        return Boolean(this._control) && this._control.get_state() === Gvc.MixerControlState.READY;
    }

    activeDevice() {
        if (!this.ready())
            return null;
        const sink = this._control.get_default_sink();
        const d = this.activeId !== null ? this.devices.get(this.activeId) : null;
        if (d && (!sink || d.get_stream_id() === sink.get_id()))
            return d;
        return sink ? safe(() => this._control.lookup_device_from_stream(sink), null) : null;
    }

    _snapshot() {
        const c = this._control;
        const gcards = c.get_cards() ?? [];
        this._refreshCardNames(gcards);
        const sinks = (c.get_sinks() ?? []).map(s => {
            const port = (safe(() => s.get_ports(), []) ?? []).length ? safe(() => s.get_port(), null) : null;
            return {id: s.get_id(), name: s.get_name() ?? '', cardIndex: s.get_card_index(),
                usable: !port || Boolean(port.available)};
        });
        const cards = gcards.map(k => {
            const index = k.get_index();
            const allPorts = safe(() => k.get_ports(), []) ?? [];
            const ports = allPorts.filter(p => p.available !== PORT_UNAVAILABLE).map(p => p.port);
            const outPorts = allPorts.filter(p => !/input/.test(p.port));
            const mine = sinks.filter(s => s.cardIndex === index);
            let key = this._cardNames.get(index) ?? '';
            if (!key && mine.length)
                key = cardKeyFromSink(mine[0].name);
            return {
                index, key, name: k.get_name() ?? '', profile: k.profile ?? '', ports,
                profiles: (safe(() => k.get_profiles(), []) ?? []).map(p => ({name: p.profile, priority: p.priority})),
                usable: mine.some(s => s.usable) || outPorts.some(p => p.available !== PORT_UNAVAILABLE),
            };
        });
        const devices = [...this.devices.entries()].map(([id, d]) => {
            const port = devicePort(d);
            // Gvc crashes in the profile getters for devices without a port.
            const hasPort = Boolean(port) && safe(() => d.has_ports(), false);
            const dev = {
                id, fp: fingerprint(d), port, origin: d.get_origin() ?? '',
                sinkId: d.get_stream_id(),
                profiles: hasPort ? (safe(() => d.get_supported_profiles(), []) ?? []).map(p => p.profile) : [],
                topProfile: hasPort ? safe(() => d.get_top_priority_profile(), '') : '',
            };
            dev.cardIndex = cardIndexForDevice(cards, sinks, dev);
            return dev;
        });
        const def = c.get_default_sink();
        const act = this.activeDevice();
        return {cards, sinks, devices, activeSinkId: def ? def.get_id() : null,
            activeDeviceId: act ? act.get_id() : null};
    }

    select(id) {
        if (!this.ready())
            return;
        this.nanny.select(this._snapshot(), id);
        this.schedule();
    }

    schedule() {
        if (this._refreshId || this._dead)
            return;
        this._refreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            this._refreshId = 0;
            this._check();
            return GLib.SOURCE_REMOVE;
        });
    }

    _check() {
        if (this._dead)
            return;
        if (this.ready()) {
            this.snap = this._snapshot();
            try {
                this.nanny.check(this.snap);
            } catch (e) {
                logError(e, 'ammonite-sound-nanny');
            }
        }
        this._onUpdate();
    }

    _restartPoll() {
        if (this._pollId)
            GLib.source_remove(this._pollId);
        const secs = Math.min(30, Math.max(1, this._settings.get_int('poll-interval-seconds')));
        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
            this._check();
            return GLib.SOURCE_CONTINUE;
        });
        GLib.Source.set_name_by_id(this._pollId, '[ammonite-sound-nanny] poll');
    }

    destroy() {
        this._dead = true;
        this._cancel.cancel();
        for (const id of [this._refreshId, this._pollId, this._monRetryId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._refreshId = this._pollId = this._monRetryId = 0;
        if (this._mon) {
            this._mon.force_exit();
            this._mon = null;
        }
        this._settings.disconnect(this._settingsId);
        for (const id of this._ids)
            this._control.disconnect(id);
        this._control.close();
        this._control = null;
        this.devices.clear();
    }
}
