// Project a tessellated card directly onto the original mirror-sphere lens.
// The former cubemap captured the entire scene six times, then inverted the
// same projection with a 20-step search for every pixel of the viewport.
const ASPECT = 758 / 1116;
const vertex = `
  attribute vec2 uv;
  uniform vec2 viewport, cardSize, cover;
  uniform float offset;
  varying vec2 photoUV;
  void main() {
    vec2 p = (uv - 0.5 + vec2(offset * 1.12, 0.0)) * cardSize;
    float d = length(vec3(p, 10.0));
    // sin(atan(length(p)/10)/2) / length(p), stable at the origin.
    vec2 pixel = p * (0.86 * length(viewport) * inversesqrt(2.0 * d * (d + 10.0)));
    gl_Position = vec4(2.0 * pixel / viewport, 0.0, 1.0);
    float shift = clamp(-offset * 0.04, -0.08, 0.08);
    photoUV = ((uv - 0.5) * 0.88 + vec2(shift, 0.0)) * cover + 0.5;
  }`;
const fragment = `
  precision mediump float;
  uniform sampler2D photo;
  uniform vec2 fade;
  varying vec2 photoUV;
  void main() {
    vec4 tex = texture2D(photo, photoUV);
    vec3 rgb = tex.rgb * tex.rgb;
    float gray = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    vec3 color = mix(vec3(gray), rgb, fade.x);
    gl_FragColor = vec4(sqrt(mix(vec3(0.004, 0.00444, 0.004), color, fade.y * tex.a)), 1.0);
  }`;

async function setup(gl) {
  const parallel = gl.getExtension('KHR_parallel_shader_compile');
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  // A synchronous LINK_STATUS query can stall scrolling behind the 3D
  // viewer's shader queue. Poll for completion without blocking the UI.
  while (parallel && !gl.isContextLost() && !gl.getProgramParameter(program,parallel.COMPLETION_STATUS_KHR)) {
    await new Promise(done => setTimeout(done,16));
  }
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);

  const cols = 20, rows = 24, vertices = [], indices = [];
  for (let y = 0; y <= rows; y++) {
    for (let x = 0; x <= cols; x++) {
      vertices.push(x / cols, y / rows);
      if (x === cols || y === rows) continue;
      const i = y * (cols + 1) + x, j = i + cols + 1;
      indices.push(i,i+1,j, j,i+1,j+1);
    }
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STATIC_DRAW);
  const uv = gl.getAttribLocation(program, 'uv');
  gl.enableVertexAttribArray(uv);
  gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.clearColor(16/255,17/255,16/255,1);
  const uniforms = {count:indices.length};
  for (const name of ['viewport','cardSize','cover','offset','fade']) {
    uniforms[name] = gl.getUniformLocation(program,name);
  }
  return uniforms;
}

function upload(gl, image, maxEdge) {
  const w = image.naturalWidth || image.width, h = image.naturalHeight || image.height;
  const scale = Math.min(1, maxEdge / Math.max(w,h));
  let pixels = image;
  if (scale < 1) {
    pixels = document.createElement('canvas');
    pixels.width = Math.max(1, Math.round(image.naturalWidth * scale));
    pixels.height = Math.max(1, Math.round(image.naturalHeight * scale));
    pixels.getContext('2d').drawImage(image,0,0,pixels.width,pixels.height);
  }
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D,texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
  return {texture, aspect:w/h};
}

// One graphics implementation for both worker WebGL and the DOM fallback.
// Keep input, scroll handling, image URLs and audio in the page.
class ReelSurface {
  async init(canvas,antialias,notify) {
    this.canvas = canvas;
    this.photos = new Map();
    const gl = this.gl = canvas.getContext('webgl',{alpha:false,depth:false,antialias});
    if (!gl) throw Error('WebGL unavailable');
    this.uniforms = await setup(gl);
    canvas.addEventListener('webglcontextlost', event => {
      event.preventDefault();
      notify('lost');
    });
    canvas.addEventListener('webglcontextrestored', async () => {
      this.photos.clear();
      this.uniforms = await setup(gl);
      notify('restored');
    });
  }

