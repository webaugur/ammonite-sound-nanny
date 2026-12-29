// Ammonite Sound Nanny decision logic. No GNOME or Gvc imports, so it can be
// unit-tested with plain gjs (tests/logic-test.js).
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Snapshot shape (plain data built by extension.js):
//   cards:   [{index, key, name, profile, profiles: [{name, priority}], usable}]
//            key is the stable card name (alsa_card.pci-...) or '' if unknown.
//            ports lists the card's ports that are not unplugged.
//   sinks:   [{id, name, cardIndex, usable}]
//   devices: [{id, fp, port, origin, sinkId, cardIndex, profiles: [names], topProfile}]
//   activeSinkId, activeDeviceId

export const MIN_ENFORCE_GAP_MS = 1500;
export const FAIL_LIMIT = 5;
export const PROFILE_RETRY_LIMIT = 2;
export const PROFILE_SETTLE_MS = 2500;
export const SETTLE_MS = 1500;
export const PENDING_MS = 6000;
export const OWN_CHANGE_MS = 5000;
export const TOPOLOGY_QUIET_MS = 3000;
export const MONITOR_GRACE_MS = 400;

export function isSurroundProfile(p) {
    return typeof p === 'string' && (p.includes('iec958-ac3-') || p.includes('iec958-dts-'));
}

export function isDigitalProfile(p) {
    return typeof p === 'string' && p.includes('iec958');
}

export function isStableKey(k) {
    return typeof k === 'string' && /^(alsa_card|bluez_card)\./.test(k);
}

// alsa_output.pci-0000_03_00.1.hdmi-stereo -> alsa_card.pci-0000_03_00.1
// bluez_output.08_EB_ED_83_32_13.1 -> bluez_card.08_EB_ED_83_32_13
export function cardKeyFromSink(name) {
    const m = /^(alsa|bluez)_output\.(.+)\.[^.]+$/.exec(name ?? '');
    return m ? m[1] + '_card.' + m[2] : '';
}

export function parseMetadataLine(line) {
    const m = /key:'default\.configured\.audio\.sink' value:'(.*)' type:/.exec(line ?? '');
    if (m) {
        try {
            return {name: JSON.parse(m[1]).name ?? ''};
        } catch (e) {
            return null;
        }
    }
    if (/remove:.*key:'default\.configured\.audio\.sink'/.test(line ?? ''))
        return {name: ''};
    return null;
}

export function parseShortCards(text) {
    const map = new Map();
    for (const line of (text ?? '').split('\n')) {
        const [idx, name] = line.split('\t');
        if (name && /^\d+$/.test(idx))
            map.set(Number(idx), name.trim());
    }
    return map;
}

function hasProfile(card, p) {
    return Boolean(card && p && card.profiles.some(x => x.name === p));
}

function inputPart(p) {
    const i = (p ?? '').indexOf('+input:');
    return i < 0 ? '' : p.slice(i);
}

// Fallback after a surround profile fails: the stereo profile the user last
// chose on this card, else analog. Digital stereo only when the card has no
// analog output at all.
export function pickStereoFallback(card, failed, remembered) {
    if (!card)
        return null;
    if (remembered && !isSurroundProfile(remembered) && hasProfile(card, remembered))
        return remembered;
    const input = inputPart(failed);
    const best = prefix => {
        const c = card.profiles.filter(x => x.name.startsWith(prefix));
        c.sort((a, b) => ((inputPart(b.name) === input) - (inputPart(a.name) === input)) ||
            ((b.priority ?? 0) - (a.priority ?? 0)));
        return c.length ? c[0].name : null;
    };
    return best('output:analog-stereo') ?? best('output:iec958-stereo');
}

export function deviceSupports(dev, profile) {
    return Boolean(dev && profile && (dev.profiles.includes(profile) || dev.topProfile === profile));
}

