'use strict';
/*
 * cancel_hold.js - EXPERIMENTAL, ships Off (setting "2WD: Cancel hold 4 s"): HOLD the cruise
 * control's Cancel key 4 s -> xDrive off; hold it again -> back on (where "xDrive on" is offered).
 * The switch runs through XDriveControl.triggerToggle(), which enforces the SAME gate (Stationary,
 * the "2WD Mode" setting, a live diagnostic link), so this never fires while the car moves.
 *
 * Taken from cauliflowermossgrape/idrive7-apps apps/live_adjustments/cancel_hold.js (MIT), adapted
 * to OVERBOOST's own diagnostic link (xdrive.js's this.link.diag.physical(ecu, sid, data, timeoutMs,
 * accept), the same one xDrive itself uses) instead of upstream's separate ReadOnlyDiag kit module,
 * which this repo does not have.
 *
 * How the press is seen: the head unit gets no event for these keys. The BDC (body domain
 * controller, 0x40) reads the MFL keys over LIN and reports them by UDS 22, under a DID that
 * depends on the BDC variant:
 *   - BDC_G05: 0xE4B4 LENKRAD_MFL_TASTEN, 18 one-byte fields; STAT_FGR_OFF (index 5) is the
 *     Cancel key, 00 / 01 pressed.
 *   - BDC_G11: 0xD081 LENKRAD_MFL, 14 one-byte fields, none documented as Cancel.
 * D081 is tried first, E4B4 when it is refused. Polled every 250 ms, only while the setting is on
 * and xDrive (2WD) is on.
 *
 * On E4B4 the Cancel byte is known. On D081 (or if E4B4's byte is not the one on a wheel) the key
 * is LEARNED once: Settings -> "2WD: Cancel hold 4 s" -> Learn, then hold Cancel ~3 s and release.
 * The fields that changed while held AND went back on release become the key's signature. Only the
 * 4 s hold is used: a short press can fall between two polls.
 */
const BDC = 0x40;
const DIDS = [0xD081, 0xE4B4];         // BDC_G11 LENKRAD_MFL, BDC_G05 LENKRAD_MFL_TASTEN
const KNOWN = { 0xE4B4: [[5, 0x01]] };  // STAT_FGR_OFF = 01 (pressed)
const DID_SGBD_INDEX = 0xF150;
const POLL_MS = 250;
const HOLD_MS = 4000;                  // hold the key this long -> fire (xDrive off / back on)
const LEARN_HOLD_MS = 1500;            // learn: the same change held this long is the candidate
const LEARN_RELEASE_MS = 20000;        // learn: ...and some of it must go back within this
const REARM_MS = 3000;                 // ignore holds for this long after a fire
const SETTING = 'xdriveWheel';         // off | learn | on
const SIGNATURE = 'xdriveWheelKey';    // learned "E4B4:index=value,..." (hex values; no prefix = D081), kept in settings.json

const hx = (b) => ('0' + (b & 0xFF).toString(16)).slice(-2).toUpperCase();
const hexOf = (bytes) => bytes.map(hx).join(' ');
const didHex = (d) => d.toString(16).toUpperCase();
/** "E4B4:15=01" -> { did: 0xE4B4, sig: [[15, 1]] }; "3=01" (no prefix) is a D081 signature */
function parseStored(s) {
    if (typeof s !== 'string' || !s) return null;
    const m = /^([0-9A-Fa-f]{4}):(.*)$/.exec(s);
    const sig = parseSignature(m ? m[2] : s);
    return sig ? { did: m ? parseInt(m[1], 16) : 0xD081, sig } : null;
}
function parseSignature(s) {
    if (typeof s !== 'string' || !s) return null;
    const out = s.split(',').map((p) => p.split('=')).filter((p) => p.length === 2)
        .map((p) => [parseInt(p[0], 10), parseInt(p[1], 16)]).filter((p) => p[0] >= 0 && p[1] >= 0);
    return out.length ? out : null;
}
const formatSignature = (sig) => sig.map((p) => p[0] + '=' + hx(p[1])).join(',');

