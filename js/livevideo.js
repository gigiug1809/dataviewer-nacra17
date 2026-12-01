/* Pannello VIDEO LIVE (solo N17 Live): il video che il Logger manda insieme ai dati (dicembre 2026).
   Arriva sull'argomento n17dv/<codice>/video, cifrato col PIN scelto nel Logger (AES-GCM; chiave dal PIN con
   PBKDF2-SHA256, 100 000 giri, sale "n17dv-video-<codice>"), compresso in H.264: si decodifica con WebCodecs
   (Chrome, Edge, Safari recenti). Il PIN resta solo su questo dispositivo: non va nelle dashboard,
   che passano in chiaro dal server pubblico.
   Messaggio: "N" 1 · nonce (12) · cifrato+tag. In chiaro: versione · flag (1 chiave, 2 configurazione) ·
   rotazione (2) · ora del fotogramma ms (8) · larghezza (2) · altezza (2) · [lunghezza (2) + avcC] · H.264 AVCC. */
'use strict';

const LiveVideoKeys = {
  cache: new Map(),
  get(code, pin) {
    const id = code + '\u0000' + pin;
    if (!this.cache.has(id)) {
      const te = new TextEncoder();
      this.cache.set(id, crypto.subtle.importKey('raw', te.encode(pin), 'PBKDF2', false, ['deriveKey'])
        .then(base => crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: te.encode('n17dv-video-' + code), iterations: 100000 },
          base, { name: 'AES-GCM', length: 256 }, false, ['decrypt'])));
    }
    return this.cache.get(id);
  }
};