// The profile a device will use once selected.
export function profileForDevice(dev, card) {
    if (card && deviceSupports(dev, card.profile))
        return card.profile;
    return dev.topProfile || (dev.sinkId && card ? card.profile : '') || '';
}

export function findSink(snap, id) {
    return snap.sinks.find(s => s.id === id) ?? null;
}

export function findDevice(snap, id) {
    return snap.devices.find(d => d.id === id) ?? null;
}

export function findCard(snap, index) {
    return index === null || index === undefined ? null : (snap.cards.find(c => c.index === index) ?? null);
}

export function usableSink(snap, card) {
    return card ? (snap.sinks.find(s => s.cardIndex === card.index && s.usable) ?? null) : null;
}

// Resolve the pinned card. Legacy pins (and ammonite-spdif-probe) store the
// description, which several cards can share; then only a usable card counts.
export function resolveCard(snap, pref) {
    const key = pref.card || (pref.device ?? '').split('|')[1] || '';
    if (!key)
        return null;
    if (isStableKey(key))
        return snap.cards.find(c => c.key === key) ?? null;
    const cands = snap.cards.filter(c => c.name === key);
    if (cands.length <= 1)
        return cands[0] ?? null;
    const usable = cands.filter(c => c.usable);
    const active = findSink(snap, snap.activeSinkId);
    const port = (pref.device ?? '').split('|')[2] ?? '';
    return usable.find(c => active && c.index === active.cardIndex) ??
        usable.find(c => snap.devices.some(d => d.cardIndex === c.index && d.port === port)) ??
        usable[0] ?? null;
}

// Gvc does not expose the card of a device that has no stream yet.
export function cardIndexForDevice(cards, sinks, dev) {
    const sink = sinks.find(s => s.id === dev.sinkId);
    if (sink)
        return sink.cardIndex;
    let cands = cards.filter(c => c.name === dev.origin);
    if (cands.length > 1) {
        const narrowed = cands.filter(c => (!dev.port || c.ports.includes(dev.port)) &&
            (!dev.topProfile || hasProfile(c, dev.topProfile)));
        if (narrowed.length)
            cands = narrowed;
    }
    return cands.length === 1 ? cands[0].index : null;
}

function topology(snap) {
    return snap.cards.map(c => c.index + '=' + c.profile).sort().join(',') + ';' +
        snap.sinks.map(s => s.name + (s.usable ? '+' : '-')).sort().join(',');
}

export class Nanny {
    // io: {getPref(), setPref(pref), isPaused(), setDefault(sinkId),
    //      changeOutput(deviceId), changeProfile(cardIndex, profile),
    //      now(), log(msg)}
    // pref: {device, card, profile, chosen, sink, stereo: {cardKey: profile}}
    constructor(io) {
        this.io = io;
        this.seen = new Map();       // card index -> last observed profile
        this.restore = null;         // {index, profile, attempts, at}
        this.pending = null;         // {index, deviceId, until}
        this.choice = null;          // {name, until}
        this.own = [];               // [{name, index, until}]
        this.configured = null;
        this.monitor = false;
        this.topo = null;
        this.topoAt = -1e9;
        this.lastActive = '';
        this.fails = 0;
        this.lastEnforce = -1e9;
        this.gaveUp = false;
        this.holdUntil = 0;
        this.external = false;
        this.state = 'idle';
    }

    _log(msg) {
        this.io.log('ammonite-sound-nanny: ' + msg);
    }

    resetFails() {
        this.fails = 0;
        this.gaveUp = false;
    }

    // Record the active output as the preference.
    _adopt(snap, chosen) {
        const sink = findSink(snap, snap.activeSinkId);
        const dev = findDevice(snap, snap.activeDeviceId);
        if (!sink)
            return;
        const card = findCard(snap, sink.cardIndex);
        const old = this.io.getPref();
        const key = card ? (card.key || card.name) : '';
        const profile = card ? card.profile : '';
        const stereo = {...old.stereo};
        if (chosen && card?.key && profile && !isSurroundProfile(profile) && profile !== 'off')
            stereo[card.key] = profile;
        this.io.setPref({
            device: dev ? dev.fp : sink.name + '||',
            card: key,
            profile,
            chosen: Boolean(chosen && profile),
            sink: sink.name,
            stereo,
        });
        if (card)
            this.seen.set(card.index, card.profile);
        this.restore = null;
        this.resetFails();
    }