  update({type,url,image,maxEdge,w,h,ratio,cards}) {
    const gl = this.gl, u = this.uniforms;
    if (type === 'size') {
      this.canvas.width = Math.round(w*ratio);
      this.canvas.height = Math.round(h*ratio);
      gl.viewport(0,0,this.canvas.width,this.canvas.height);
      gl.uniform2f(u.viewport,w,h);
      const cardHeight = 20 * Math.tan(24*Math.PI/180) * (w <= 760 ? 0.66 : 0.88) * 1.35;
      gl.uniform2f(u.cardSize,cardHeight*ASPECT,cardHeight);
    } else if (type === 'upload') {
      try { this.photos.set(url,upload(gl,image,maxEdge)); }
      finally { image.close?.(); }
    } else if (type === 'remove') {
      const photo = this.photos.get(url);
      if (photo) gl.deleteTexture(photo.texture);
      this.photos.delete(url);
    } else if (type === 'draw') {
      gl.clear(gl.COLOR_BUFFER_BIT);
      for (const [src,offset] of cards) {
        const photo = this.photos.get(src);
        if (!photo) continue;
        const strength = Math.max(0,1 - Math.abs(offset) * 0.85);
        gl.uniform1f(u.offset,offset);
        gl.uniform2f(u.cover,Math.min(1,ASPECT/photo.aspect),Math.min(1,photo.aspect/ASPECT));
        gl.uniform2f(u.fade,Math.pow(strength,1.2),0.42 + 0.58*strength);
        gl.bindTexture(gl.TEXTURE_2D,photo.texture);
        gl.drawElements(gl.TRIANGLES,u.count,gl.UNSIGNED_SHORT,0);
      }
    }
  }
}

if (typeof document === 'undefined') {
  const surface = new ReelSurface();
  let first = true;
  self.onmessage = async ({data}) => {
    if (data.type === 'init') {
      try {
        await surface.init(data.canvas,data.antialias,type=>self.postMessage({type}));
        self.postMessage({type:'ready'});
      } catch { self.postMessage({type:'unavailable'}); }
      return;
    }
    surface.update(data);
    if (data.type === 'draw') {
      self.postMessage({type:'drawn',error:first ? surface.gl.getError() : undefined});
      first = false;
    }
  };
}

class ReviewReel {
  constructor(stage,sources) {
    this.stage = stage;
    this.sources = sources;
    this.canvas = document.createElement('canvas');
    this.photos = new Set();
    this.pending = new Set();
  }

  graphicsEvent(type) {
    this.lost = type === 'lost';
    this.stop();
    if (!this.lost) {
      this.photos.clear();
      this.resize();
      this.visibility();
    }
  }

  async initGraphics() {
    const antialias = devicePixelRatio < 1.5;
    if (this.canvas.transferControlToOffscreen && window.Worker && window.createImageBitmap) {
      try {
        const worker = this.worker = new Worker(import.meta.url,{type:'module'});
        const canvas = this.canvas.transferControlToOffscreen();
        await new Promise((resolve,reject) => {
          worker.onerror = reject;
          worker.onmessage = ({data}) => {
            if (data.type === 'ready') resolve();
            else if (data.type === 'unavailable') reject();
            else if (data.type === 'drawn') {
              this.drawing = false;
              this.rendered = true;
              if (data.error != null) this.firstDrawError = data.error;
              if (this.redraw) { this.redraw = false; this.schedule(); }
            } else this.graphicsEvent(data.type);
          };
          worker.postMessage({type:'init',canvas,antialias},[canvas]);
        });
        window.addEventListener('pagehide',e=>{ if (!e.persisted) worker.terminate(); });
        return;
      } catch {
        this.worker?.terminate();
        this.worker = null;
        this.canvas = document.createElement('canvas');
      }
    }
    this.surface = new ReelSurface();
    await this.surface.init(this.canvas,antialias,type=>this.graphicsEvent(type));
  }

