/* MLB Lockout Countdown — shared renderer, audio engine and transport.
 *  · display.html  = OBS Browser Source (1920x1080, transparent)
 *  · index.html    = control window (embeds display.html?preview=1 as its monitor)
 *  · transport: Jomboy Cloudflare relay (WebSocket push + stored state) + BroadcastChannel
 *  · the display runs its own clock off an absolute target — no per-second messages, ever.
 */
window.LC = (() => {
  const HUB_DEFAULT = 'https://jomboy-relay.jomboymedia.workers.dev';
  const BC_PREFIX = 'mlblock-';

  // CBA expires 11:59 PM ET Dec 1 2026 → lockout at 12:00 AM ET Dec 2 2026 (EST, UTC-5)
  const TARGET_DEFAULT = Date.parse('2026-12-02T00:00:00-05:00');
  const SCRIPT_DEFAULT = 'Warning! Warning! Major League Baseball is officially in a lock out. Please do not panic. Warning! Warning!';

  const DEFAULT = {
    target: TARGET_DEFAULT,
    mode: 'auto',           // auto = countdown then "locked out for" count-up; tracker = "DAY N" look; deal = all clear
    show: true,
    x: 60, y: 210, scale: 0.72,  // left edge / distance from bottom of frame (sits above the title bar)
    label: 'LOCKOUT CLOCK',
    lockedLabel: 'LOCKED OUT FOR',
    trackerLabel: 'MLB LOCKOUT TRACKER',
    trackerSub: 'LOCKED OUT',
    autoFire: true,
    finalBeeps: true,
    voice: 'rec:fred',
    script: SCRIPT_DEFAULT,
    siren: 'wail',
    volume: 0.8,
    audioOn: 'both',        // display | control | both
    alarm: null,            // { id, at, kind: full|siren|voice|allclear|stop }
  };

  const VOICES = [
    ['rec:fred', 'Fred — classic robot PA (recorded)'],
    ['rec:zarvox', 'Zarvox — alien mothership (recorded)'],
    ['rec:daniel', 'Daniel — calm British "do not panic" (recorded)'],
    ['rec:badnews', 'Bad News — sung, very dramatic (recorded)'],
    ['tts', 'Live text-to-speech (reads the edited script)'],
  ];

  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const pad = n => String(n).padStart(2, '0');
  const wait = ms => new Promise(r => setTimeout(r, ms));

  // ET wall-clock string <-> epoch ms
  function etOffsetMs(ms) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms;
  }
  const etToMs = str => { const g = Date.parse(str + ':00Z'); return g - etOffsetMs(g); };
  function msToEt(ms) { const d = new Date(ms + etOffsetMs(ms)); return d.toISOString().slice(0, 16); }
  function prettyEt(ms) {
    return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
      .format(new Date(ms)).replace(',', ' ·').toUpperCase() + ' ET';
  }
  function split(ms) {
    const s = Math.floor(Math.abs(ms) / 1000);
    return { d: Math.floor(s / 86400), h: Math.floor(s / 3600) % 24, m: Math.floor(s / 60) % 60, s: s % 60 };
  }

  // ── audio engine ───────────────────────────────────────────────────────
  function createAudio() {
    let ctx = null, master = null, meter = null;
    const ensure = () => {
      if (!ctx) { ctx = new (window.AudioContext || window.webkitAudioContext)(); master = ctx.createGain(); master.connect(ctx.destination); meter = ctx.createAnalyser(); master.connect(meter); }
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      return ctx;
    };
    const api = {
      volume: 0.8,
      get locked() { return !ctx || ctx.state !== 'running'; },
      unlock() { ensure(); },
      level() { if (!meter) return 0; const d = new Float32Array(meter.fftSize); meter.getFloatTimeDomainData(d); return Math.sqrt(d.reduce((a, x) => a + x * x, 0) / d.length); },
      // runs until stop() — scheduled ahead in 90s chunks and topped up, so it never runs out
      siren(style = 'wail') {
        const c = ensure(), t0 = c.currentTime + 0.02;
        const out = c.createGain(); out.gain.value = 0; out.connect(master);
        out.gain.linearRampToValueAtTime(0.22 * api.volume, t0 + 0.15);
        const lp = c.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 2600; lp.connect(out);
        const oscs = [];
        const osc = (type, detune = 0, dest = lp) => { const o = c.createOscillator(); o.type = type; o.detune.value = detune; o.connect(dest); o.start(t0); oscs.push(o); return o; };
        let period, one;
        if (style === 'hilo') {
          const a = osc('square'), b = osc('triangle', 6);
          period = 0.9;
          one = T => [a, b].forEach(o => { o.frequency.setValueAtTime(960, T); o.frequency.setValueAtTime(770, T + 0.45); });
        } else if (style === 'klaxon') {
          const g = c.createGain(); g.gain.value = 0; g.connect(lp);
          const a = osc('sawtooth', 0, g), b = osc('sawtooth', 14, g);
          period = 0.9;
          one = T => {
            [a, b].forEach(o => { o.frequency.setValueAtTime(170, T); o.frequency.exponentialRampToValueAtTime(420, T + 0.55); });
            g.gain.setValueAtTime(0, T); g.gain.linearRampToValueAtTime(1, T + 0.05);
            g.gain.setValueAtTime(1, T + 0.6); g.gain.linearRampToValueAtTime(0, T + 0.68);
          };
        } else { // wail
          const a = osc('sawtooth'), b = osc('sine', -8);
          period = 2.4;
          one = T => [a, b].forEach(o => { o.frequency.setValueAtTime(480, T); o.frequency.exponentialRampToValueAtTime(1350, T + 1.3); o.frequency.exponentialRampToValueAtTime(480, T + 2.4); });
        }
        const sched = (from, to) => { let t = from; while (t < to) { one(t0 + t); t += period; } return t; };
        let until = sched(0, 90), dead = false;
        const topUp = setInterval(() => { if (!dead && until - (c.currentTime - t0) < 70) until = sched(until, until + 90); }, 5000);
        return {
          duck(level) { if (dead) return; const n = c.currentTime; out.gain.cancelScheduledValues(n); out.gain.setValueAtTime(out.gain.value, n); out.gain.linearRampToValueAtTime(0.22 * api.volume * level, n + 0.25); },
          stop(fade = 0.35) {
            if (dead) return; dead = true; clearInterval(topUp); const n = c.currentTime;
            out.gain.cancelScheduledValues(n); out.gain.setValueAtTime(out.gain.value, n); out.gain.linearRampToValueAtTime(0, n + fade);
            oscs.forEach(o => { try { o.stop(n + fade + 0.05); } catch {} });
          },
        };
      },
      pip(final = false) {
        const c = ensure(), n = c.currentTime;
        const o = c.createOscillator(), g = c.createGain(); o.type = 'square'; o.frequency.value = final ? 1320 : 880;
        g.gain.setValueAtTime(0.0001, n); g.gain.exponentialRampToValueAtTime(0.16 * api.volume, n + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, n + (final ? 0.5 : 0.14));
        o.connect(g); g.connect(master); o.start(n); o.stop(n + 0.6);
      },
      chime() { // all clear
        const c = ensure(), n = c.currentTime;
        [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
          const o = c.createOscillator(), g = c.createGain(); o.type = 'triangle'; o.frequency.value = f;
          const t = n + i * 0.16; g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.25 * api.volume, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 1.4);
          o.connect(g); g.connect(master); o.start(t); o.stop(t + 1.5);
        });
      },
      current: null,
      voice(key, script) {
        // returns { done: Promise, stop() }
        if (key.startsWith('rec:') && (script || SCRIPT_DEFAULT).trim() === SCRIPT_DEFAULT && window.LOCKOUT_VOICES?.[key.slice(4)]) {
          const a = new Audio(window.LOCKOUT_VOICES[key.slice(4)]); a.volume = Math.min(1, api.volume);
          const done = new Promise(r => { a.onended = r; a.onerror = r; setTimeout(r, 30000); });
          a.play().catch(() => {});
          return { done, stop() { a.pause(); } };
        }
        const ss = window.speechSynthesis;
        if (!ss) return { done: wait(9000), stop() {} };
        ss.cancel();
        const u = new SpeechSynthesisUtterance(script || SCRIPT_DEFAULT);
        const want = key.startsWith('rec:') ? key.slice(4) : 'fred';
        const v = ss.getVoices().find(v => v.name.toLowerCase().replace(/\s/g, '').startsWith(want)) || ss.getVoices().find(v => /^en/i.test(v.lang));
        if (v) u.voice = v;
        u.rate = 0.92; u.pitch = 0.8; u.volume = Math.min(1, api.volume);
        const done = new Promise(r => { u.onend = r; u.onerror = r; setTimeout(r, 30000); });
        ss.speak(u);
        return { done, stop() { ss.cancel(); } };
      },
    };
    return api;
  }

  // ── alarm sequencer (shared by display and control) ─────────────────────
  function createAlarm({ audio, onVisual }) {
    let run = 0, siren = null, voice = null;
    const stopAll = () => { run++; siren && siren.stop(); voice && voice.stop(); siren = voice = null; onVisual(null); };
    // full + siren keep going (sound and picture) until a Stop. resume = rejoin a running alarm without replaying the voice.
    async function fire(kind, s, withAudio, resume = false) {
      stopAll();
      if (kind === 'stop') return;
      const my = run;
      const alive = () => my === run;
      audio.volume = s.volume;
      onVisual(kind);
      if (kind === 'allclear') { withAudio && audio.chime(); await wait(6000); if (alive()) onVisual(null); return; }
      if (kind === 'voice') {
        if (!withAudio) { await wait(11000); if (alive()) onVisual(null); return; }
        voice = audio.voice(s.voice, s.script); await voice.done; if (alive()) onVisual(null); return;
      }
      if (!withAudio) return;              // picture stays up until Stop
      siren = audio.siren(s.siren);
      if (kind === 'siren' || resume) return;
      // full: siren, then the voice over a ducked siren, then the siren back up — and it stays up
      await wait(2300); if (!alive()) return;
      siren.duck(0.14);
      voice = audio.voice(s.voice, s.script);
      await voice.done; if (!alive()) return;
      siren.duck(1);
    }
    return { fire, stop: stopAll };
  }

  // ── display renderer ───────────────────────────────────────────────────
  function mountDisplay(root, { muted = false } = {}) {
    root.innerHTML = `
      <div class="lc-card" data-hidden="1">
        <div class="lc-beacon"><i></i></div>
        <div class="lc-tape"><span class="lc-label"></span></div>
        <div class="lc-digits">
          <div class="u"><b data-k="d">00</b><i>DAYS</i></div><em>:</em>
          <div class="u"><b data-k="h">00</b><i>HRS</i></div><em>:</em>
          <div class="u"><b data-k="m">00</b><i>MIN</i></div><em>:</em>
          <div class="u"><b data-k="s">00</b><i>SEC</i></div>
        </div>
        <div class="lc-deal">BASEBALL IS SAVED</div>
        <div class="lc-day">
          <div class="dn"><b>1</b></div>
          <div class="dt"><span class="unit">DAY</span><span class="sub"></span><span class="hms">00:00:00</span></div>
        </div>
        <div class="lc-stamp">DO NOT<br>PANIC</div>
      </div>
      <div class="lc-alarm">
        <div class="strobe"></div><div class="beam l"></div><div class="beam r"></div>
        <div class="plate">
          <div class="w">⚠ WARNING! WARNING!</div>
          <div class="txt">
            <div class="m">MAJOR LEAGUE BASEBALL IS OFFICIALLY IN A LOCKOUT</div>
            <div class="p">PLEASE DO NOT PANIC</div>
          </div>
        </div>
        <div class="clear">✓ ALL CLEAR — BASEBALL IS SAVED ✓</div>
      </div>
      <div class="lc-unmute">Click once to enable sound (not needed in OBS)</div>`;
    const card = root.querySelector('.lc-card');
    const alarmEl = root.querySelector('.lc-alarm');
    const unmute = root.querySelector('.lc-unmute');
    const dig = Object.fromEntries([...root.querySelectorAll('.lc-digits b')].map(b => [b.dataset.k, b]));
    const labelEl = root.querySelector('.lc-label');
    const dayUnit = root.querySelector('.lc-day .unit'), dayN = root.querySelector('.lc-day .dn b'), daySub = root.querySelector('.lc-day .sub'), dayHms = root.querySelector('.lc-day .hms');
    const audio = createAudio();
    const alarm = createAlarm({ audio, onVisual: k => { alarmEl.dataset.kind = k || ''; alarmEl.classList.toggle('on', !!k); } });

    let s = { ...DEFAULT }, lastAlarm = null, prevRemain = null, prevTarget = null, lastSec = null, booted = false;
    const playsAudio = () => !muted && (s.audioOn === 'display' || s.audioOn === 'both');

    if (!muted && !window.obsstudio) {
      const tryUnlock = () => { audio.unlock(); setTimeout(() => unmute.classList.toggle('on', audio.locked), 50); };
      document.addEventListener('pointerdown', tryUnlock);
      setTimeout(() => { audio.unlock(); unmute.classList.toggle('on', audio.locked); }, 400);
    } else if (!muted) audio.unlock();

    function apply(next) {
      if (!next || typeof next !== 'object' || !('target' in next)) return;
      if (s.seq && next.seq && next.seq <= s.seq) return;
      s = { ...DEFAULT, ...next };
      audio.volume = s.volume;
      card.style.left = s.x + 'px';
      card.style.bottom = s.y + 'px';
      card.style.setProperty('--sc', s.scale);
      card.dataset.hidden = s.show ? '' : '1';
      const a = s.alarm;
      if (a && a.id !== lastAlarm) {
        lastAlarm = a.id;
        const age = Date.now() - a.at;
        if (a.kind === 'stop') alarm.stop();
        // stored state replays on connect: fresh alarms fire normally; a refreshed source rejoins a
        // siren that's still running (nobody has hit Stop) without replaying the voice
        else if (age < (booted ? 20000 : 8000)) alarm.fire(a.kind, s, playsAudio());
        else if (!booted && (a.kind === 'full' || a.kind === 'siren') && age < 30 * 60e3) alarm.fire(a.kind, s, playsAudio(), true);
      }
      booted = true;
      tick();
    }

    function tick() {
      const now = Date.now(), remain = s.target - now;
      const deal = s.mode === 'deal', tracker = s.mode === 'tracker';
      const locked = !deal && !tracker && remain <= 0;
      const t = split(remain);
      card.classList.toggle('tracker', tracker);
      if (tracker) { // counts from the lockout start (target); the first 24 hours read "1 DAY LOCKED OUT"
        const el = Math.max(0, -remain), e = split(el), n = Math.floor(el / 86400e3) + 1;
        dayN.textContent = n;
        dayUnit.textContent = n === 1 ? 'DAY' : 'DAYS';
        dayHms.textContent = `${pad(e.h)}:${pad(e.m)}:${pad(e.s)}`;
        daySub.textContent = s.trackerSub;
        labelEl.textContent = s.trackerLabel;
        ['deal', 'locked', 'hot', 'final', 'ten'].forEach(c => card.classList.remove(c));
        prevRemain = remain; prevTarget = s.target;
        return;
      }
      dig.d.textContent = pad(t.d); dig.h.textContent = pad(t.h); dig.m.textContent = pad(t.m); dig.s.textContent = pad(t.s);
      card.classList.toggle('deal', deal);
      card.classList.toggle('locked', locked);
      card.classList.toggle('hot', !deal && !locked && remain < 3600e3);
      card.classList.toggle('final', !deal && !locked && remain < 60e3);
      card.classList.toggle('ten', !deal && !locked && remain < 10.5e3);
      labelEl.textContent = deal ? '✓ ALL CLEAR ✓' : `⚠ ${locked ? s.lockedLabel : s.label} ⚠`;
      // the last ten seconds: beep
      if (!deal && !locked && remain < 10.5e3 && t.s !== lastSec) {
        if (s.finalBeeps && playsAudio() && remain > 0) audio.pip(false);
      }
      lastSec = t.s;
      // crossing zero
      // (only a real tick across zero — not the target being moved into the past)
      if (prevRemain !== null && prevTarget === s.target && prevRemain > 0 && remain <= 0 && !deal && s.autoFire) alarm.fire('full', s, playsAudio());
      prevRemain = remain; prevTarget = s.target;
    }
    setInterval(tick, 200); tick();
    return { apply, alarm, audio, get state() { return s; } };
  }

  function fitStage(stage, box) {
    const go = () => { const w = box.clientWidth, h = box.clientHeight; if (!w || !h) return; stage.style.transform = `scale(${Math.min(w / 1920, h / 1080)})`; };
    new ResizeObserver(go).observe(box); go();
  }

  // ── transport — Jomboy relay + BroadcastChannel ────────────────────────
  const hubOf = params => (params.get('hub') || HUB_DEFAULT).replace(/\/$/, '');
  function publisher(hub, getRoom, onStatus) {
    let bc = null, bcRoom = null, inflight = 0;
    return async payload => {
      const room = getRoom();
      if (bcRoom !== room) { try { bc && bc.close(); bc = new BroadcastChannel(BC_PREFIX + room); bcRoom = room; } catch { bc = null; } }
      try { bc && bc.postMessage(payload); } catch {}
      const my = ++inflight;
      onStatus('sending…', '');
      try {
        const r = await fetch(`${hub}/r/${encodeURIComponent(room)}`, { method: 'POST', body: JSON.stringify(payload), signal: AbortSignal.timeout(6000) });
        const j = await r.json().catch(() => ({}));
        if (my !== inflight) return;
        if (!r.ok) throw new Error('HTTP ' + r.status);
        onStatus(`connected · ${j.sent ?? 0} screen${j.sent === 1 ? '' : 's'} listening`, 'ok');
      } catch { if (my === inflight) onStatus('relay unreachable — OBS will not update', 'bad'); }
    };
  }
  async function fetchRoom(hub, room) {
    const r = await fetch(`${hub}/r/${encodeURIComponent(room)}?t=${Date.now()}`, { cache: 'no-store', signal: AbortSignal.timeout(6000) });
    const t = await r.text();
    return t && t !== 'null' ? JSON.parse(t) : null;
  }
  function subscribe(hub, room, apply) {
    try { new BroadcastChannel(BC_PREFIX + room).onmessage = e => apply(e.data); } catch {}
    const url = `${hub}/r/${encodeURIComponent(room)}`;
    let backoff = 2000;
    const open = () => {
      try {
        const ws = new WebSocket(url.replace(/^http/, 'ws'));
        ws.onopen = () => { backoff = 2000; };
        ws.onmessage = ev => { try { apply(JSON.parse(ev.data)); } catch {} };
        ws.onclose = () => { setTimeout(open, backoff); backoff = Math.min(backoff * 2, 30000); };
      } catch { setTimeout(open, backoff); }
    };
    open();
    const poll = () => fetchRoom(hub, room).then(apply).catch(() => {});
    poll(); setInterval(poll, 30000);
  }

  return { DEFAULT, VOICES, SCRIPT_DEFAULT, TARGET_DEFAULT, esc, pad, split, etToMs, msToEt, prettyEt,
    createAudio, createAlarm, mountDisplay, fitStage, hubOf, publisher, subscribe, fetchRoom };
})();
