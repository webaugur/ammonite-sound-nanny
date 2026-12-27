// Ammonite Sound Nanny: top-panel sound output switcher and watchdog for GNOME Shell 50.
// Uses the same Gvc (gnome-volume-control) API as GNOME Shell's Sound quick settings
// and GNOME Control Center's Sound panel, so device names and icons match them.
// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const UUID_ROLE = 'ammonite-sound-nanny';
const FALLBACK_ICON = 'audio-speakers-symbolic';
const MIN_ENFORCE_GAP_MS = 1500;
const FAIL_LIMIT = 5;
const FAIL_WINDOW_MS = 15000;
const BACKOFF_MS = 10000;
const PROFILE_RETRY_LIMIT = 2;
const PROFILE_SETTLE_MS = 2500;
const PREF_AUDIO_CACHE_MS = 2000;

import Gvc from 'gi://Gvc';

function nowMs() {
    return GLib.get_monotonic_time() / 1000;
}

function devicePort(device) {
    try {
        const p = device.get_port?.();
        if (!p)
            return '';
        if (typeof p === 'string')
            return p;
        return p.port ?? '';
    } catch (e) {
        return '';
    }
}

function fingerprint(device) {
    return [device.get_description() ?? '', device.get_origin() ?? '', devicePort(device)].join('|');
}

function fingerprintLabel(fp) {
    const [desc, origin] = fp.split('|');
    if (!desc)
        return fp;
    return origin ? desc + ' – ' + origin : desc;
}

function deviceLabel(device) {
    const desc = device.get_description() ?? '';
    const origin = device.get_origin() ?? '';
    return origin ? desc + ' – ' + origin : desc;
}

function deviceCard(device) {
    try {
        return device?.card ?? null;
    } catch (e) {
        return null;
    }
}

function cardKey(device) {
    const card = deviceCard(device);
    try {
        const name = card?.get_name?.() ?? card?.name ?? '';
        if (name)
            return name;
    } catch (e) {
        // fall through to origin
    }
    return device?.get_origin?.() ?? '';
}

function cardProfile(device) {
    const card = deviceCard(device);
    try {
        if (card?.profile)
            return card.profile;
    } catch (e) {
        // ignore
    }
    try {
        return device?.get_active_profile?.() ?? '';
    } catch (e) {
        return '';
    }
}

function sameCard(a, b) {
    if (!a || !b)
        return false;
    const ca = deviceCard(a);
    const cb = deviceCard(b);
    if (ca && cb) {
        try {
            if (ca.get_id && cb.get_id && ca.get_id() === cb.get_id())
                return true;
            if (ca.get_index && cb.get_index && ca.get_index() === cb.get_index())
                return true;
        } catch (e) {
            // fall through
        }
    }
    const ka = cardKey(a);
    const kb = cardKey(b);
    return Boolean(ka && kb && ka === kb);
}

function isSurroundProfile(profile) {
    return typeof profile === 'string' &&
        (profile.includes('iec958-ac3-') || profile.includes('iec958-dts-'));
}

function pickStereoFallbackProfile(card, currentProfile) {
    if (!card)
        return null;
    let profiles = [];
    try {
        profiles = card.get_profiles?.() ?? [];
    } catch (e) {
        return null;
    }
    const wantInput = typeof currentProfile === 'string' && currentProfile.includes('+input:');
    const names = profiles
        .map(p => p?.profile ?? '')
        .filter(n => n.startsWith('output:iec958-stereo'));
    if (names.length === 0)
        return null;
    const matched = names.find(n => n.includes('+input:') === wantInput);
    return matched ?? names[0];
}

function cardHasProfile(card, profileName) {
    if (!card || !profileName)
        return false;
    try {
        const profiles = card.get_profiles?.() ?? [];
        return profiles.some(p => (p?.profile ?? '') === profileName);
    } catch (e) {
        return false;
    }
}

function shortProfileTag(profile) {
    if (!profile)
        return '';
    if (profile.includes('iec958-ac3-'))
        return 'IEC958/AC3';
    if (profile.includes('iec958-dts-'))
        return 'IEC958/DTS';
    return '';
}