  submit(data) {
    if (this.worker) this.worker.postMessage(data,data.image ? [data.image] : []);
    else this.surface.update(data);
  }

  async start() {
    const {stage} = this;
    await this.initGraphics();
    this.audio = new ReelAudio();
    this.near = false;
    this.pos = this.targetPos = this.lastIntPos = this.lastDetent = 0;
    this.lastInteractionTime = this.scrollResumeAt = 0;
    this.paused = this.isHovered = this.isDragging = this.isMuted = false;
    this.motion = matchMedia('(prefers-reduced-motion: reduce)');
    this.animate = this.animate.bind(this);
    stage.replaceChildren(this.canvas);
    this.controls();
    this.resize();
    new ResizeObserver(() => this.resize()).observe(stage);
    // A fast jump can queue both hidden and visible records in one batch.
    // Only the last record describes where the visitor stopped.
    const prefetch = new IntersectionObserver(entries => {
      const entry = entries[entries.length - 1];
      if (!entry.isIntersecting) return;
      prefetch.disconnect();
      this.near = true;
      this.queuePhotos();
    },{rootMargin:'950px 0px'});
    prefetch.observe(stage);
    new IntersectionObserver(entries => {
      const entry = entries[entries.length - 1];
      this.isInViewport = entry.isIntersecting && entry.intersectionRatio >= 0.22;
      this.visibility();
    },{threshold:[0,0.22]}).observe(stage);
    document.addEventListener('visibilitychange', () => this.visibility());
    this.motion.addEventListener('change', () => this.visibility());
  }

  resize() {
    const {clientWidth:w,clientHeight:h} = this.stage;
    if (!w || !h) return;
    this.width = w;
    const ratio = Math.min(window.devicePixelRatio || 1, 1.5, Math.sqrt(1600000 / (w*h)));
    this.submit({type:'size',w,h,ratio});
    this.radius = w <= 760 && w/h < 1.25 ? 3 : 5;
    this.queuePhotos();
    this.schedule();
  }

  source(i) {
    const n = this.sources.length;
    return this.sources[((i % n) + n) % n];
  }

  // Start at the centre. Keep only nearby photos in GPU memory, including
  // one extra pair for swiping. Never wait on the slowest photo to draw.
  queuePhotos() {
    if (this.lost || document.hidden || !this.width || !this.sources.length) return;
    const center = Math.round(this.pos);
    const wanted = new Set([this.source(center)]);
    const ahead = this.near || this.isInViewport ? this.radius + 1 : 1;
    for (let d = 1; d <= ahead; d++) {
      wanted.add(this.source(center + d));
      wanted.add(this.source(center - d));
    }
    for (const url of this.photos) {
      if (!wanted.has(url)) {
        this.submit({type:'remove',url});
        this.photos.delete(url);
      }
    }
    for (const url of wanted) {
      if (this.pending.size >= 3) break;
      if (this.photos.has(url) || this.pending.has(url)) continue;
      this.loadPhoto(url);
    }
  }