class CancelHold {
    /** ctx: the app's ctx (log, settings). opts: { fire: () => Promise, armed: () => bool, link: {available, diag}, now? } */
    constructor(ctx, opts) {
        this.ctx = ctx;
        this.log = ctx.log;
        this.settings = ctx.settings;
        this.fire = opts.fire;
        this.armed = opts.armed || (() => true);
        this.actionLabelFn = typeof opts.actionLabel === 'function' ? opts.actionLabel : () => (opts.actionLabel || 'xDrive off / on');
        this.targetFn = opts.target || (() => null);
        this.link = opts.link;
        this.now = opts.now || (() => Date.now());
        this.timer = null;
        this.polling = false;
        this.supported = null;          // false: the BDC refused every DID (this BDC does not report the MFL keys)
        this.didAt = 0;                 // index in DIDS being tried / used
        this.bdcIndex = null;
        this.bytes = null;
        this.idle = null;               // reply with no button pressed (taken when polling / learning starts)
        this.downAt = 0;                // the key held since
        this.firedFor = 0;
        this.blockedUntil = 0;
        this.learn = null;              // { key, candidate, since, heldAt }
        this.note = null;
    }

    get mode() { const m = this.settings && this.settings.get(SETTING); return m === 'learn' || m === 'on' ? m : 'off'; }
    get did() { return DIDS[this.didAt]; }
    /** The key's signature for the DID in use: learned for it, else the documented one (E4B4). */
    get signature() {
        const st = parseStored(this.settings && this.settings.get(SIGNATURE));
        if (st && st.did === this.did) return st.sig;
        return KNOWN[this.did] || null;
    }
    /** Poll only when it can matter: learning, or the gesture on with xDrive (2WD) on. */
    active() { return this.mode === 'learn' || (this.mode === 'on' && this.armed()); }

    start() {
        if (this.settings && this.settings.onChange) {
            this.settings.onChange((key) => {
                if (key !== SETTING) return;
                this.idle = null; this.learn = null; this.downAt = 0; this.note = null;
                if (this.supported === false) { this.supported = null; this.didAt = 0; this.bytes = null; }
                this.log.info('wheel: Cancel hold ' + this.mode);
            });
        }
        const st = parseStored(this.settings && this.settings.get(SIGNATURE));
        this.log.info('wheel: Cancel hold ' + this.mode + (st ? ' (learned ' + didHex(st.did) + ':' + formatSignature(st.sig) + ')' : ' (E4B4: byte 6 known; D081: to be learned)'));
        this.timer = setInterval(() => { this.poll().catch((e) => this.log.warn('wheel poll: ' + e)); }, POLL_MS);
        if (this.timer.unref) this.timer.unref();
    }

    stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

    /** One 22 <DID> to the BDC; the reply drives learning and the hold. */
    async poll() {
        if (this.polling || this.supported === false || !this.active()) return;
        if (!this.link || !this.link.available || !this.link.diag) return;
        this.polling = true;
        try {
            if (this.bdcIndex === null) {
                const id = await this._read(DID_SGBD_INDEX);
                if (id && id[0] === 0x62) { this.bdcIndex = hexOf(id.slice(3)).replace(/ /g, '').replace(/^0+(?=.{6})/, ''); this.log.info('wheel: BDC ' + this.bdcIndex); }
            }
            this.onReply(await this._read(this.did));
        } finally { this.polling = false; }
    }

    async _read(did) {
        try {
            const hi = (did >> 8) & 0xFF, lo = did & 0xFF;
            return await this.link.diag.physical(BDC, 0x22, [hi, lo], 2500,
                (u) => (u[0] === 0x62 && u[1] === hi && u[2] === lo) || (u[0] === 0x7F && u[1] === 0x22));
        } catch (e) { return null; }
    }

    /** A DID reply (or null / undefined when none came). Exposed for the tests. */
    onReply(uds) {
        if (!uds || !uds.length) return;                       // no answer: keep the state, try again
        const did = this.did, name = didHex(did);
        if (uds[0] === 0x7F) {
            if (this.supported !== true && this.didAt + 1 < DIDS.length) {
                this.log.info('wheel: BDC refused 22 ' + name + ' (7F 22 ' + hx(uds[2]) + '), trying ' + didHex(DIDS[this.didAt + 1]));
                this.didAt++;
                this.idle = null; this.bytes = null;
                return;
            }
            this.supported = false;
            this.note = 'This BDC does not report the steering-wheel buttons (NRC ' + hx(uds[2]) + ')';
            this.log.warn('wheel: BDC refused 22 ' + name + ' (7F 22 ' + hx(uds[2]) + ') - Cancel gesture unavailable');
            return;
        }
        if (uds[0] !== 0x62 || uds[1] !== (did >> 8) || uds[2] !== (did & 0xFF)) return;
        if (this.supported !== true) this.log.info('wheel: BDC reports the MFL keys in ' + name + (KNOWN[did] ? ' (Cancel byte known)' : ' (Cancel byte to be learned)'));
        this.supported = true;
        const bytes = uds.slice(3), now = this.now();
        if (!this.bytes || hexOf(bytes) !== hexOf(this.bytes)) this.log.info('wheel ' + name + ' ' + hexOf(bytes));
        this.bytes = bytes;
        if (!this.idle) { this.idle = bytes.slice(); this.log.info('wheel: idle ' + name + ' ' + hexOf(bytes)); return; }
        if (this.mode === 'learn') this._learn(bytes, now);
        else if (this.mode === 'on') this._hold(bytes, now);
    }

