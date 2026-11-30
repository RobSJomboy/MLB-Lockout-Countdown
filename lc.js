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

  const LINES_BEFORE = [
    'Free agency: please hold, your call is important to us',
    'Hot stove currently set to "simmer"',
    'Negotiators spotted near a whiteboard. Developing.',
    'Reminder: a lockout cancels zero games tonight',
    'Both sides agree they love baseball. Details TBD.',
    'Please keep your arms and contracts inside the vehicle',
    'Stay calm. Hydrate. Refresh responsibly.',
    'Last call for signings — doors lock at midnight ET',
  ];
  const LINES_AFTER = [
    'Free agency is closed. Please exit through the gift shop.',
    'Transactions frozen. So is the hot stove.',
    'Players and teams can\'t talk. Awkward.',
    'No games cancelled. Breathe in. Breathe out.',
    'Remain seated. Snacks are permitted.',
    'Coping tip: learn cricket',
    'The Warehouse Games don\'t need a CBA',
    'Pitchers & catchers report in February (fingers crossed)',
  ];

  const DEFAULT = {
    target: TARGET_DEFAULT,
    mode: 'auto',           // auto = countdown then "locked out for"; deal = all clear
    show: true,
    x: 60, y: 210, scale: 1,  // left edge / distance from bottom of frame (sits above the title bar)
    label: 'LOCKOUT CLOCK',
    lockedLabel: 'LOCKED OUT FOR',
    linesBefore: LINES_BEFORE,
    linesAfter: LINES_AFTER,
    rotateSec: 8,
    pinned: '',
    autoFire: true,
    finalBeeps: true,
    voice: 'rec:fred',
    script: SCRIPT_DEFAULT,
    siren: 'wail',
    volume: 0.8,
    audioOn: 'display',     // display | control | both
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
    let ctx = null, master = null;
    const ensure = () => {
      if (!ctx) { ctx = new (window.AudioContext || window.webkitAudioContext)(); master = ctx.createGain(); master.connect(ctx.destination); }
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      return ctx;
    };
    const api = {
      volume: 0.8,
      get locked() { return !ctx || ctx.state !== 'running'; },
      unlock() { ensure(); },
      siren(style = 'wail') {
        const c = ensure(), t0 = c.currentTime + 0.02;
        const out = c.createGain(); out.gain.value = 0; out.connect(master);
        out.gain.linearRampToValueAtTime(0.22 * api.volume, t0 + 0.15);
        const lp = c.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 2600; lp.connect(out);
        const oscs = [];
        const osc = (type, detune = 0) => { const o = c.createOscillator(); o.type = type; o.detune.value = detune; o.connect(lp); o.start(t0); oscs.push(o); return o; };
        const SPAN = 60; // seconds of pre-scheduled siren; stop() cuts it
        if (style === 'hilo') {
          const a = osc('square'), b = osc('triangle', 6);
          for (let t = 0, i = 0; t < SPAN; t += 0.45, i++) { const f = i % 2 ? 770 : 960; a.frequency.setValueAtTime(f, t0 + t); b.frequency.setValueAtTime(f, t0 + t); }
        } else if (style === 'klaxon') {
          const a = osc('sawtooth'), b = osc('sawtooth', 14);
          const g = c.createGain(); a.disconnect(); b.disconnect(); a.connect(g); b.connect(g); g.connect(lp);
          for (let t = 0; t < SPAN; t += 0.9) {
            [a, b].forEach(o => { o.frequency.setValueAtTime(170, t0 + t); o.frequency.exponentialRampToValueAtTime(420, t0 + t + 0.55); });
            g.gain.setValueAtTime(0, t0 + t); g.gain.linearRampToValueAtTime(1, t0 + t + 0.05);
            g.gain.setValueAtTime(1, t0 + t + 0.6); g.gain.linearRampToValueAtTime(0, t0 + t + 0.68);
          }
        } else { // wail
          const a = osc('sawtooth'), b = osc('sine', -8);
          for (let t = 0; t < SPAN; t += 2.4) {
            [a, b].forEach(o => { o.frequency.setValueAtTime(480, t0 + t); o.frequency.exponentialRampToValueAtTime(1350, t0 + t + 1.3); o.frequency.exponentialRampToValueAtTime(480, t0 + t + 2.4); });
          }
        }
        let dead = false;
        return {
          duck(level) { if (dead) return; const n = c.currentTime; out.gain.cancelScheduledValues(n); out.gain.setValueAtTime(out.gain.value, n); out.gain.linearRampToValueAtTime(0.22 * api.volume * level, n + 0.25); },
          stop(fade = 0.35) {
            if (dead) return; dead = true; const n = c.currentTime;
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
    async function fire(kind, s, withAudio) {
      stopAll();
      if (kind === 'stop') return;
      const my = run;
      const alive = () => my === run;
      audio.volume = s.volume;
      onVisual(kind);
      if (kind === 'allclear') { withAudio && audio.chime(); await wait(6000); if (alive()) onVisual(null); return; }
      if (!withAudio) { await wait(kind === 'siren' ? 5000 : 12500); if (alive()) onVisual(null); return; }
      if (kind === 'siren') { siren = audio.siren(s.siren); await wait(5000); if (alive()) { siren.stop(); onVisual(null); } return; }
      if (kind === 'voice') { voice = audio.voice(s.voice, s.script); await voice.done; if (alive()) onVisual(null); return; }
      // full: siren → voice over a ducked siren → siren tail
      siren = audio.siren(s.siren);
      await wait(2300); if (!alive()) return;
      siren.duck(0.14);
      voice = audio.voice(s.voice, s.script);
      await voice.done; if (!alive()) return;
      siren.duck(1);
      await wait(2000); if (!alive()) return;
      siren.stop(0.8); await wait(600);
      if (alive()) onVisual(null);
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
        <div class="lc-status"><span></span></div>
        <div class="lc-foot"></div>
        <div class="lc-stamp">DO NOT<br>PANIC</div>
      </div>
      <div class="lc-alarm">
        <div class="strobe"></div><div class="beam l"></div><div class="beam r"></div>
        <div class="run top"><div>${'⚠ WARNING ⚠ WARNING '.repeat(14)}</div></div>
        <div class="run bot"><div>${'⚠ DO NOT PANIC ⚠ REMAIN CALM '.repeat(12)}</div></div>
        <div class="plate">
          <div class="w">WARNING! WARNING!</div>
          <div class="m">MAJOR LEAGUE BASEBALL IS OFFICIALLY IN A LOCKOUT</div>
          <div class="p">PLEASE DO NOT PANIC</div>
        </div>
        <div class="clear">✓ ALL CLEAR — BASEBALL IS SAVED ✓</div>
      </div>
      <div class="lc-unmute">Click once to enable sound (not needed in OBS)</div>`;
    const card = root.querySelector('.lc-card');
    const alarmEl = root.querySelector('.lc-alarm');
    const unmute = root.querySelector('.lc-unmute');
    const dig = Object.fromEntries([...root.querySelectorAll('.lc-digits b')].map(b => [b.dataset.k, b]));
    const statusSpan = root.querySelector('.lc-status span');
    const labelEl = root.querySelector('.lc-label'), footEl = root.querySelector('.lc-foot');
    const audio = createAudio();
    const alarm = createAlarm({ audio, onVisual: k => { alarmEl.dataset.kind = k || ''; alarmEl.classList.toggle('on', !!k); } });

    let s = { ...DEFAULT }, lastAlarm = null, prevRemain = null, prevTarget = null, lastLine = null, lastSec = null, booted = false;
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
        // stored state replays on connect — only fire alarms that are actually fresh
        if (booted && Date.now() - a.at < 20000) alarm.fire(a.kind, s, playsAudio());
        else if (!booted && Date.now() - a.at < 8000) alarm.fire(a.kind, s, playsAudio());
      }
      booted = true;
      lastLine = null; tick();
    }

    function tick() {
      const now = Date.now(), remain = s.target - now;
      const deal = s.mode === 'deal';
      const locked = !deal && remain <= 0;
      const t = split(remain);
      dig.d.textContent = pad(t.d); dig.h.textContent = pad(t.h); dig.m.textContent = pad(t.m); dig.s.textContent = pad(t.s);
      card.classList.toggle('deal', deal);
      card.classList.toggle('locked', locked);
      card.classList.toggle('hot', !deal && !locked && remain < 3600e3);
      card.classList.toggle('final', !deal && !locked && remain < 60e3);
      card.classList.toggle('ten', !deal && !locked && remain < 10.5e3);
      labelEl.textContent = deal ? '✓ ALL CLEAR ✓' : `⚠ ${locked ? s.lockedLabel : s.label} ⚠`;
      footEl.textContent = deal ? 'PLAY BALL (EVENTUALLY)' : (locked ? 'SINCE ' : 'DOORS LOCK ') + prettyEt(s.target);
      // the last ten seconds: pop the digits every second, beep
      if (!deal && !locked && remain < 10.5e3 && t.s !== lastSec) {
        card.classList.remove('pop'); void card.offsetWidth; card.classList.add('pop');
        if (s.finalBeeps && playsAudio() && remain > 0) audio.pip(false);
      }
      lastSec = t.s;
      // crossing zero
      // (only a real tick across zero — not the target being moved into the past)
      if (prevRemain !== null && prevTarget === s.target && prevRemain > 0 && remain <= 0 && !deal && s.autoFire) alarm.fire('full', s, playsAudio());
      prevRemain = remain; prevTarget = s.target;
      // rotating status line — derived from the clock, never sent over the wire
      const list = (locked ? s.linesAfter : s.linesBefore).filter(Boolean);
      const line = deal ? 'Everybody hug it out' : (s.pinned || list[Math.floor(now / 1000 / Math.max(2, s.rotateSec)) % Math.max(1, list.length)] || '');
      if (line !== lastLine) {
        lastLine = line;
        statusSpan.classList.remove('in'); void statusSpan.offsetWidth;
        statusSpan.textContent = line; statusSpan.classList.add('in');
      }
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