  async loadPhoto(url) {
    this.pending.add(url);
    const image = new Image();
    image.decoding = 'async';
    if (!this.isInViewport) image.fetchPriority = 'low';
    try {
      if (new URL(url, location.href).origin !== location.origin) image.crossOrigin = 'anonymous';
      image.src = url;
      await image.decode();
      if (!this.lost) {
        const maxEdge = this.width <= 760 ? 768 : 1280;
        let pixels = image;
        if (this.worker) {
          // ImageBitmap ignores UNPACK_FLIP_Y_WEBGL. Apply the same flip
          // when decoding, then transfer ownership instead of copying pixels.
          const scale = Math.min(1,maxEdge/Math.max(image.naturalWidth,image.naturalHeight));
          pixels = await createImageBitmap(image,{imageOrientation:'flipY',resizeQuality:'high',
            resizeWidth:Math.max(1,Math.round(image.naturalWidth*scale)),
            resizeHeight:Math.max(1,Math.round(image.naturalHeight*scale))});
        }
        if (this.lost) { pixels.close?.(); return; }
        this.submit({type:'upload',url,image:pixels,maxEdge});
        this.photos.add(url);
        this.schedule();
      }
    } catch {
      // A missing image must not leave an empty card in the loop.
      this.sources = this.sources.filter(src => src !== url);
      if (this.sources.length) this.schedule();
      else {
        this.stop();
        this.stage.parentElement.hidden = true;
      }
    } finally {
      this.pending.delete(url);
      this.queuePhotos();
    }
  }

  draw() {
    if (this.drawing) { this.redraw = true; return; }
    const center = Math.round(this.pos), cards = [];
    for (let i = center - this.radius; i <= center + this.radius; i++) {
      cards.push([this.source(i),i - this.pos]);
    }
    this.submit({type:'draw',cards});
    if (this.worker) this.drawing = true;
    else this.rendered = true;
  }

  stop() {
    cancelAnimationFrame(this.rafId);
    clearTimeout(this.timer);
    this.lastFrame = this.rafId = 0;
  }

  visibility() {
    this.stop();
    if (!document.hidden && !this.lost) {
      this.queuePhotos();
      this.schedule();
    }
  }

  schedule() {
    if (!this.rafId && this.isInViewport && !document.hidden && !this.lost && this.photos.size) {
      this.rafId = requestAnimationFrame(this.animate);
    }
  }

  animate(now) {
    this.rafId = 0;
    clearTimeout(this.timer);
    if (!this.isInViewport || document.hidden || this.lost) return;
    if (now < this.scrollResumeAt && !this.isDragging && this.rendered) {
      this.lastFrame = 0;
      this.timer = setTimeout(() => this.schedule(), this.scrollResumeAt - now + 1);
      return;
    }
    // Avoid spending twice the GPU budget on 120 Hz displays.
    if (this.lastFrame && now - this.lastFrame < 15) {
      this.schedule();
      return;
    }
    const dt = this.lastFrame ? Math.min((now - this.lastFrame)/1000,0.1) : 1/60;
    this.lastFrame = now;
    const idle = !this.motion.matches && !this.paused && !this.isDragging && !this.isHovered;
    const wait = this.lastInteractionTime + 1200 - now;
    const auto = idle && wait <= 0;
    if (auto) this.targetPos += 0.48 * dt;
    const rate = this.isDragging ? 0.28 : (auto ? 0.068 : 0.088);
    this.pos += (this.targetPos - this.pos) * (1 - Math.pow(1-rate,dt*60));
    if (Math.abs(this.targetPos - this.pos) < 0.0006) this.pos = this.targetPos;

    const current = Math.round(this.pos);
    if (current !== this.lastIntPos) {
      this.lastIntPos = current;
      this.queuePhotos();
      this.audio.playTick(this.isDragging ? 0.88 : 0.72);
    }
    const detent = Math.floor(this.pos * 3.5);
    if (this.isDragging && this.lastDetent !== detent && Math.abs(this.targetPos - this.pos) > 0.015) {
      this.audio.playTick(0.55);
    }
    this.lastDetent = detent;
    this.draw();
    if (auto || this.pos !== this.targetPos) this.schedule();
    else {
      this.lastFrame = 0;
      if (idle) this.timer = setTimeout(() => this.schedule(),wait+1);
    }
  }