class LiveVideoPanel {
  constructor(V, cfg) {
    this.V = V; this.cfg = cfg; this.S = V.S;
    this.el = h('div', { class: 'lv-box' });
    this.canvas = h('canvas', { class: 'lv-canvas' });
    this.info = h('div', { class: 'lv-info', hidden: true });
    this.msg = h('div', { class: 'lv-msg' });
    this.el.append(this.canvas, this.info, this.msg);
    this.ctx = this.canvas.getContext('2d');
    this.dec = null; this.descHex = ''; this.needKey = true;
    this.meta = new Map();                     // ora del fotogramma -> rotazione e ora vera
    this.chain = Promise.resolve();            // i messaggi si elaborano in ordine
    this.frames = 0; this.fps = 0; this.lastAt = 0; this.delay = NaN; this.bad = 0; this.dims = '';
    this.pin = LS.get('live.videoPin.' + this.S.code, '');
    this.state = !this.S.live ? 'nolive' : this.S.sim ? 'sim' : (typeof VideoDecoder === 'undefined' || !window.crypto || !crypto.subtle) ? 'unsupported' : (this.pin ? 'wait' : 'pin');
    if (this.state === 'wait' || this.state === 'pin') this.unlisten = this.S.videoListen(p => { const c = p.slice(); this.chain = this.chain.then(() => this.onMsg(c)).catch(() => {}); });
    this.timer = setInterval(() => this.tick(), 1000);
    this.render();
  }
  title() { return 'Video live'; }
  headButtons() {
    return [h('button', { class: 'icon-btn', title: 'PIN del video (quello scelto nel Logger)', 'aria-label': 'PIN del video', onclick: e => { e.stopPropagation(); this.askPin(); } }, '🔑')];
  }
  askPin() {
    const inp = h('input', { type: 'text', value: this.pin, placeholder: 'il PIN scritto nel Logger', autocomplete: 'off', autocapitalize: 'off', spellcheck: false, style: { fontSize: '20px', letterSpacing: '2px' } });
    modal({ title: 'PIN del video live', body: h('div', { style: { display: 'grid', gap: '10px' } },
      h('p', { class: 'muted', style: { margin: 0 } }, `Il video della barca ${this.S.code} arriva cifrato: scrivi lo stesso PIN che c'è nel Logger, alla voce "PIN del video". Resta solo su questo dispositivo.`), inp),
      actions: [{ label: 'Annulla' }, { label: 'Usa questo PIN', kind: 'primary', run: () => this.setPin(inp.value.trim()) }] });
  }
  setPin(p) {
    this.pin = p; LS.set('live.videoPin.' + this.S.code, p);
    this.bad = 0; this.needKey = true;
    if (this.state === 'pin' || this.state === 'badpin') this.state = p ? 'wait' : 'pin';
    this.render();
  }
  async onMsg(p) {
    if (!this.pin) { if (this.state !== 'pin') { this.state = 'pin'; this.render(); } return; }
    if (p.length < 32 || p[0] !== 0x4E || p[1] !== 1) return;
    const key = await LiveVideoKeys.get(this.S.code, this.pin);
    let b;
    try { b = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: p.subarray(2, 14) }, key, p.subarray(14))); }
    catch (e) {
      // non si apre: PIN diverso da quello del Logger
      if (++this.bad >= 3 && this.state !== 'badpin') { this.state = 'badpin'; this.render(); }
      return;
    }
    this.bad = 0;
    if (b[0] !== 1) return;
    const isKey = !!(b[1] & 1), hasCfg = !!(b[1] & 2);
    const angle = (b[2] << 8) | b[3];
    let ms = 0; for (let i = 4; i < 12; i++) ms = ms * 256 + b[i];
    const w = (b[12] << 8) | b[13], hh = (b[14] << 8) | b[15];
    let off = 16;
    if (hasCfg) { const n = (b[16] << 8) | b[17]; this.configure(b.slice(18, 18 + n), w, hh); off = 18 + n; }
    if (!this.dec || this.dec.state !== 'configured') return;
    if (this.needKey && !isKey) return;
    // troppi fotogrammi in attesa (dispositivo lento): salto fino al prossimo fotogramma chiave
    if (this.dec.decodeQueueSize > 8 && !isKey) { this.needKey = true; return; }
    this.needKey = false;
    const ts = Math.round(ms * 1000);
    this.meta.set(ts, { angle, ms });
    if (this.meta.size > 120) this.meta.delete(this.meta.keys().next().value);
    try { this.dec.decode(new EncodedVideoChunk({ type: isKey ? 'key' : 'delta', timestamp: ts, data: b.subarray(off) })); }
    catch (e) { this.needKey = true; }
  }
  configure(desc, w, hh) {
    const hex = Array.from(desc, x => x.toString(16).padStart(2, '0')).join('');
    if (hex === this.descHex && this.dec && this.dec.state === 'configured') return;
    try { this.dec && this.dec.state !== 'closed' && this.dec.close(); } catch (e) { /* già chiuso */ }
    this.dec = new VideoDecoder({ output: f => this.draw(f), error: () => { this.descHex = ''; this.needKey = true; } });
    try {
      this.dec.configure({ codec: 'avc1.' + hex.slice(2, 8), description: desc, codedWidth: w, codedHeight: hh, optimizeForLatency: true });
      this.descHex = hex; this.needKey = true;
    } catch (e) { this.descHex = ''; }
  }
  draw(f) {
    const m = this.meta.get(f.timestamp) || { angle: 0, ms: NaN };
    this.meta.delete(f.timestamp);
    const c = this.canvas, r = this.el.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    const W = Math.max(1, Math.round(r.width * dpr)), H = Math.max(1, Math.round(r.height * dpr));
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    const side = m.angle % 180 !== 0, fw = side ? f.displayHeight : f.displayWidth, fh = side ? f.displayWidth : f.displayHeight;
    const s = Math.min(W / fw, H / fh), ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
    ctx.translate(W / 2, H / 2); ctx.rotate(m.angle * Math.PI / 180); ctx.scale(s, s);
    ctx.drawImage(f, -f.displayWidth / 2, -f.displayHeight / 2);
    this.dims = `${fw}×${fh}`;
    f.close();
    this.frames++; this.lastAt = Date.now();
    if (isFinite(m.ms)) this.delay = Date.now() - m.ms;
    if (this.state !== 'play') { this.state = 'play'; this.render(); }
  }
  tick() {
    this.fps = this.frames; this.frames = 0;
    if (this.state === 'play' && Date.now() - this.lastAt > 4000) { this.state = this.pin ? 'wait' : 'pin'; this.render(); }
    if (this.state === 'play') {
      this.info.hidden = false;
      this.info.textContent = `${this.dims} · ${this.fps} fps` + (isFinite(this.delay) && this.delay > -2000 && this.delay < 60000 ? ` · ritardo ${fmtNum(Math.max(0, this.delay) / 1000, 1)} s` : '');
    } else this.info.hidden = true;
  }
  render() {
    const pinBtn = label => h('button', { class: 'btn sm primary', onclick: e => { e.stopPropagation(); this.askPin(); } }, label);
    const texts = {
      nolive: ['Il video live si vede solo in N17 Live.'],
      sim: ['Qui comparirà il video del telefono, quando il Logger trasmette in diretta col video acceso.'],
      unsupported: ['Questo browser non riesce a mostrare il video live: usa Chrome o Safari aggiornati.'],
      pin: ['Il video arriva cifrato: serve il PIN scelto nel Logger.', pinBtn('Scrivi il PIN')],
      badpin: ['Il PIN non è quello del Logger: il video non si apre.', pinBtn('Cambia il PIN')],
      wait: ['In attesa del video del telefono…', h('div', { class: 'small', style: { marginTop: '6px', opacity: 0.8 } }, 'Nel Logger: "Trasmetti live" e "Trasmetti anche il video" accesi, registrazione in corso col video.')],
      play: null
    };
    const t = texts[this.state];
    this.msg.hidden = !t; this.msg.textContent = '';
    if (t) this.msg.append(h('div', null, ...t.map(x => typeof x === 'string' ? h('div', null, x) : x)));
    if (this.state !== 'play') { const c = this.ctx; c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, this.canvas.width, this.canvas.height); }
  }
  update() {}
  resize() {}
  destroy() {
    clearInterval(this.timer);
    this.unlisten && this.unlisten();
    try { this.dec && this.dec.state !== 'closed' && this.dec.close(); } catch (e) { /* già chiuso */ }
  }
}
PANEL_TYPES.livevideo = { label: 'Video live (dal Logger)', icon: '📹' };
PANEL_CLASSES.livevideo = LiveVideoPanel;