    // User picked a device in the nanny menu.
    select(snap, deviceId) {
        const dev = findDevice(snap, deviceId);
        if (!dev)
            return;
        const now = this.io.now();
        const card = findCard(snap, dev.cardIndex);
        const old = this.io.getPref();
        const profile = card ? profileForDevice(dev, card) : '';
        const stereo = {...old.stereo};
        if (card?.key && profile && !isSurroundProfile(profile))
            stereo[card.key] = profile;
        const sink = findSink(snap, dev.sinkId);
        this.io.setPref({
            device: dev.fp,
            card: card ? (card.key || card.name) : '',
            profile,
            chosen: Boolean(profile),
            sink: sink ? sink.name : '',
            stereo,
        });
        this.restore = null;
        this.choice = null;
        this.external = false;
        this.resetFails();
        this.pending = {index: card ? card.index : null, deviceId, until: now + PENDING_MS};
        this.own.push({name: sink ? sink.name : '', index: card ? card.index : null, until: now + PENDING_MS});
        this.io.changeOutput(deviceId);
    }

    // Settings were written from outside (gsettings, ammonite-spdif-probe).
    externalChange() {
        this.external = true;
        this.restore = null;
        this.pending = null;
        this.holdUntil = this.io.now() + 1200;
        this.resetFails();
    }

    // PipeWire default.configured.audio.sink. Only explicit selections change
    // it; WirePlumber's automatic fallbacks do not.
    configuredChanged(name, initial = false) {
        const prev = this.configured;
        this.configured = name;
        this.monitor = true;
        if (initial || !name || name === prev)
            return;
        const now = this.io.now();
        this.own = this.own.filter(o => o.until > now);
        if (this.own.some(o => o.name === name))
            return;
        this.choice = {name, until: now + PENDING_MS};
        this.holdUntil = Math.max(this.holdUntil, now + MONITOR_GRACE_MS);
    }

    monitorStarted() {
        this.monitor = true;
        this.configured = null;
    }

    monitorStopped() {
        this.monitor = false;
        this.configured = null;
    }

    _mayRestore(pref, card) {
        if (!pref.profile || !card.usable || !hasProfile(card, pref.profile))
            return false;
        return pref.chosen || !isDigitalProfile(pref.profile);
    }

    _startRestore(card, profile) {
        this.restore = {index: card.index, profile, attempts: 0, at: -1e9};
    }

    // Returns true while a restore is still in progress.
    _stepRestore(snap, card, pref, now) {
        const r = this.restore;
        if (card.profile === r.profile) {
            this.restore = null;
            this.seen.set(card.index, card.profile);
            this.holdUntil = now + SETTLE_MS;
            return true;
        }
        if (now - r.at < PROFILE_SETTLE_MS)
            return true;
        if (r.attempts >= PROFILE_RETRY_LIMIT) {
            this.restore = null;
            if (isSurroundProfile(r.profile)) {
                const fb = pickStereoFallback(card, r.profile, pref.stereo[card.key]);
                if (fb) {
                    this._log('surround profile ' + r.profile + ' failed to start on ' +
                        (card.key || card.name) + '; falling back to ' + fb);
                    this.io.setPref({...pref, profile: fb, chosen: fb === pref.stereo[card.key]});
                    if (fb !== card.profile) {
                        this._startRestore(card, fb);
                        this.restore.attempts = 1;
                        this.restore.at = now;
                        this.io.changeProfile(card.index, fb);
                        return true;
                    }
                    this.seen.set(card.index, card.profile);
                    return false;
                }
            }
            this._log('could not restore profile ' + r.profile + '; keeping ' + card.profile);
            this.io.setPref({...pref, profile: card.profile, chosen: false});
            this.seen.set(card.index, card.profile);
            return false;
        }
        r.attempts++;
        r.at = now;
        this._log('restoring profile ' + r.profile + ' on ' + (card.key || card.name));
        this.io.changeProfile(card.index, r.profile);
        return true;
    }