  controls() {
    const stage = this.stage;
    const interact = () => {
      this.lastInteractionTime = performance.now();
      this.schedule();
    };
    const step = dir => {
      this.targetPos = Math.round(this.targetPos) + dir;
      interact();
    };
    stage.setAttribute('aria-label',stage.getAttribute('aria-label') + ' Space to pause or resume.');
    stage.addEventListener('keydown', e => {
      if (e.target !== stage || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === ' ') {
        e.preventDefault();
        if (!e.repeat) this.paused = !this.paused;
        interact();
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        step(e.key === 'ArrowRight' ? 1 : -1);
      }
    });
    stage.addEventListener('pointerenter', e => {
      if (e.pointerType === 'mouse') this.isHovered = true;
    });
    stage.addEventListener('pointerleave', e => {
      if (e.pointerType === 'mouse') { this.isHovered = false; interact(); }
    });
    let pointer, startX, startY, lastX, lastTime, velocity, moved, wheelTimer;
    stage.addEventListener('pointerdown', e => {
      if (!e.isPrimary || e.button !== 0 || pointer != null) return;
      clearTimeout(wheelTimer);
      pointer = e.pointerId;
      stage.setPointerCapture(pointer);
      lastX = startX = e.clientX;
      startY = e.clientY;
      lastTime = e.timeStamp;
      moved = false;
      velocity = 0;
      this.isDragging = true;
      interact();
    });
    stage.addEventListener('pointermove', e => {
      if (pointer !== e.pointerId) return;
      if (!moved && Math.abs(e.clientX-startX) < 5) return;
      moved = true;
      const pixels = this.width <= 768 ? Math.min(this.width*0.44,180) : Math.min(this.width*0.32,420);
      const change = (lastX-e.clientX) / Math.max(80,pixels);
      velocity = 0.6*velocity + 0.4*change / Math.max(e.timeStamp-lastTime,8);
      this.targetPos += change;
      lastTime = e.timeStamp;
      lastX = e.clientX;
      interact();
    });
    const finish = e => {
      if (pointer !== e.pointerId) return;
      this.isDragging = false;
      pointer = null;
      if (e.type === 'pointerup' && !moved && Math.abs(e.clientY-startY) < 8) {
        const distance = startX - stage.getBoundingClientRect().left - this.width/2;
        if (Math.abs(distance) > Math.min(120,this.width*0.24)) step(Math.sign(distance));
      } else if (moved) {
        const speed = e.type === 'pointerup' && e.timeStamp-lastTime < 90 ? velocity : 0;
        this.targetPos = Math.round(this.targetPos + Math.max(-3,Math.min(3,speed*165)));
      }
      interact();
    };
    for (const type of ['pointerup','pointercancel','lostpointercapture']) stage.addEventListener(type,finish);
    stage.addEventListener('wheel', e => {
      if (e.ctrlKey || (!e.shiftKey && Math.abs(e.deltaX) <= Math.abs(e.deltaY))) return;
      this.targetPos += (e.shiftKey ? e.deltaY || e.deltaX : e.deltaX) * 0.0022;
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => step(0),220);
      interact();
    },{passive:true});
    window.addEventListener('scroll', () => {
      if (this.isInViewport) this.scrollResumeAt = performance.now() + 120;
    },{passive:true});
  }
}

export async function mountReel(sources) {
  const stage = document.getElementById('review-canvas-container');
  if (!stage || !sources.length) return;
  const reel = new ReviewReel(stage,sources);
  await reel.start();
  return window.__reviewGallery = reel;
}

class ReelAudio {
  constructor() {
    this.ctx = null;
    this.buffer = null;
    this.lastTickTime = -1;
    this.audioData = null;
    this.fetchAudio();
    this.setupUnlock();
  }

  fetchAudio() {
    fetch('/tick.mp3')
      .then(r => r.arrayBuffer())
      .then(ab => {
        this.audioData = ab;
        if (this.ctx) this.decodeAndTrim(ab);
      })
      .catch(e => console.debug('[Audio] fetch note:', e));
  }

