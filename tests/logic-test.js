// Run: gjs -m tests/logic-test.js
import System from 'system';
import {Nanny, pickStereoFallback, cardKeyFromSink, cardIndexForDevice, parseMetadataLine,
    parseShortCards, resolveCard} from '../extension/logic.js';

let failed = 0, passed = 0;
function eq(a, b, what) {
    if (JSON.stringify(a) === JSON.stringify(b)) {
        passed++;
    } else {
        failed++;
        print('FAIL ' + what + ': got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b));
    }
}

const RAD = 'Oland/Hainan HDMI Audio';
const A = 'output:analog-stereo+input:mono-fallback';
const D = 'output:iec958-stereo+input:mono-fallback';
const AC3 = 'output:iec958-ac3-surround-51+input:mono-fallback';
const H = 'output:hdmi-stereo';
const USB = 'alsa_card.usb-C-Media-00', GOOD = 'alsa_card.pci-0000_03_00.1', BAD = 'alsa_card.pci-0000_04_00.1';
const PORT = {[A]: 'analog-output-speaker', [D]: 'iec958-stereo-output', [AC3]: '', [H]: 'hdmi-output-0'};

// Minimal model of Gvc + WirePlumber.
function world(pref = {}, opts = {}) {
    const w = {t: 100000, calls: [], logs: [], paused: false, stuck: false, failProfiles: [],
        pref: {device: '', card: '', profile: '', sink: '', chosen: false, stereo: {}, ...pref}};
    const usbProfiles = [[A, 6501], [D, 5501], [AC3, 301]].map(([name, priority]) => ({name, priority}));
    w.cards = [
        {index: 71, key: BAD, name: RAD, profile: 'off', profiles: [{name: 'off'}, {name: H, priority: 5900}], usable: false, ports: []},
        {index: 70, key: GOOD, name: RAD, profile: H, profiles: [{name: 'off'}, {name: H, priority: 5900}], usable: true, ports: ['hdmi-output-0']},
        {index: 73, key: USB, name: 'USB Audio Device', profile: opts.usb ?? D, profiles: usbProfiles, usable: true,
            ports: ['analog-output-speaker', 'iec958-stereo-output']},
    ];
    w.card = i => w.cards.find(c => c.index === i);
    w.sinkName = c => 'alsa_output.' + c.key.slice(10) + '.' + c.profile.slice(7).split('+')[0];
    w.active = opts.active ?? 73;
    w.snap = () => {
        const sinks = w.cards.filter(c => c.profile !== 'off').map(c => ({id: c.index + 100, name: w.sinkName(c), cardIndex: c.index, usable: c.usable}));
        const devices = [];
        for (const c of w.cards.filter(x => x.usable)) {
            const opts2 = c.key === USB ? [A, D] : [H];
            if (c.profile === AC3)
                opts2.push(AC3);
            opts2.forEach((p, i) => {
                const port = PORT[p];
                devices.push({id: c.index * 10 + i, fp: (port || 'x') + '|' + c.name + '|' + port, port, origin: c.name,
                    sinkId: c.profile === p ? c.index + 100 : 0, cardIndex: c.index, profiles: [p], topProfile: p});
            });
        }
        const act = devices.find(d => d.sinkId === w.active + 100);
        return {cards: w.cards.map(c => ({...c})), sinks, devices, activeSinkId: w.active + 100, activeDeviceId: act ? act.id : null};
    };
    w.setConf = (i) => {
        const c = w.card(i);
        w.active = c.usable ? i : 73;
        w.n.configuredChanged(w.sinkName(c));
    };
    w.n = new Nanny({
        getPref: () => ({...w.pref}), setPref: p => { w.pref = {...p}; }, isPaused: () => w.paused,
        setDefault: id => { w.calls.push('default ' + (id - 100)); if (!w.stuck) w.setConf(id - 100); },
        changeOutput: id => {
            const d = w.snap().devices.find(x => x.id === id);
            w.calls.push('output ' + id);
            w.card(d.cardIndex).profile = d.topProfile;
            w.setConf(d.cardIndex);
        },
        changeProfile: (i, p) => { w.calls.push('profile ' + i + ' ' + p); if (!w.failProfiles.includes(p)) w.card(i).profile = p; },
        now: () => w.t, log: m => w.logs.push(m),
    });
    w.n.monitorStarted();
    w.n.configuredChanged(w.sinkName(w.card(w.active)), true);
    w.run = (secs = 10) => { for (let i = 0; i < secs * 2; i++) { w.n.check(w.snap()); w.t += 500; } return w.n.state; };
    return w;
}
const pin = (key, profile, extra = {}) => ({device: 'x|y|z', card: key, profile, chosen: true, ...extra});

eq(cardKeyFromSink('alsa_output.pci-0000_03_00.1.hdmi-stereo'), GOOD, 'alsa key');
eq(cardKeyFromSink('bluez_output.08_EB_ED_83_32_13.1'), 'bluez_card.08_EB_ED_83_32_13', 'bluez key');
eq(cardKeyFromSink('auto_null'), '', 'virtual key');
eq(parseMetadataLine("update: id:0 key:'default.configured.audio.sink' value:'{ \"name\": \"foo\" }' type:'Spa:String:JSON'"), {name: 'foo'}, 'metadata');
eq(parseMetadataLine("update: id:0 key:'default.audio.sink' value:'{\"name\":\"foo\"}' type:'Spa:String:JSON'"), null, 'other metadata');
eq([...parseShortCards('70\talsa_card.a\talsa\n')], [[70, 'alsa_card.a']], 'short cards');

// Legacy pin with duplicate descriptions, unplugged card listed first.
let w = world({device: 'hdmi-output-0|' + RAD + '|hdmi-output-0', card: RAD, profile: H});
w.card(71).profile = H;
eq(w.run(), 'watching', 'legacy duplicate: settles');
eq([w.pref.card, w.active, w.calls], [GOOD, 70, ['default 70']], 'legacy duplicate: picks usable card');
w = world({device: 'hdmi-output-0|' + RAD + '|hdmi-output-0', card: RAD, profile: H});
w.run();
eq(w.calls, ['default 70'], 'legacy duplicate: does not wake the unplugged card');
eq(cardIndexForDevice(w.cards, [], {sinkId: 0, origin: RAD, port: 'hdmi-output-0', topProfile: H}), 70, 'streamless duplicate');

// Pinned card unplugged: wait, never enforce.
w = world(pin(BAD, H));
w.card(71).profile = H;
eq([w.run(), w.calls], ['waiting', []], 'unavailable pin is left alone');
eq(resolveCard(w.snap(), {card: 'alsa_card.gone', device: 'a|' + RAD + '|b'}), null, 'absent stable key');

// Manual selection elsewhere sticks.
w = world(pin(USB, D));
w.run(3);
w.setConf(70);
eq([w.run(), w.pref.card, w.active, w.calls], ['watching', GOOD, 70, []], 'manual choice adopted');
// ...even when the Gvc event arrives first.
w = world(pin(USB, D));
w.run(3);
w.active = 70;
w.n.check(w.snap());
w.t += 200;
w.n.configuredChanged(w.sinkName(w.card(70)));
eq([w.run(), w.pref.card, w.calls], ['watching', GOOD, []], 'late metadata adopted');
// ...and while paused.
w = world(pin(USB, D));
w.paused = true;
w.run(2);
w.setConf(70);
eq([w.run(), w.pref.card], ['paused', GOOD], 'manual choice while paused');

// Drift without a configured change is corrected.
w = world(pin(GOOD, H), {active: 70});
w.run(3);
w.active = 73;
eq([w.run(), w.active, w.pref.card], ['watching', 70, GOOD], 'drift corrected');

// Repeated failure stops.
w = world(pin(GOOD, H));
w.stuck = true;
eq([w.run(120), w.calls.length], ['failed', 5], 'gives up after 5 tries');

// Choosing analog in the menu saves analog, not the old digital profile.
w = world(pin(USB, D));
w.run(3);
w.n.select(w.snap(), 730);
eq(w.pref.profile, A, 'menu selection saves the new profile');
eq([w.run(), w.pref.profile, w.pref.stereo[USB]], ['watching', A, A], 'analog remembered');

// Auto-pinned digital profile is not enforced later.
w = world();
w.run(3);
eq([w.pref.profile, w.pref.chosen], [D, false], 'auto pin');
w = world(pin(USB, D, {chosen: false}), {usb: A});
eq([w.run(), w.calls, w.card(73).profile], ['watching', [], A], 'unchosen digital not restored');

// Chosen profile restored at login; same-card change followed.
w = world(pin(USB, AC3));
eq([w.run(), w.card(73).profile], ['watching', AC3], 'chosen profile restored');
w.card(73).profile = A;
eq([w.run(), w.pref.profile, w.pref.stereo[USB]], ['watching', A, A], 'same-card change followed');

// Surround fallback.
const usb = w.card(73);
eq(pickStereoFallback(usb, AC3, undefined), A, 'fallback prefers analog');
eq(pickStereoFallback(usb, AC3, D), D, 'fallback uses remembered choice');
eq(pickStereoFallback({profiles: [{name: D}]}, AC3, ''), D, 'fallback on digital-only card');
w = world(pin(USB, AC3, {stereo: {[USB]: A}}));
w.failProfiles = [AC3];
eq([w.run(20), w.card(73).profile, w.pref.profile], ['watching', A, A], 'failed surround falls back to analog');

// ammonite-spdif-probe writes a description and a profile.
w = world(pin(GOOD, H), {active: 70});
w.run(3);
w.pref = {...w.pref, card: 'USB Audio Device', profile: AC3};
w.n.externalChange();
w.card(73).profile = AC3;
eq([w.run(), w.pref.card, w.pref.profile, w.active], ['watching', USB, AC3, 73], 'external probe write');

// No metadata monitor.
w = world(pin(USB, D));
w.n.monitorStopped();
w.run(5);
w.active = 70;
eq([w.run(), w.pref.card], ['watching', GOOD], 'heuristic without monitor');

print(passed + ' passed, ' + failed + ' failed');
System.exit(failed ? 1 : 0);
