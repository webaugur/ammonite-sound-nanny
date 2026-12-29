// Ammonite Sound Nanny: top-panel sound output switcher and watchdog for GNOME Shell 50.
// Uses the same Gvc (gnome-volume-control) API as GNOME Shell's Sound quick settings
// and GNOME Control Center's Sound panel, so device names and icons match them.
// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {NannyBackend, devicePort, fingerprint} from './backend.js';
import {findCard, resolveCard} from './logic.js';

const UUID_ROLE = 'ammonite-sound-nanny';
const FALLBACK_ICON = 'audio-speakers-symbolic';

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
        this._syncingPause = false;

        this._icon = new St.Icon({icon_name: FALLBACK_ICON, style_class: 'system-status-icon'});
        this.add_child(this._icon);

        this._statusItem = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
        this._statusItem.label.add_style_class_name('ammonite-sound-nanny-status');
        this.menu.addMenuItem(this._statusItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._deviceSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._deviceSection);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._pauseItem = new PopupMenu.PopupSwitchMenuItem('Pause Watchdog', settings.get_boolean('paused'));
        this._pauseItem.connect('toggled', (item, state) => {
            if (!this._syncingPause)
                this._settings.set_boolean('paused', state);
        });
        this.menu.addMenuItem(this._pauseItem);

        this._backend = new NannyBackend(settings, () => this._updateUi());
        this._updateUi();
    }

    _rebuildDeviceList(active, pinnedId) {
        const list = [...this._backend.devices.entries()];
        const activeId = active ? active.get_id() : null;
        const sig = JSON.stringify([list.map(([id, d]) => [id, deviceLabel(d), symbolicIcon(d)]), activeId, pinnedId]);
        if (sig === this._listSig)
            return;
        this._listSig = sig;
        this._deviceSection.removeAll();
        if (list.length === 0) {
            this._deviceSection.addMenuItem(new PopupMenu.PopupMenuItem('No output devices', {reactive: false}));
            return;
        }
        for (const [id, d] of list) {
            const label = deviceLabel(d) + (id === pinnedId ? '  (pinned)' : '');
            const item = new PopupMenu.PopupImageMenuItem(label, symbolicIcon(d));
            item.setOrnament(id === activeId ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            item.connect('activate', () => this._backend?.select(id));
            this._deviceSection.addMenuItem(item);
        }
    }

    _pinned(pref) {
        const snap = this._backend.snap;
        if (!snap)
            return null;
        const card = resolveCard(snap, pref);
        const mine = snap.devices.filter(d => card ? d.cardIndex === card.index
            : snap.sinks.some(s => s.id === d.sinkId && s.name === pref.sink));
        return mine.find(d => d.fp === pref.device) ?? mine.find(d => d.sinkId) ?? mine[0] ?? null;
    }

    _updateUi() {
        if (!this._icon || !this._backend)
            return;
        const b = this._backend;
        const paused = this._settings.get_boolean('paused');
        this._syncingPause = true;
        this._pauseItem.setToggleState(paused);
        this._syncingPause = false;

        const pref = b.getPref();
        const active = b.activeDevice();
        const pinned = b.ready() ? this._pinned(pref) : null;
        const pinnedDev = pinned ? b.devices.get(pinned.id) : null;

        this._icon.icon_name = symbolicIcon(active);
        if (paused)
            this._icon.add_style_class_name('ammonite-sound-nanny-paused');
        else
            this._icon.remove_style_class_name('ammonite-sound-nanny-paused');

        const cur = active ? deviceLabel(active) : 'no active output';
        const want = pinnedDev ? deviceLabel(pinnedDev) : fingerprintLabel(pref.device || pref.card);
        const card = active && b.snap ? findCard(b.snap, b.snap.sinks.find(s => s.id === b.snap.activeSinkId)?.cardIndex) : null;
        const tag = shortProfileTag(card?.profile);
        const suffix = tag ? ' [' + tag + ']' : '';
        let status;
        if (!b.ready())
            status = 'Audio service not ready';
        else if (paused)
            status = 'Paused — ' + cur + suffix;
        else if (b.nanny.state === 'waiting')
            status = 'Waiting for: ' + want;
        else if (b.nanny.state === 'failed')
            status = 'Could not switch to: ' + want;
        else if (b.nanny.state === 'switching')
            status = 'Switching to: ' + want;
        else
            status = 'Watching: ' + cur + suffix;
        this._statusItem.label.text = status;
        this.accessible_name = 'Ammonite Sound Nanny: ' + status;

        this._rebuildDeviceList(active, pinned ? pinned.id : null);
    }

    destroy() {
        this._backend?.destroy();
        this._backend = null;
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