  decodeAndTrim(arrayBuffer) {
    if (!this.ctx || this.buffer) return;
    try {
      const copy = arrayBuffer.slice(0);
      this.ctx.decodeAudioData(copy, decoded => {
        const chData = decoded.getChannelData(0);
        let startIdx = 0;
        for (let i = 0; i < chData.length; i++) {
          if (Math.abs(chData[i]) > 0.015) {
            startIdx = Math.max(0, i - 40);
            break;
          }
        }
        let endIdx = chData.length;
        for (let i = chData.length - 1; i >= startIdx; i--) {
          if (Math.abs(chData[i]) > 0.008) {
            endIdx = Math.min(chData.length, i + 200);
            break;
          }
        }

        const length = Math.max(1, endIdx - startIdx);
        let peak = 0.001;
        for (let i = startIdx; i < endIdx; i++) {
          const val = Math.abs(chData[i]);
          if (val > peak) peak = val;
        }
        const normFactor = 0.98 / peak;

        const trimmed = this.ctx.createBuffer(decoded.numberOfChannels, length, decoded.sampleRate);
        for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
          const src = decoded.getChannelData(ch);
          const dst = trimmed.getChannelData(ch);
          for (let i = 0; i < length; i++) {
            dst[i] = src[startIdx + i] * normFactor;
          }
        }
        this.buffer = trimmed;
      }, err => console.debug('[Audio] decode error:', err));
    } catch (e) {
      console.debug('[Audio] decode exception:', e);
    }
  }

  setupUnlock() {
    const tryUnlock = () => {
      this.init();
      if (this.ctx && this.ctx.state === 'running') {
        ['pointerdown', 'mousedown', 'touchstart', 'touchend', 'click', 'keydown'].forEach(evt => {
          window.removeEventListener(evt, tryUnlock, true);
          document.removeEventListener(evt, tryUnlock, true);
        });
      }
    };
    ['pointerdown', 'mousedown', 'touchstart', 'touchend', 'click', 'keydown'].forEach(evt => {
      window.addEventListener(evt, tryUnlock, { passive: true, capture: true });
      document.addEventListener(evt, tryUnlock, { passive: true, capture: true });
    });
  }

  init() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        this.ctx = new AudioCtx();
        if (this.audioData && !this.buffer) {
          this.decodeAndTrim(this.audioData);
        }
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().then(() => {
        if (this.audioData && !this.buffer) {
          this.decodeAndTrim(this.audioData);
        }
      }).catch(() => {});
      // Hardware audio pipe unlock for iOS
      try {
        const silent = this.ctx.createBuffer(1, 1, 22050);
        const src = this.ctx.createBufferSource();
        src.buffer = silent;
        src.connect(this.ctx.destination);
        src.start(0);
      } catch (e) {}
    }
  }

  playTick(gainVal = 0.8) {
    if (window.__reviewGallery?.isMuted) return;
    if (!this.ctx || this.ctx.state !== 'running') return;

    const now = this.ctx.currentTime || 0;
    if (now - this.lastTickTime < 0.02) return;
    this.lastTickTime = now;

    try {
      if (this.buffer) {
        const source = this.ctx.createBufferSource();
        const gain = this.ctx.createGain();
        source.buffer = this.buffer;
        gain.gain.value = Math.min(1.2, gainVal * 1.1);
        source.connect(gain);
        gain.connect(this.ctx.destination);
        source.start(now);
      } else {
        // High-definition crisp camera shutter click synthesis
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(1400, now);
        osc.frequency.exponentialRampToValueAtTime(80, now + 0.02);
        gain.gain.setValueAtTime(gainVal * 0.85, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.02);
        osc.connect(gain);
        gain.connect(this.ctx.destination);
        osc.start(now);
        osc.stop(now + 0.021);
      }
    } catch (e) {
      console.debug('[Audio] playTick error:', e);
    }
  }
}
