(() => {
  'use strict';
  const app = document.querySelector('#app');
  const orb = document.querySelector('#orb');
  const canvas = document.querySelector('#orb-foam');
  const context = canvas.getContext('2d', { alpha: true });
  if (!context) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const particles = [];
  const carries = [0, 0, 0];
  const FRAME_MS = 1000 / 30;
  const MAX_PARTICLES = 96;
  const WAVES = [[0, 2, 58], [.75, 1.5, 24], [1.6, 1.8, 36]];
  let width = 0;
  let height = 0;
  let centerX = 0;
  let centerY = 0;
  let radius = 46;
  let time = 0;
  let frame = 0;
  let lastFrame = null;
  let active = false;
  let held = false;

  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
  const random = (low, high) => low + Math.random() * (high - low);
  const smooth = value => {
    const t = clamp(value, 0, 1);
    return t * t * (3 - 2 * t);
  };

  function resize() {
    if (!app.classList.contains('compact')) return;
    const bounds = app.getBoundingClientRect();
    const ball = orb.getBoundingClientRect();
    // Keep the flow in a stable coordinate system as the orb grows. Particle
    // size, spacing and speed then scale together instead of bunching at its rim.
    const geometryScale = ball.width / 92;
    if (!geometryScale) return;
    width = bounds.width / geometryScale;
    height = bounds.height / geometryScale;
    centerX = (ball.left - bounds.left + ball.width / 2) / geometryScale;
    centerY = (ball.top - bounds.top + ball.height / 2) / geometryScale;
    radius = ball.width / (2 * geometryScale);
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const pixelsWide = Math.round(bounds.width * scale);
    const pixelsHigh = Math.round(bounds.height * scale);
    if (canvas.width !== pixelsWide || canvas.height !== pixelsHigh) {
      canvas.width = pixelsWide;
      canvas.height = pixelsHigh;
    }
    context.setTransform(scale * geometryScale, 0, 0, scale * geometryScale, 0, 0);
  }

  function emit(side, progress) {
    if (particles.length >= MAX_PARTICLES) return;
    const degrees = side === 0 ? -178 + progress * 42
      : side === 1 ? -108 + progress * 30 : -2 - progress * 44;
    const angle = (degrees + random(-10, 10)) * Math.PI / 180;
    const direction = side === 2 ? -1 : 1;
    const rim = radius + random(.5, 3);
    const speed = random(14, 23);
    const outward = random(3, 7);
    const size = Math.random();
    particles.push({
      x: centerX + Math.cos(angle) * rim,
      y: centerY + Math.sin(angle) * rim,
      vx: -Math.sin(angle) * speed * direction + Math.cos(angle) * outward,
      vy: Math.cos(angle) * speed * direction + Math.sin(angle) * outward,
      r: size < .7 ? random(1.1, 1.7) : size < .95 ? random(1.8, 2.4) : random(2.6, 3.15),
      age: 0,
      life: random(2.6, 4.5),
      alpha: random(.58, .9),
      phase: random(0, Math.PI * 2),
      drag: random(.55, .9),
    });
  }

  function update(dt) {
    time += dt;
    const phase = time % 6.4;
    // The left shoulder leads; the crown and a smaller right-hand crest follow.
    WAVES.forEach(([start, duration, rate], side) => {
      const progress = (phase - start) / duration;
      if (progress <= 0 || progress >= 1) return;
      carries[side] += Math.sin(progress * Math.PI) ** 2 * rate * dt;
      while (carries[side] >= 1) {
        emit(side, progress);
        carries[side]--;
      }
    });

    const curlX = centerX + Math.sin(time * .65) * 9;
    const curlY = centerY - radius - 12;
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.age += dt;
      if (p.age >= p.life || p.y < -p.r || p.x < -p.r || p.x > width + p.r) {
        particles.splice(i, 1);
        continue;
      }
      // A shared moving curl keeps each crest coherent. Tiny smooth variations
      // break up the edge without frame-to-frame random jitter or fixed tracks.
      const flowX = -(p.y - curlY) * .16 + 4
        + Math.sin(time * 1.3 + p.y * .075 + p.phase * .15) * 2.4;
      const flowY = (p.x - curlX) * .1 - 9
        + Math.sin(time * .8 + p.x * .08 + p.phase * .15) * 1.4;
      p.vx += (flowX - p.vx) * p.drag * dt;
      p.vy += (flowY - p.vy) * p.drag * dt;
      p.vx += (Math.max(0, 9 - p.x) - Math.max(0, p.x - width + 9)) * 5 * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;

      const dx = p.x - centerX;
      const dy = p.y - centerY;
      const distance = Math.hypot(dx, dy);
      if (distance < radius + 1 && distance > 0) {
        const nx = dx / distance;
        const ny = dy / distance;
        p.x = centerX + nx * (radius + 1);
        p.y = centerY + ny * (radius + 1);
        const inward = Math.min(0, p.vx * nx + p.vy * ny);
        p.vx -= inward * nx;
        p.vy -= inward * ny;
      }
    }
  }

  function draw() {
    context.clearRect(0, 0, width, height);
    context.save();
    context.beginPath();
    context.rect(0, 0, width, height);
    context.moveTo(centerX + Math.max(1, radius - 1), centerY);
    context.arc(centerX, centerY, Math.max(1, radius - 1), 0, Math.PI * 2);
    context.clip('evenodd');
    for (const p of particles) {
      const r = p.r * (.84 + .22 * smooth(p.age / .8));
      const edge = clamp(Math.min(p.x - r, width - p.x - r, p.y - r, height - p.y - r) / 5, 0, 1);
      const alpha = p.alpha * smooth(p.age / .2) * smooth((p.life - p.age) / 1.4) * edge;
      if (alpha < .015) continue;
      context.lineWidth = r < 1.5 ? .65 : .8;
      context.globalAlpha = alpha;
      context.strokeStyle = '#8f87a7';
      context.beginPath();
      context.arc(p.x, p.y, r, r < 1.2 ? .35 : 0, r < 1.2 ? 5.5 : Math.PI * 2);
      context.stroke();
      context.globalAlpha = alpha * .9;
      context.strokeStyle = '#f6f4ff';
      context.beginPath();
      context.arc(p.x, p.y, r, -2.7, -1);
      context.stroke();
    }
    context.restore();
  }

  function tick(timestamp) {
    if (!active) return;
    frame = requestAnimationFrame(tick);
    if (lastFrame === null) { lastFrame = timestamp; return; }
    const elapsed = timestamp - lastFrame;
    if (elapsed < FRAME_MS - .5) return;
    lastFrame = timestamp;
    update(Math.min(elapsed / 1000, .05));
    draw();
  }

  function sync() {
    const visible = app.classList.contains('compact') && !document.hidden && !reducedMotion.matches;
    if (!visible) held = false;
    const shouldRun = visible && !held;
    if (active !== shouldRun) {
      active = shouldRun;
      cancelAnimationFrame(frame);
      frame = 0;
      lastFrame = null;
      if (active) { resize(); frame = requestAnimationFrame(tick); }
    }
    if (!visible) {
      particles.length = 0;
      carries.fill(0);
      time = 0;
      context.clearRect(0, 0, width, height);
    }
  }

  const resizeObserver = new ResizeObserver(() => { resize(); sync(); });
  resizeObserver.observe(app);
  resizeObserver.observe(orb);
  new MutationObserver(sync).observe(app, { attributes: true, attributeFilter: ['class'] });
  reducedMotion.addEventListener('change', sync);
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('resize', resize);
  orb.addEventListener('pointerdown', event => {
    if (event.button === 0 && event.isPrimary) { held = true; sync(); }
  });
  const release = () => { held = false; sync(); };
  const releaseIfIdle = event => { if (held && event.buttons === 0) release(); };
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);
  window.addEventListener('pointermove', releaseIfIdle);
  orb.addEventListener('pointerenter', releaseIfIdle);
  orb.addEventListener('lostpointercapture', releaseIfIdle);
  window.addEventListener('blur', release);
  window.addEventListener('pagehide', () => {
    active = false;
    cancelAnimationFrame(frame);
  });
  window.addEventListener('pageshow', sync);
  resize();
  sync();
})();