function symbolicIcon(device) {
    if (!device)
        return FALLBACK_ICON;
    const names = [];
    try {
        const gicon = device.get_gicon?.();
        if (gicon instanceof Gio.ThemedIcon)
            names.push(...gicon.get_names());
    } catch (e) {
        // ignore
    }
    let raw = '';
    try {
        raw = device.get_icon_name?.() ?? '';
    } catch (e) {
        raw = '';
    }
    if (raw)
        names.push(raw);
    const sym = names.find(n => n.endsWith('-symbolic') && n !== 'audio-symbolic' && n !== 'video-symbolic');
    if (sym)
        return sym;

    const hay = (names.join(' ') + ' ' + devicePort(device) + ' ' + (device.get_description() ?? '')).toLowerCase();
    if (hay.includes('headset'))
        return 'audio-headset-symbolic';
    if (hay.includes('headphone'))
        return 'audio-headphones-symbolic';
    if (hay.includes('hdmi') || hay.includes('displayport') || hay.includes('video-display'))
        return 'video-display-symbolic';
    if (hay.includes('bluetooth'))
        return 'bluetooth-active-symbolic';
    if (hay.includes('speaker'))
        return 'audio-speakers-symbolic';
    return 'audio-card-symbolic';
}

const NannyIndicator = GObject.registerClass(
class NannyIndicator extends PanelMenu.Button {
    _init(settings) {
        super._init(0.0, 'Ammonite Sound Nanny');
        this._settings = settings;
        this._control = null;
        this._devices = new Map();          // id -> Gvc.MixerUIDevice
        this._seenCardProfile = new Map();  // cardKey -> last observed active profile
        this._activeId = null;
        this._signalIds = [];
        this._settingsIds = [];
        this._pollId = 0;
        this._refreshId = 0;
        this._lastEnforce = 0;
        this._failCount = 0;
        this._failWindowStart = 0;
        this._backoffUntil = 0;
        this._syncingPause = false;
        this._internalSettingUpdate = false;

        // Profile restore / fallback tracking
        this._profileTarget = '';
        this._profileAttempts = 0;
        this._profileAttemptAt = 0;

        // Coordination with ammonite-preferred-audio
        this._prefAudioSink = '';
        this._prefAudioCheckedAt = 0;
        this._lastYieldedSink = '';

        this._icon = new St.Icon({
            icon_name: FALLBACK_ICON,
            style_class: 'system-status-icon',
        });
        this.add_child(this._icon);

        this._statusItem = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
        this._statusItem.label.add_style_class_name('ammonite-sound-nanny-status');
        this.menu.addMenuItem(this._statusItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._deviceSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._deviceSection);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._pauseItem = new PopupMenu.PopupSwitchMenuItem(
            'Pause Watchdog', settings.get_boolean('paused'));
        this._pauseItem.connect('toggled', (item, state) => {
            if (!this._syncingPause)
                this._settings.set_boolean('paused', state);
        });
        this.menu.addMenuItem(this._pauseItem);

        this._settingsIds.push(settings.connect('changed::paused', () => this._onPausedChanged()));
        this._settingsIds.push(settings.connect('changed::preferred-device', () => {
            if (!this._internalSettingUpdate)
                this._scheduleRefresh();
        }));
        this._settingsIds.push(settings.connect('changed::preferred-card', () => {
            if (!this._internalSettingUpdate)
                this._scheduleRefresh();
        }));
        this._settingsIds.push(settings.connect('changed::preferred-profile', () => {
            if (!this._internalSettingUpdate) {
                this._profileTarget = this._settings.get_string('preferred-profile');
                this._profileAttempts = 0;
                this._profileAttemptAt = 0;
                this._scheduleRefresh();
            }
        }));
        this._settingsIds.push(settings.connect('changed::poll-interval-seconds', () => this._restartPoll()));

        this._startControl();
        this._restartPoll();
        this._updateUi();
    }

    _setPreference(device, profileOverride = null) {
        if (!this._settings || !device)
            return;
        const fp = fingerprint(device);
        const ck = cardKey(device);
        const prof = profileOverride !== null ? profileOverride : cardProfile(device);
        this._internalSettingUpdate = true;
        try {
            if (this._settings.get_string('preferred-device') !== fp)
                this._settings.set_string('preferred-device', fp);
            if (ck && this._settings.get_string('preferred-card') !== ck)
                this._settings.set_string('preferred-card', ck);
            if (prof && this._settings.get_string('preferred-profile') !== prof)
                this._settings.set_string('preferred-profile', prof);
        } finally {
            this._internalSettingUpdate = false;
        }
        if (ck && prof)
            this._seenCardProfile.set(ck, prof);
    }

    _readPreferredAudioSink() {
        const now = nowMs();
        if (now - this._prefAudioCheckedAt < PREF_AUDIO_CACHE_MS)
            return this._prefAudioSink;
        this._prefAudioCheckedAt = now;
        try {
            const stateHome = GLib.getenv('XDG_STATE_HOME') ||
                GLib.build_filenamev([GLib.get_home_dir(), '.local', 'state']);
            const path = GLib.build_filenamev([stateHome, 'ammonite-preferred-audio', 'state.json']);
            if (!GLib.file_test(path, GLib.FileTest.EXISTS)) {
                this._prefAudioSink = '';
                return '';
            }
            const [ok, bytes] = GLib.file_get_contents(path);
            if (!ok || !bytes) {
                this._prefAudioSink = '';
                return '';
            }
            const data = JSON.parse(new TextDecoder().decode(bytes));
            this._prefAudioSink = data?.preferred?.sink ?? '';
        } catch (e) {
            this._prefAudioSink = '';
        }
        return this._prefAudioSink;
    }

    _streamNameForDevice(device) {
        if (!this._control || !device)
            return '';
        try {
            const stream = this._control.get_stream_from_device?.(device);
            return stream?.get_name?.() ?? stream?.name ?? '';
        } catch (e) {
            return '';
        }
    }

    _isPreferredAudioTarget(device) {
        const prefSink = this._readPreferredAudioSink();
        if (!prefSink || !device)
            return false;
        const streamName = this._streamNameForDevice(device);
        return Boolean(streamName && streamName === prefSink);
    }

    _pruneRemovedCards() {
        const presentCards = new Set();
        for (const d of this._devices.values()) {
            const ck = cardKey(d);
            if (ck)
                presentCards.add(ck);
        }
        for (const ck of [...this._seenCardProfile.keys()]) {
            if (!presentCards.has(ck))
                this._seenCardProfile.delete(ck);
        }
    }

    _startControl() {
        this._control = new Gvc.MixerControl({name: 'Ammonite Sound Nanny'});
        const c = this._control;
        const on = (sig, cb) => this._signalIds.push(c.connect(sig, cb));
        on('state-changed', () => this._onStateChanged());
        on('output-added', (ctrl, id) => {
            const d = ctrl.lookup_output_id(id);
            if (d)
                this._devices.set(id, d);
            this._scheduleRefresh();
        });
        on('output-removed', (ctrl, id) => {
            this._devices.delete(id);
            this._pruneRemovedCards();
            this._scheduleRefresh();
        });
        on('active-output-update', (ctrl, id) => {
            this._activeId = id;
            this._scheduleRefresh();
        });
        on('default-sink-changed', () => this._scheduleRefresh());
        c.open();
    }

    _onStateChanged() {
        if (this._control?.get_state() === Gvc.MixerControlState.READY)
            this._scheduleRefresh();
        else
            this._updateUi();
    }

    _restartPoll() {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        let secs = this._settings.get_int('poll-interval-seconds');
        secs = Math.min(30, Math.max(1, secs));
        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
            this._check('poll');
            return GLib.SOURCE_CONTINUE;
        });
        GLib.Source.set_name_by_id(this._pollId, '[ammonite-sound-nanny] poll');
    }

    _scheduleRefresh() {
        if (this._refreshId)
            return;
        this._refreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            this._refreshId = 0;
            this._check('event');
            return GLib.SOURCE_REMOVE;
        });
    }

    _ready() {
        return this._control && this._control.get_state() === Gvc.MixerControlState.READY;
    }

    _activeDevice() {
        if (this._activeId !== null && this._devices.has(this._activeId))
            return this._devices.get(this._activeId);
        if (this._activeId !== null && this._control) {
            const d = this._control.lookup_output_id(this._activeId);
            if (d)
                return d;
        }
        return null;
    }

    _findPreferred(fp, prefCard = '') {
        if (fp) {
            for (const d of this._devices.values()) {
                if (fingerprint(d) === fp)
                    return d;
            }
            const [desc, origin, port] = fp.split('|');
            if (!port) {
                for (const d of this._devices.values()) {
                    if ((d.get_description() ?? '') === desc && (d.get_origin() ?? '') === origin)
                        return d;
                }
            }
        }
        const wantOrigin = prefCard || (fp ? fp.split('|')[1] ?? '' : '');
        if (wantOrigin) {
            for (const d of this._devices.values()) {
                if (cardKey(d) === wantOrigin || (d.get_origin() ?? '') === wantOrigin)
                    return d;
            }
        }
        return null;
    }

    _maybeRestoreProfile(device, wantProfile) {
        const card = deviceCard(device);
        const ck = cardKey(device);
        if (!card || !wantProfile)
            return false;
        const curProfile = cardProfile(device);
        if (curProfile === wantProfile) {
            this._profileAttempts = 0;
            this._profileTarget = '';
            if (ck)
                this._seenCardProfile.set(ck, curProfile);
            return false;
        }
        if (!cardHasProfile(card, wantProfile))
            return false;

        const now = nowMs();
        if (this._profileTarget !== wantProfile) {
            this._profileTarget = wantProfile;
            this._profileAttempts = 0;
            this._profileAttemptAt = 0;
        }
        if (this._profileAttemptAt && now - this._profileAttemptAt < PROFILE_SETTLE_MS)
            return true;

        if (this._profileAttempts >= PROFILE_RETRY_LIMIT) {
            if (isSurroundProfile(wantProfile)) {
                const fallback = pickStereoFallbackProfile(card, wantProfile);
                if (fallback && fallback !== curProfile) {
                    console.log('ammonite-sound-nanny: surround profile ' + wantProfile +
                        ' failed to start on ' + ck + '; falling back to ' + fallback);
                    card.change_profile(fallback);
                    this._setPreference(device, fallback);
                } else {
                    console.log('ammonite-sound-nanny: surround profile ' + wantProfile +
                        ' failed to start on ' + ck + '; keeping ' + curProfile);
                    this._setPreference(device, curProfile);
                }
            } else {
                this._setPreference(device, curProfile);
            }
            this._profileAttempts = 0;
            this._profileTarget = '';
            return false;
        }

        this._profileAttempts++;
        this._profileAttemptAt = now;
        console.log('ammonite-sound-nanny: restoring profile ' + wantProfile + ' on ' + ck);
        card.change_profile(wantProfile);
        return true;
    }

    _check(_reason) {
        if (!this._settings || !this._ready()) {
            this._updateUi();
            return;
        }
        const active = this._activeDevice();
        let fp = this._settings.get_string('preferred-device');
        let prefCard = this._settings.get_string('preferred-card');
        let prefProfile = this._settings.get_string('preferred-profile');

        if (!fp && active) {
            this._setPreference(active);
            fp = this._settings.get_string('preferred-device');
            prefCard = this._settings.get_string('preferred-card');
            prefProfile = this._settings.get_string('preferred-profile');
        } else if (fp && active && !prefCard) {
            const t = this._findPreferred(fp, '');
            if (t && t.get_id() === active.get_id()) {
                this._setPreference(active);
                prefCard = this._settings.get_string('preferred-card');
                prefProfile = this._settings.get_string('preferred-profile');
            }
        }

        if (!this._settings.get_boolean('paused') && (fp || prefCard)) {
            const target = this._findPreferred(fp, prefCard);
            if (active && target && sameCard(active, target)) {
                const ck = cardKey(active);
                const curProf = cardProfile(active);
                const previouslySeen = this._seenCardProfile.get(ck) ?? '';

                if (this._profileTarget && curProf !== this._profileTarget) {
                    // Explicit GSettings / restore in progress.
                    this._maybeRestoreProfile(active, this._profileTarget);
                } else if (!previouslySeen && prefProfile && curProf && curProf !== prefProfile) {
                    // First observation after login or USB replug: restore remembered profile.
                    this._maybeRestoreProfile(active, prefProfile);
                } else if (active.get_id() !== target.get_id() || (curProf && curProf !== prefProfile)) {
                    // Same card, profile/port changed while connected: intentional change -> follow it.
                    if (curProf && curProf !== prefProfile) {
                        console.log('ammonite-sound-nanny: following profile change on ' +
                            ck + ' -> ' + curProf);
                    }
                    this._setPreference(active, curProf);
                    this._failCount = 0;
                    this._backoffUntil = 0;
                } else {
                    if (ck && curProf)
                        this._seenCardProfile.set(ck, curProf);
                    this._failCount = 0;
                    this._profileTarget = '';
                    this._profileAttempts = 0;
                }
            } else if (active && target && target.get_id() !== active.get_id()) {
                if (this._isPreferredAudioTarget(active)) {
                    const sname = this._streamNameForDevice(active);
                    if (this._lastYieldedSink !== sname) {
                        this._lastYieldedSink = sname;
                        console.log('ammonite-sound-nanny: yielding to ammonite-preferred-audio (' +
                            deviceLabel(active) + ')');
                    }
                    this._setPreference(active);
                    this._failCount = 0;
                    this._backoffUntil = 0;
                } else {
                    if (prefProfile && cardProfile(target) !== prefProfile)
                        this._maybeRestoreProfile(target, prefProfile);
                    this._enforce(target);
                }
            } else if (target && active) {
                this._failCount = 0;
            }
        }
        this._updateUi();
    }

    _enforce(target) {
        const now = nowMs();
        if (now < this._backoffUntil)
            return;
        if (now - this._lastEnforce < MIN_ENFORCE_GAP_MS)
            return;
        if (this._failCount > 0 && now - this._failWindowStart > FAIL_WINDOW_MS) {
            this._failCount = 0;
        }
        if (this._failCount >= FAIL_LIMIT) {
            this._backoffUntil = now + BACKOFF_MS;
            this._failCount = 0;
            console.log('ammonite-sound-nanny: output keeps drifting away from ' +
                deviceLabel(target) + '; backing off 10 s');
            return;
        }
        if (this._failCount === 0)
            this._failWindowStart = now;
        this._failCount++;
        this._lastEnforce = now;
        console.log('ammonite-sound-nanny: switching output back to ' + deviceLabel(target));
        this._control.change_output(target);
    }

    _onPausedChanged() {
        const paused = this._settings.get_boolean('paused');
        this._syncingPause = true;
        this._pauseItem.setToggleState(paused);
        this._syncingPause = false;
        this._failCount = 0;
        this._backoffUntil = 0;
        this._check('paused-changed');
    }

    _selectDevice(id) {
        const d = this._devices.get(id) ?? this._control?.lookup_output_id(id);
        if (!d)
            return;
        this._profileTarget = '';
        this._profileAttempts = 0;
        this._lastYieldedSink = '';
        this._setPreference(d);
        this._failCount = 0;
        this._backoffUntil = 0;
        this._control.change_output(d);
        this._scheduleRefresh();
    }

    _rebuildDeviceList(active, fp) {
        const sig = JSON.stringify([[...this._devices.entries()].map(([id, d]) =>
            [id, deviceLabel(d), symbolicIcon(d)]), active ? active.get_id() : null, fp]);
        if (sig === this._listSig)
            return;
        this._listSig = sig;
        this._deviceSection.removeAll();
        const list = [...this._devices.entries()];
        if (list.length === 0) {
            const none = new PopupMenu.PopupMenuItem('No output devices', {reactive: false});
            this._deviceSection.addMenuItem(none);
            return;
        }
        for (const [id, d] of list) {
            const pinned = fp && fingerprint(d) === fp;
            let label = deviceLabel(d);
            if (pinned)
                label += '  (pinned)';
            const item = new PopupMenu.PopupImageMenuItem(label, symbolicIcon(d));
            const isActive = active && d.get_id() === active.get_id();
            item.setOrnament(isActive ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            item.connect('activate', () => this._selectDevice(id));
            this._deviceSection.addMenuItem(item);
        }
    }

    _updateUi() {
        if (!this._icon)
            return;
        const paused = this._settings ? this._settings.get_boolean('paused') : false;
        const fp = this._settings ? this._settings.get_string('preferred-device') : '';
        const prefCard = this._settings ? this._settings.get_string('preferred-card') : '';
        const active = this._ready() ? this._activeDevice() : null;
        const target = (fp || prefCard) ? this._findPreferred(fp, prefCard) : null;

        this._icon.icon_name = symbolicIcon(active);
        if (paused)
            this._icon.add_style_class_name('ammonite-sound-nanny-paused');
        else
            this._icon.remove_style_class_name('ammonite-sound-nanny-paused');

        const cur = active ? deviceLabel(active) : 'no active output';
        const tag = shortProfileTag(cardProfile(active || target));
        const suffix = tag ? ' [' + tag + ']' : '';
        let status;
        if (!this._ready())
            status = 'Audio service not ready';
        else if (paused)
            status = 'Paused — ' + cur + suffix;
        else if ((fp || prefCard) && !target)
            status = 'Waiting for: ' + fingerprintLabel(fp || prefCard);
        else
            status = 'Watching: ' + (target ? deviceLabel(target) : cur) + suffix;
        this._statusItem.label.text = status;
        this.accessible_name = 'Ammonite Sound Nanny: ' + status;

        this._rebuildDeviceList(active, fp);
    }

    destroy() {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (this._refreshId) {
            GLib.source_remove(this._refreshId);
            this._refreshId = 0;
        }
        if (this._settings) {
            for (const id of this._settingsIds)
                this._settings.disconnect(id);
            this._settingsIds = [];
        }
        if (this._control) {
            for (const id of this._signalIds)
                this._control.disconnect(id);
            this._signalIds = [];
            this._control.close();
            this._control = null;
        }
        this._devices.clear();
        this._seenCardProfile.clear();
        this._settings = null;
        this._icon = null;
        super.destroy();
    }
});

export default class AmmoniteSoundNannyExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._indicator = new NannyIndicator(this._settings);
        Main.panel.addToStatusArea(UUID_ROLE, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
        this._settings = null;
    }
}