    _enforce(sink, now) {
        if (this.gaveUp || now < this.holdUntil || now - this.lastEnforce < MIN_ENFORCE_GAP_MS)
            return;
        if (this.fails >= FAIL_LIMIT) {
            this.gaveUp = true;
            this._log('could not keep ' + sink.name + ' active; giving up until devices change');
            return;
        }
        this.fails++;
        this.lastEnforce = now;
        this.own.push({name: sink.name, index: null, until: now + OWN_CHANGE_MS});
        this._log('switching output back to ' + sink.name);
        this.io.setDefault(sink.id);
    }

    check(snap) {
        const now = this.io.now();
        const topo = topology(snap);
        const topoChanged = topo !== this.topo;
        if (topoChanged) {
            if (this.topo !== null) {
                this.topoAt = now;
                this.holdUntil = Math.max(this.holdUntil, now + SETTLE_MS);
                if (this.gaveUp)
                    this.resetFails();
            }
            this.topo = topo;
        }
        for (const idx of [...this.seen.keys()]) {
            if (!findCard(snap, idx))
                this.seen.delete(idx);
        }
        this.own = this.own.filter(o => o.until > now);

        const active = findSink(snap, snap.activeSinkId);
        const activeName = active ? active.name : '';
        const prevActive = this.lastActive;
        this.lastActive = activeName;
        // The configured-default notification can trail the Gvc event.
        if (prevActive && activeName !== prevActive)
            this.holdUntil = Math.max(this.holdUntil, now + MONITOR_GRACE_MS);

        // Without the metadata monitor, a switch away from a sink that is still
        // present, with no recent device changes, is taken as a user choice.
        if (!this.monitor && prevActive && activeName && prevActive !== activeName &&
            now - this.topoAt > TOPOLOGY_QUIET_MS && !this.pending && !this.restore &&
            snap.sinks.some(s => s.name === prevActive && s.usable) &&
            !this.own.some(o => o.name === activeName))
            this.choice = {name: activeName, until: now + PENDING_MS};

        let pref = this.io.getPref();

        // 1. Selection from the nanny menu, waiting to take effect.
        if (this.pending) {
            const p = this.pending;
            const done = active && (p.index !== null ? active.cardIndex === p.index : snap.activeDeviceId === p.deviceId) &&
                (!pref.profile || findCard(snap, p.index)?.profile === pref.profile ||
                 snap.activeDeviceId === p.deviceId);
            if (done && snap.activeDeviceId !== null) {
                this.pending = null;
                this.choice = null;
                this._adopt(snap, true);
                pref = this.io.getPref();
            } else if (now < p.until) {
                this.state = 'switching';
                return this.state;
            } else {
                this.pending = null;
            }
        }

        // 2. Selection made elsewhere becomes the new preference.
        if (this.choice) {
            const c = this.choice;
            const sink = snap.sinks.find(s => s.name === c.name);
            const mine = sink && this.own.some(o => !o.name && o.index === sink.cardIndex);
            if (mine || (sink && !sink.usable) || now > c.until) {
                this.choice = null;
            } else if (active && sink && active.id === sink.id) {
                this.choice = null;
                if (this.external) {
                    // The tool that wrote our settings also switched the output.
                } else {
                    this._log('following manual selection of ' + sink.name);
                    this._adopt(snap, true);
                    pref = this.io.getPref();
                }
            } else {
                this.state = 'switching';
                return this.state;
            }
        }

        // 3. First run.
        if (!pref.device && !pref.card && !pref.sink) {
            if (active && active.usable && active.name !== 'auto_null')
                this._adopt(snap, false);
            this.state = 'watching';
            return this.state;
        }

        if (this.external && now < this.holdUntil) {
            this.state = 'switching';
            return this.state;
        }

        const card = resolveCard(snap, pref);
        const paused = this.io.isPaused();

        // 4. External settings write counts as an explicit choice.
        if (this.external) {
            this.external = false;
            if (card) {
                pref = {...pref, card: card.key || card.name, chosen: Boolean(pref.profile), sink: ''};
                const stereo = {...pref.stereo};
                if (card.key && pref.profile && !isSurroundProfile(pref.profile))
                    stereo[card.key] = pref.profile;
                pref.stereo = stereo;
                this.io.setPref(pref);
                if (hasProfile(card, pref.profile) && card.profile !== pref.profile)
                    this._startRestore(card, pref.profile);
                else
                    this.seen.set(card.index, card.profile);
            }
        }

        // 5. Migrate description-based pins to the stable card name.
        if (card && card.key && pref.card !== card.key) {
            const keep = hasProfile(card, pref.profile);
            pref = {...pref, card: card.key, profile: keep ? pref.profile : card.profile,
                chosen: keep && pref.chosen};
            this.io.setPref(pref);
        }

        if (this.restore && (!card || this.restore.index !== card.index))
            this.restore = null;

        if (card && !paused) {
            if (!this.seen.has(card.index) && !this.restore) {
                if (card.profile !== pref.profile && this._mayRestore(pref, card))
                    this._startRestore(card, pref.profile);
                else
                    this.seen.set(card.index, card.profile);
            }
            if (this.restore && this._stepRestore(snap, card, pref, now)) {
                this.state = 'switching';
                return this.state;
            }
            pref = this.io.getPref();
        }

        const target = card
            ? (snap.sinks.find(s => s.name === pref.sink && s.cardIndex === card.index && s.usable) ?? usableSink(snap, card))
            : (!isStableKey(pref.card) ? (snap.sinks.find(s => s.name === pref.sink && s.usable) ?? null) : null);
        const onTarget = Boolean(active && (card ? active.cardIndex === card.index : target && target.id === active.id));

        if (onTarget) {
            if (card) {
                const last = this.seen.get(card.index);
                const dev = findDevice(snap, snap.activeDeviceId);
                if (last !== undefined && last !== card.profile) {
                    this._log('following profile change on ' + (card.key || card.name) + ' -> ' + card.profile);
                    this._adopt(snap, true);
                } else if (dev && (dev.fp !== pref.device || active.name !== pref.sink)) {
                    if (last !== undefined && pref.sink && pref.sink === active.name &&
                        (pref.device.split('|')[2] ?? '') !== dev.port && pref.device.split('|')[2]) {
                        this._adopt(snap, true);
                    } else {
                        this.io.setPref({...pref, device: dev.fp, sink: active.name,
                            profile: pref.profile === card.profile ? pref.profile : card.profile,
                            chosen: pref.profile === card.profile && pref.chosen});
                    }
                }
                this.seen.set(card.index, card.profile);
            }
            this.resetFails();
            this.state = paused ? 'paused' : 'watching';
            return this.state;
        }

        if (paused) {
            if (card)
                this.seen.set(card.index, card.profile);
            this.state = 'paused';
            return this.state;
        }
        if (!target) {
            // Pinned card present but switched off by the system: turn it back on.
            if (card && !this.restore && card.profile === 'off' && pref.chosen &&
                this._mayRestore(pref, card) && card.usable && !this.gaveUp) {
                this._startRestore(card, pref.profile);
                this._stepRestore(snap, card, pref, now);
                this.state = 'switching';
                return this.state;
            }
            this.state = 'waiting';
            return this.state;
        }
        this._enforce(target, now);
        this.state = this.gaveUp ? 'failed' : 'switching';
        return this.state;
    }
}