    _diff(bytes) { const out = []; bytes.forEach((b, i) => { if (b !== this.idle[i]) out.push([i, b]); }); return out; }

    _learn(bytes, now) {
        const diff = this._diff(bytes), key = formatSignature(diff);
        const L = this.learn;
        if (!L || !L.heldAt) {
            if (!diff.length) { this.learn = null; this.note = 'Hold Cancel about 3 s, then release'; return; }
            if (!L || L.key !== key) { this.learn = { key, candidate: diff, since: now, heldAt: 0 }; return; }
            if (now - L.since >= LEARN_HOLD_MS) { L.heldAt = now; this.note = 'Got it · now release Cancel'; this.log.info('wheel: learn candidate ' + key); }
            return;
        }
        const back = L.candidate.filter((p) => bytes[p[0]] === this.idle[p[0]]);
        if (back.length) {
            const latched = L.candidate.filter((p) => back.indexOf(p) < 0);
            this.log.info('wheel: learned Cancel = ' + formatSignature(back) + (latched.length ? ' (latched, left out: ' + formatSignature(latched) + ')' : ''));
            this.settings.set(SIGNATURE, didHex(this.did) + ':' + formatSignature(back));
            this.settings.set(SETTING, 'on');                     // resets learn / idle through onChange
            this.note = 'Cancel learned · hold Cancel 4 s: ' + this.actionLabelFn();
        } else if (now - L.heldAt >= LEARN_RELEASE_MS) {
            this.log.warn('wheel: learn failed - ' + L.key + ' did not go back after release (a latch, not the button)');
            this.learn = null;
            this.note = 'Not learned: that value stays after release · try again';
        }
    }

    _hold(bytes, now) {
        const sig = this.signature;
        const down = !!sig && sig.every((p) => bytes[p[0]] === p[1]);
        if (!down) { this.downAt = 0; return; }
        if (!this.downAt) { this.downAt = now; this.log.info('wheel: Cancel down'); }
        if (now < this.blockedUntil || this.firedFor === this.downAt) return;
        if (now - this.downAt >= HOLD_MS) {
            this.firedFor = this.downAt;
            this.blockedUntil = now + REARM_MS;
            this.log.info('wheel: Cancel held ' + (now - this.downAt) + ' ms -> ' + this.actionLabelFn());
            Promise.resolve().then(() => this.fire()).catch((e) => this.log.error('wheel fire', e));
        }
    }

    /** For the screen. */
    view() {
        const sig = this.signature;
        let text;
        if (this.supported === false) text = this.note;
        else if (this.mode === 'off') text = 'Cancel gesture off (Settings)';
        else if (this.mode === 'learn') text = this.note || 'Learn: hold Cancel about 3 s, then release';
        else if (this.supported === null) text = 'Looking for the steering-wheel buttons in the BDC...';
        else if (!sig) text = 'Cancel not learned yet · Settings > 2WD: Cancel hold 4 s > Learn';
        else if (this.downAt) text = 'Cancel held ' + Math.min(HOLD_MS / 1000, Math.floor((this.now() - this.downAt) / 1000)) + ' / ' + (HOLD_MS / 1000) + ' s';
        else text = this.note || 'Hold Cancel 4 s: ' + this.actionLabelFn();
        return { mode: this.mode, target: this.targetFn(), learned: !!sig, text, bdc: this.bdcIndex, did: didHex(this.did), raw: this.bytes ? hexOf(this.bytes) : null };
    }
}

module.exports = { CancelHold, parseSignature, parseStored, formatSignature, HOLD_MS, POLL_MS, DIDS };
