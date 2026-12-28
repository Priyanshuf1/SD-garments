const container = document.getElementById('allyrich-3d-hero-container');
const canvas = document.getElementById('allyrich-spline-canvas');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const touchLayout = matchMedia('(pointer: coarse), (max-width: 900px)');
const constrained = navigator.connection?.saveData || navigator.deviceMemory <= 4 || navigator.hardwareConcurrency <= 4;
const clamp = n => Math.max(-1, Math.min(1, n));

let app, hand, neutral, baseline, frame = 0;
let visible = false, loading = false, failed = false;
let x = 0, y = 0, targetX = 0, targetY = 0;
let lastFrame = 0;

function canMove() {
  return visible && !document.hidden && !reducedMotion.matches;
}

function pause() {
  cancelAnimationFrame(frame);
  frame = 0;
  baseline = null;
  targetX = targetY = 0;
  lastFrame = 0;
  app?.stop();
}

function paint(now = performance.now()) {
  frame = 0;
  if (!hand || !canMove()) return pause();
  const elapsed = lastFrame ? Math.min(50, now - lastFrame) : 16.67;
  lastFrame = now;
  const smoothing = 1 - Math.exp(-elapsed / 95);
  x += (targetX - x) * smoothing;
  y += (targetY - y) * smoothing;
  const moving = Math.abs(targetX - x) + Math.abs(targetY - y) > 0.008;
  if (!moving) {
    x = targetX;
    y = targetY;
  }
  const phone = touchLayout.matches;
  hand.rotation.y = neutral.y + x * (phone ? 0.10 : 0.24);
  hand.rotation.x = neutral.x + y * (phone ? 0.045 : 0.13);
  hand.rotation.z = neutral.z - x * (phone ? 0.015 : 0.045);
  app.play();
  app.requestRender();
  // Draw the final pose before putting the bundled manual renderer to sleep.
  app.render(performance.now());
  if (!container.classList.contains('scene-ready')) container.classList.add('scene-ready');
  if (moving) frame = requestAnimationFrame(paint);
  else {
    app.stop();
    lastFrame = 0;
  }
}

function wake() {
  if (!frame && hand && canMove()) frame = requestAnimationFrame(paint);
}

function layout() {
  if (!hand) return;
  const mobile = touchLayout.matches;
  const scale = mobile ? 0.74 : 1;
  hand.scale.x = hand.scale.y = hand.scale.z = scale;
  hand.position.x = mobile ? -78 : -127.8;
  hand.position.y = mobile ? -450 : -549.2;
  hand.position.z = 290.88;
  app.setSize(container.clientWidth, container.clientHeight);
  wake();
}

function pointer(e) {
  if (!hand || !canMove() || (e.pointerType !== 'mouse' && e.pointerType !== 'touch')) return;
  const rect = container.getBoundingClientRect();
  targetX = clamp((e.clientX - rect.left) / rect.width * 2 - 1);
  targetY = clamp((e.clientY - rect.top) / rect.height * 2 - 1);
  wake();
}

function tilt(e) {
  if (!canMove() || !hand || !Number.isFinite(e.gamma) || !Number.isFinite(e.beta)) return;
  if (!baseline) baseline = {gamma: e.gamma, beta: e.beta};
  const pitch = ((e.beta - baseline.beta + 540) % 360) - 180;
  const roll = ((e.gamma - baseline.gamma + 540) % 360) - 180;
  const dx = clamp(roll / 32), dy = clamp(pitch / 32);
  const rad = (screen.orientation?.angle ?? window.orientation ?? 0) * Math.PI / 180;
  const nextX = dx * Math.cos(rad) + dy * Math.sin(rad);
  const nextY = dy * Math.cos(rad) - dx * Math.sin(rad);
  if (Math.abs(nextX - targetX) + Math.abs(nextY - targetY) < 0.025) return;
  targetX = clamp(nextX); targetY = clamp(nextY);
  wake();
}

async function start() {
  if (loading || app || failed || reducedMotion.matches) return;
  loading = true;
  try {
    const { Application } = await import('/assets/spline/runtime.js?v=gold-screen-v6');
    app = new Application(canvas, {renderMode: 'manual', wasmPath: '/assets/spline'});
    // The bundled runtime consults this hook when it creates or resizes its drawing buffer.
    app._getPixelRatio = () => Math.min(devicePixelRatio || 1, constrained ? 1.25 : 2);
    await app.load('/assets/spline/scene.splinecode');
    const pipeline = app._renderer?.pipeline;
    if (pipeline?.setWatermark) pipeline.setWatermark(null);
    if (pipeline?.logoOverlayPass) pipeline.logoOverlayPass.enabled = false;
    const mesh = app.findObjectByName('Place your image here 2');
    const layer = mesh?.material?.layers?.find(item => item.type === 'texture');
    if (!layer) throw Error('Phone screen missing');
    await layer.updateTexture('/assets/hero-phone-display.webp');
    const environment = app.findObjectByName('Environment');
    if (environment) environment.visible = false;
    app.setBackgroundColor('transparent');
    app._renderer?.setClearAlpha(0);
    if (app._scene) {
      app._scene.background = null;
      app._scene.traverse(obj => {
        if (!obj.isMesh || !['Front', 'Place your image here 2'].includes(obj.name)) return;
        const material = obj.material;
        material.transparent = false;
        material.depthWrite = true;
        for (const [key, value] of Object.entries({nodeU7: 1, nodeU16: 0, nodeU28: 1, nodeU30: 1})) {
          if (material.uniforms?.[key]) material.uniforms[key].value = value;
        }
      });
    }
    hand = app.findObjectByName('phone_hand');
    if (!hand) throw Error('Phone hand missing');
    neutral = {x: hand.rotation.x, y: hand.rotation.y, z: hand.rotation.z};
    layout();
    refresh();
  } catch (error) {
    fallback();
    console.warn('Hand scene unavailable', error.message);
  } finally {
    loading = false;
  }
}

function fallback() {
  failed = true;
  pause();
  hand = null;
  app?.dispose();
  app = null;
  container.classList.remove('scene-ready');
  container.classList.add('scene-unavailable');
}

function refresh() {
  if (!canMove()) return pause();
  if (!app) start();
  wake();
}

// On iOS only a deliberate gesture can grant sensor access. Touch works either way.
container.addEventListener('click', event => {
  if (event.pointerType === 'mouse' || !touchLayout.matches || !canMove() || failed) return;
  const sensor = window.DeviceOrientationEvent;
  if (sensor?.requestPermission) sensor.requestPermission().catch(() => {});
}, {once: true});
container.addEventListener('pointerdown', pointer, {passive: true});
container.addEventListener('pointermove', pointer, {passive: true});
container.addEventListener('pointerleave', () => { targetX = targetY = 0; wake(); });
window.addEventListener('deviceorientation', tilt, {passive: true});
window.addEventListener('orientationchange', () => { baseline = null; targetX = targetY = 0; wake(); });
document.addEventListener('visibilitychange', refresh);
reducedMotion.addEventListener('change', refresh);
touchLayout.addEventListener('change', () => { layout(); refresh(); });
canvas.addEventListener('webglcontextlost', fallback);
if ('ResizeObserver' in window) new ResizeObserver(layout).observe(container);
else window.addEventListener('resize', layout);
if ('IntersectionObserver' in window) {
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; refresh(); }).observe(container);
} else {
  visible = true;
}
refresh();
