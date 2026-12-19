/* ==========================================================================
   首页氛围层（只负责 `#modeGate` 这一页，不碰主逻辑）
   1) 两个入口点周围的像素游动：越靠近点越密、越慢
   2) 鼠标在该页移动时留下像素轨迹，逐渐熄灭
   ========================================================================== */

(() => {
  const gate = document.getElementById('modeGate');
  const canvas = document.getElementById('mgFx');
  if (!gate || !canvas || !canvas.getContext) return;
  const ctx = canvas.getContext('2d', { alpha: true });
  const stage = gate.querySelector('.mg-stage');

  /* 两个白圈的相对位置，跟 index.html 里 --nx / --ny 保持一致 */
  const NODE_AT = [
    [0.665, 0.335],
    [0.335, 0.665],
  ];
  const MOTE_PER_NODE = 66;
  const R_MIN = 22;
  const R_SPAN = 122;

  let W = 0;
  let H = 0;
  let dpr = 1;
  let nodes = [];
  let motes = [];
  let trail = [];
  let lastPt = null;
  let raf = 0;
  let prev = 0;
  let running = false;

  /* 半透明色串预先算好，省得每帧拼字符串 */
  const TONES = [];
  for (let i = 0; i < 48; i += 1) {
    TONES.push(`rgba(216, 242, 250, ${(i / 47).toFixed(3)})`);
  }
  const tone = (a) => TONES[a <= 0 ? 0 : a >= 1 ? 47 : (a * 47) | 0];

  function measure() {
    if (!stage) {
      nodes = [];
      return;
    }
    const cr = canvas.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    const ox = sr.left - cr.left;
    const oy = sr.top - cr.top;
    nodes = NODE_AT.map(([fx, fy]) => ({ x: ox + sr.width * fx, y: oy + sr.height * fy }));
  }

  function seed() {
    motes = [];
    nodes.forEach((node, ni) => {
      for (let i = 0; i < MOTE_PER_NODE; i += 1) {
        /* 半径往小的一端偏，所以靠点的像素更密 */
        const t = Math.pow(Math.random(), 1.45);
        const r = R_MIN + R_SPAN * t;
        motes.push({
          ni,
          r,
          ang: Math.random() * Math.PI * 2,
          /* 越远转得越快，靠点几乎凝住；方向随机分两半 */
          spd: (0.000035 + 0.00034 * t) * (Math.random() < 0.5 ? -1 : 1),
          size: Math.random() < 0.62 ? 1 : 2,
          phase: Math.random() * Math.PI * 2,
          bob: 1 + Math.random() * 2.2,
          alpha: 0.18 + 0.55 * (1 - t),
          drift: 0.0006 + Math.random() * 0.0012,
        });
      }
    });
  }

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = gate.clientWidth;
    H = gate.clientHeight;
    canvas.width = Math.max(1, Math.round(W * dpr));
    canvas.height = Math.max(1, Math.round(H * dpr));
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    measure();
    seed();
    trail = [];
  }

  function pushTrail(x, y, now, strength) {
    trail.push({
      x: x + (Math.random() - 0.5) * 5,
      y: y + (Math.random() - 0.5) * 5,
      size: Math.random() < 0.55 ? 2 : 3,
      born: now,
      life: 620 + Math.random() * 380,
      peak: 0.26 + 0.4 * strength,
    });
    /* 上限，防止快速划过时堆积 */
    if (trail.length > 260) trail.splice(0, trail.length - 260);
  }

  function draw(now) {
    const dt = Math.min(now - prev, 46);
    prev = now;
    ctx.clearRect(0, 0, W, H);

    /* --- 像素游动 --- */
    for (let i = 0; i < motes.length; i += 1) {
      const m = motes[i];
      const node = nodes[m.ni];
      if (!node) continue;
      m.ang += m.spd * dt;
      const rr = m.r + Math.sin(now * m.drift + m.phase) * m.bob;
      const x = node.x + Math.cos(m.ang) * rr;
      const y = node.y + Math.sin(m.ang) * rr;
      if (x < -4 || y < -4 || x > W + 4 || y > H + 4) continue;

      /* 亮度轻微呼吸，别整片一起闪 */
      const pulse = 0.72 + 0.28 * Math.sin(now * 0.0013 + m.phase);
      ctx.fillStyle = tone(m.alpha * pulse);
      ctx.fillRect(x | 0, y | 0, m.size, m.size);
    }

    /* --- 鼠标轨迹 --- */
    for (let i = trail.length - 1; i >= 0; i -= 1) {
      const p = trail[i];
      const age = now - p.born;
      if (age >= p.life) {
        trail.splice(i, 1);
        continue;
      }
      const k = 1 - age / p.life;
      ctx.fillStyle = tone(p.peak * k * k);
      const s = p.size * (0.45 + 0.55 * k);
      ctx.fillRect(p.x | 0, p.y | 0, Math.max(1, Math.round(s)), Math.max(1, Math.round(s)));
    }

    if (gate.hidden || document.hidden) {
      running = false;
      return;
    }
    raf = requestAnimationFrame(draw);
  }

  function start() {
    if (running || gate.hidden) return;
    if (!W || !H) resize();
    running = true;
    prev = performance.now();
    raf = requestAnimationFrame(draw);
  }

  function stop() {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  }

  /* 移动时直接按路程补点，快速划过也是一条线而不是一堆 */
  function onMove(event) {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    const cr = canvas.getBoundingClientRect();
    const x = event.clientX - cr.left;
    const y = event.clientY - cr.top;
    const now = performance.now();

    if (!lastPt) {
      lastPt = { x, y };
      pushTrail(x, y, now, 1);
      return;
    }
    const dx = x - lastPt.x;
    const dy = y - lastPt.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 4) return;
    const steps = Math.min(Math.max(1, Math.round(dist / 6)), 14);
    for (let i = 1; i <= steps; i += 1) {
      pushTrail(lastPt.x + (dx * i) / steps, lastPt.y + (dy * i) / steps, now, 1);
    }
    lastPt = { x, y };
  }

  gate.addEventListener('pointermove', onMove, { passive: true });
  gate.addEventListener('pointerleave', () => {
    lastPt = null;
  }, { passive: true });

  window.addEventListener('resize', () => {
    resize();
    if (!running) start();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stop();
    else start();
  });

  new MutationObserver(() => {
    if (gate.hidden) stop();
    else {
      measure();
      start();
    }
  }).observe(gate, { attributes: true, attributeFilter: ['hidden'] });

  /* 首屏：等一帧让布局定格再量 */
  requestAnimationFrame(() => {
    resize();
    if (!gate.hidden) start();
  });
})();
