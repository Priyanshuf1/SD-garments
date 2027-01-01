import * as THREE from '../vendor/three/store-engine.min.js?v=blender2';
import { progressiveLoader, batchBuilding, loadImage } from './stream.js?v=6';
const { GLTFLoader, HDRLoader, EffectComposer, RenderPass, UnrealBloomPass, OutputPass } = THREE;
const OPT_TEX_IDS = new Set([0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,26,27,28,29,30,32,33,34,35,36,37,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56]);

// This same renderer runs on the main thread when OffscreenCanvas is unavailable.
export function createStore({canvas,base,modelBase,mode,view,original},notify) {
    const abortCtrl = new AbortController();
    const {signal} = abortCtrl;
    let currentMode = mode, requested = mode, ready = false;
    let compiling = false;
    let interacting = true;
    let waiters = [];
    const isGatePaused = () => interacting;
    const wakeGate = () => {
      if (isGatePaused()) return;
      const list = waiters; waiters = [];
      for (const resolve of list) resolve();
    };
    const streamGate = {
      paused: isGatePaused,
      wait: () => new Promise(resolve => {
        if (!isGatePaused() || signal.aborted) return resolve();
        waiters.push(resolve);
      })
    };
    let width = view.width, height = view.height;
    const gltfLoader = new GLTFLoader();
    const loadTextures = progressiveLoader(gltfLoader,modelBase,signal,base+'assets/web-tex/',OPT_TEX_IDS,base+'assets/web-tex-fast/');
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    const glCtx = renderer.getContext();
    const dbgExt = glCtx.getExtension('WEBGL_debug_renderer_info');
    const isSoftware = !!(dbgExt && /swiftshader|llvmpipe|software|basic render driver/i.test(
      String(glCtx.getParameter(dbgExt.UNMASKED_RENDERER_WEBGL) || '')
    ));
    const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy?.() || 8);
    renderer.setPixelRatio(view.dpr);
    renderer.setSize(width, height, false);
    renderer.shadowMap.enabled = true;
    // The building and sun are static; bake shadows once instead of every frame.
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.AgXToneMapping;
    renderer.toneMappingExposure = 0.98;

    const scene = new THREE.Scene();
    scene.fog = new THREE.Fog(0x9cb0c4, 34, 96);

    const camera = new THREE.PerspectiveCamera(view.fov, width / Math.max(1, height), 0.25, 180);

    function syncView(v) {
      if (width !== v.width || height !== v.height || renderer.getPixelRatio() !== v.dpr) {
        width = v.width; height = v.height;
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        renderer.setDrawingBufferSize(width,height,v.dpr);
        composer?.setPixelRatio(v.dpr);
        composer?.setSize(width,height);
      }
      // Lens shift keeps the verticals parallel just like Cam_3Q_FrontRight.
      camera.setViewOffset(width,height,0,-height*v.shift,width,height);
      camera.position.fromArray(v.position);
      camera.quaternion.fromArray(v.rotation);
      camera.updateMatrixWorld();
    }
    syncView(view);
    const invalidate = () => { if (ready) notify('invalidate'); };

    // Daylight uses the canvas' native MSAA. Allocate the HDR bloom targets
    // only on the first visit to night mode, at the same pixel density.
    let composer, bloomPass, outputPass;
    let composerFailed = !glCtx.getExtension('EXT_color_buffer_float') && !glCtx.getExtension('EXT_color_buffer_half_float');
    function nightComposer() {
      if (composerFailed) return null;
      if (!composer) {
        try {
          const w = width, h = height;
          const gl = renderer.getContext();
          let sampleCount = 0;
          if (!isSoftware && typeof gl.getInternalformatParameter === 'function') {
            try {
              const supported = gl.getInternalformatParameter(gl.RENDERBUFFER,gl.RGBA16F,gl.SAMPLES);
              sampleCount = Math.max(0,...Array.from(supported || []).filter(n => n <= 4));
            } catch { sampleCount = 0; }
          }
          const target = new THREE.WebGLRenderTarget(w,h,{
            type:THREE.HalfFloatType,
            samples:sampleCount
          });
          composer = new EffectComposer(renderer,target);
          composer.setPixelRatio(renderer.getPixelRatio());
          composer.addPass(new RenderPass(scene,camera));
          bloomPass = new UnrealBloomPass(new THREE.Vector2(w,h),0.14,0.28,1.25);
          composer.addPass(bloomPass);
          outputPass = new OutputPass();
          composer.addPass(outputPass);
          composer.setSize(w,h);
        } catch (err) {
          console.warn('Night bloom composer unavailable, using direct render:', err);
          composer = null;
          composerFailed = true;
          return null;
        }
      }
      return composer;
    }

    function renderScene() {
      const nc = currentMode === 'night' ? nightComposer() : null;
      if (nc) {
        try { nc.render(); return; }
        catch {
          composerFailed = true;
          renderer.setRenderTarget(null);
        }
      }
      renderer.render(scene,camera);
    }

    async function compileScene() {
      const nc = currentMode === 'night' ? nightComposer() : null;
      const target = nc ? nc.readBuffer : null;
      renderer.setRenderTarget(target);
      let job;
      try { job = renderer.compileAsync(scene,camera); }
      finally { renderer.setRenderTarget(null); }
      await job;
    }

    const hdrLoader = new HDRLoader();
    const asphaltUpgrades = [];
    function surface(fastFile, fullFile, isSRGB = false) {
      const map = new THREE.Texture();
      map.flipY = false;
      if (isSRGB) map.colorSpace = THREE.SRGBColorSpace;
      map.wrapS = map.wrapT = THREE.RepeatWrapping;
      map.repeat.set(22, 22);
      map.anisotropy = maxAniso;
      if (fastFile) {
        loadImage(base+'assets/scanned/'+fastFile,signal,true,'high').then(image => {
          if (signal.aborted || map.userData.hdLoaded) { if (typeof image?.close === 'function') try { image.close(); } catch {} return; }
          map.image = image;
          map.needsUpdate = true;
          invalidate();
        }).catch(() => {});
      }
      asphaltUpgrades.push({ key: isSRGB ? 'map' : (fullFile.includes('_nor') ? 'normalMap' : 'roughnessMap'), prev: map, file: fullFile, isSRGB });
      return map;
    }
    function upgradeAsphalt() {
      return Promise.all(asphaltUpgrades.map(async entry => {
        if (signal.aborted || entry.done) return;
        if (streamGate.paused()) await streamGate.wait();
        if (signal.aborted) return;
        try {
          const image = await loadImage(base+'assets/scanned/'+entry.file,signal,true,'low');
          if (signal.aborted) { if (typeof image?.close === 'function') try { image.close(); } catch {} return; }
          entry.done = true;
          entry.prev.userData.hdLoaded = true;
          const hd = new THREE.Texture(image);
          hd.flipY = false;
          if (entry.isSRGB) hd.colorSpace = THREE.SRGBColorSpace;
          hd.wrapS = hd.wrapT = THREE.RepeatWrapping;
          hd.repeat.set(22, 22);
          hd.anisotropy = maxAniso;
          hd.needsUpdate = true;
          const old = ground.material[entry.key];
          const oldImg = old?.image;
          ground.material[entry.key] = hd;
          ground.material.needsUpdate = true;
          old?.dispose();
          if (oldImg && oldImg !== image && typeof oldImg.close === 'function') try { oldImg.close(); } catch {}
          entry.prev = hd;
          invalidate();
        } catch { if (!signal.aborted) console.warn('Store paving unavailable',entry.file); }
      }));
    }
    const pmrem = new THREE.PMREMGenerator(renderer);
    const environments = new Map();
    const pending = new Map();
    function ensureEnv(mode, tier) {
      const desiredTier = mode === 'day' ? (tier || '1k') : 'full';
      const existing = environments.get(mode);
      if (existing && (mode !== 'day' || existing.tier === '2k' || desiredTier === '1k')) return;
      const key = mode === 'day' && desiredTier === '2k' ? 'day-2k' : mode;
      if (pending.has(key)) return;
      const file = mode === 'day'
        ? (desiredTier === '2k' ? 'env_day_2k.hdr' : 'env_day_1k.hdr')
        : 'env_night.hdr';
      const url = base+'assets/scanned/'+file;
      const load = desiredTier === '2k' ? hdrLoader.loadAsync(url)
        : hdrLoader.loadAsync(modelBase+'sky-'+mode+'-v1.bin').catch(() => hdrLoader.loadAsync(url));
      const job = load.then(tex => {
        if (signal.aborted) {tex.dispose();return;}
        tex.mapping = THREE.EquirectangularReflectionMapping;
        const rt = pmrem.fromEquirectangular(tex);
        const prev = environments.get(mode);
        environments.set(mode,{tex,rt,tier:desiredTier});
        if (ready && requested === mode) updateLighting();
        if (prev && prev.tex !== tex) {
          setTimeout(() => { try { prev.tex.dispose(); prev.rt.dispose(); } catch {} }, 500);
        }
      }).catch(() => console.warn('Store environment unavailable',file))
        .finally(() => { pending.delete(key); wakeGate(); });
      pending.set(key,job);
    }

    const aspDiff = surface('asphalt_02_diff_fast.webp', 'asphalt_02_diff.webp', true);
    const aspNor = surface(null, 'asphalt_02_nor.jpg', false);
    const aspRough = surface('asphalt_02_rough_fast.webp', 'asphalt_02_rough.webp', false);
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(140, 140),
      new THREE.MeshStandardMaterial({
        color: 0xd8dadb, map: aspDiff, normalMap: null, normalScale: new THREE.Vector2(1.0, 1.0),
        roughnessMap: aspRough, roughness: 0.94, metalness: 0.02,
      })
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.02;
    ground.receiveShadow = true;
    scene.add(ground);

    const hemi = new THREE.HemisphereLight(0xc8dcf2, 0x5c544c, 0.36);
    scene.add(hemi);

    const sun = new THREE.DirectionalLight(0xfff2d8, 2.10);
    sun.position.set(6.23,12.86,14.0);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.near = 1; sun.shadow.camera.far = 52;
    const d = 9.75;
    sun.shadow.camera.left = -d; sun.shadow.camera.right = d;
    sun.shadow.camera.top = d; sun.shadow.camera.bottom = -d;
    sun.shadow.bias = -0.00012; sun.shadow.normalBias = 0.009;
    scene.add(sun);

    const fillL = new THREE.DirectionalLight(0xd4e6fa, 0.38);
    fillL.position.set(-12, 8, 6);
    scene.add(fillL);

    const wingLights = [];
    const addWingLights = (rotY) => {
      const g = new THREE.Group(); g.rotation.y = rotY; scene.add(g);
      const alc = new THREE.PointLight(0xffd27a, 1.8, 4.6, 1.5);
      alc.position.set(-2.03, 2.66, 3.85); g.add(alc);
      wingLights.push({ l: alc, day: 0.72, night: 3.1 });
      const intL = new THREE.PointLight(0xfff0d4, 2.1, 7.2, 1.4);
      intL.position.set(1.15, 2.75, 2.95); g.add(intL);
      wingLights.push({ l: intL, day: 1.75, night: 4.8 });
      const spill = new THREE.PointLight(0xffd286, 0.0, 9.2, 1.5);
      spill.position.set(0.0, 4.55, 5.85); g.add(spill);
      wingLights.push({ l: spill, day: 0.0, night: 2.1 });
    };
    addWingLights(0);
    addWingLights(-Math.PI / 2);
    addWingLights(Math.PI / 2);

    // Keep one runtime loop for the nine unshadowed shop lights. Three's
    // default expands the entire physical shading code nine times per material.
    const shopLighting = THREE.ShaderChunk.lights_fragment_begin.replace(
      /#pragma unroll_loop_start\s*for \( int i = 0; i < NUM_POINT_LIGHTS;[\s\S]*?#pragma unroll_loop_end/,
      `for (int i = 0; i < storeLightCount; i++) {
        pointLight = pointLights[i];
        if (dot(pointLight.color, pointLight.color) > 1e-6) {
          getPointLightInfo(pointLight, geometryPosition, directLight);
          if (directLight.visible) {
            RE_Direct(directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight);
          }
        }
      }`
    );
    // Values from the original Blender material graphs. The glTF exporter
    // connects the source images directly, bypassing these tint and roughness nodes.
    // Each tuple holds roughness scale, bias, saturation, value and linear RGB tint.
    const finishes = {
      ACP_Upper:[.54,.14,1.0,1.0,[0.95,1.0,1.14]], ACP_Lower:[.62,.16,1.0,0.68,[1.02,0.96,0.84]],
      ACP_Pillar:[.64,.16,1.0,0.92,[1.0,0.99,0.96]], ACP_Rear_Wall:[.64,.16,1.0,0.92,[0.97,1.0,1.06]],
      Gold_Champagne_Letters:[.40,.06,1.26,1.04,[1.08,0.98,0.78]],
      Gold_Monogram:[.46,.08,1.26,1.04,[1.08,0.98,0.78]],
      Gold_Alcove_Frame:[.50,.10,1.18,1.02,[1.06,0.97,0.80]],
      Gold_Alcove_Wall:[.70,.15,1.28,.88,[1.08,.88,.48]],
      Concrete_Step_Tread:[.95,.06,.52,1.42,[1.03,.98,.90]],
      Concrete_Step_Riser:[1,.08,.52,1.08,[1,.96,.89]],
      Concrete_Sidewalk:[1,.08,.58,1.18,[1.03,.98,.90]],
      Granite_Dark_Sill:[.50,.08,.55,.58], Solar_Monocrystalline:[1,0,.85,.66],
      Interior_Marble_Floor:[.42,.05,.72,.96,[1.03,.97,.88]],
      Interior_Warm_Plaster:[1,0,.32,.93,[1.01,.97,.92]],
      Teak_Counter_Wood:[.70,.12,1.02,1,[1.05,.82,.58]],
      Oak_Fluted_Slat:[.76,.10,.88,.94,[1.04,.95,.80]],
      Mahogany_Focal_Wood:[.62,.12,1.04,1,[.78,.30,.20]],
      Asphalt_Road:[1.04,.06,.18,.94]
    };
    const fabrics = {
      cloth_red:[.58,.14,.16],cloth_navy:[.10,.16,.30],cloth_cream:[.82,.76,.66],
      cloth_teal:[.12,.38,.42],cloth_mustard:[.68,.48,.14],cloth_pink:[.70,.32,.46],
      cloth_maroon:[.42,.08,.14],cloth_emerald:[.09,.34,.24],cloth_royal:[.14,.24,.56],
      Boy_Olive_Shorts:[.45,.46,.36],Boy_Black_Polo:[.06,.065,.075],
      Boy_Denim_Jeans:[.56,.68,.84],Girl_Cream_Bodice:[.94,.88,.78]
    };

    // One trilinear lookup per fragment. This field follows the building, so
    // the soft contact shadows do not flicker or disappear near screen edges.
    function occlusionTexture(bytes,w,h,d) {
      const t = new THREE.Data3DTexture(bytes,w,h,d);
      t.format = THREE.RedFormat;
      t.minFilter = t.magFilter = THREE.LinearFilter;
      t.needsUpdate = true;
      return t;
    }
    const ambient = {value:occlusionTexture(new Uint8Array([0]),1,1,1)};
    fetch(modelBase+'ambient-v1.bin',{signal}).then(async res => {
      if (!res.ok) return;
      const data = new Uint8Array(await res.arrayBuffer());
      if (signal.aborted || data.length !== 192*128*192) return;
      ambient.value.dispose();
      ambient.value = occlusionTexture(data,192,128,192);
      invalidate();
    }).catch(() => { /* The unmodified scene remains usable offline. */ });

    function useShopLighting(shader) {
      const [scale=1,bias=0,saturation=1] = finishes[this.name] || [];
      shader.uniforms.storeFinish = {value:new THREE.Vector3(scale,bias,saturation)};
      shader.uniforms.storeSurface = {value:this.name === 'ACP_Pillar_Rusted_Right' ? 1 :
        this.name === 'Soffit_Dark' ? 2 : this.name.includes('Glass_Transparent') ? 3 : 0};
      shader.uniforms.storeAmbient = ambient;
      shader.uniforms.storeLightCount = {value:wingLights.length};
      shader.fragmentShader = `
        uniform int storeLightCount;
        uniform vec3 storeFinish;
        uniform int storeSurface;
        uniform highp sampler3D storeAmbient;
      ` + shader.fragmentShader
        .replace('#include <lights_fragment_begin>',shopLighting)
        .replace('#include <map_fragment>',`#include <map_fragment>
          if (storeSurface == 1) {
            // Original pillar paint only weathers at its foot. The exported
            // map covers the entire column because the height mask was lost.
            float height = cameraPosition.y - (vViewPosition * mat3(viewMatrix)).y;
            float rust = 0.80 * (1.0 - smoothstep(0.62,1.46,height));
            diffuseColor.rgb = mix(vec3(.168,.160,.146), diffuseColor.rgb, rust);
          }
          float peak = max(max(diffuseColor.r,diffuseColor.g),diffuseColor.b);
          diffuseColor.rgb = max(vec3(0.),mix(vec3(peak),diffuseColor.rgb,storeFinish.z));
        `)
        .replace('#include <roughnessmap_fragment>',`#include <roughnessmap_fragment>
          #ifdef USE_ROUGHNESSMAP
            roughnessFactor = clamp(roughnessFactor * storeFinish.x + storeFinish.y,0.04,1.0);
          #endif
        `)
        .replace('#include <aomap_fragment>',`#include <aomap_fragment>
          vec3 point = cameraPosition + ((0.095 * normal - vViewPosition) * mat3(viewMatrix));
          vec3 uvw = (point + vec3(6.72,0.28,6.72)) / vec3(13.44,8.96,13.44);
          float cavity = texture(storeAmbient,uvw).r;
          float visibility = 1.0 - 0.76 * smoothstep(0.075,0.88,cavity);
          if (storeSurface == 2) visibility *= 0.19;
          reflectedLight.indirectDiffuse *= visibility;
          reflectedLight.indirectSpecular *= visibility;
          reflectedLight.directDiffuse *= mix(1.0,visibility,0.21);
          if (storeSurface == 3) {
            float facing = abs(dot(normal,normalize(vViewPosition)));
            diffuseColor.a = 0.075 + 0.24 * pow(1.0-facing,2.8);
          }
        `)
        .replace('#include <tonemapping_fragment>',`#include <tonemapping_fragment>
          #ifdef TONE_MAPPING
            // Approximate the source scene's Medium High Contrast AgX look.
            gl_FragColor.rgb = 0.21 * pow(max(gl_FragColor.rgb/0.21,vec3(0.)),vec3(1.14));
          #endif
        `);
    }
    function finishMaterial(mat) {
      const name = mat.name;
      const values = finishes[name];
      const tint = fabrics[name] || values?.[4];
      if (tint && (mat.map || values)) mat.color.multiply(new THREE.Color(...tint));
      if (mat.map && name.startsWith('cloth_')) mat.color.multiplyScalar(1.2);
      else if (values?.[3] != null) mat.color.multiplyScalar(values[3]);
      mat.onBeforeCompile = useShopLighting;
    }
    ground.material.name = 'Asphalt_Road';
    finishMaterial(ground.material);

    const emissiveMats = { halo: [], led: [], om: [] };
    // Slow or out-of-order HDR responses must never change the user's selection.
    // Don't compile a second, temporary version of every night shader without reflections.
    async function updateLighting() {
      if (!ready || compiling || signal.aborted) return;
      compiling = true;
      const target = requested;
      try {
        // Reuse the current camera and compiled direct shaders to light
        // the actual building immediately on the first Night switch.
        // The final sky, reflections and bloom take over when ready.
        if (target === 'night' && currentMode === 'day' && !composer && scene.environment) {
          const reflection = scene.environment;
          applyTheme(target);
          scene.environment ??= reflection;
          renderer.render(scene,camera);
          glCtx.flush();
          await new Promise(done => setTimeout(done,0));
        }
        // Wait briefly for the HDR so we usually compile just one variant.
        // A slow sky must never block the lights or texture queue.
        if (pending.has(target)) {
          await Promise.race([pending.get(target),new Promise(done => setTimeout(done,350))]);
        }
        if (target !== requested || signal.aborted) return;
        applyTheme(target);
        await compileScene();
      } catch (err) {
        console.warn('Theme compile fallback:', err);
      } finally {
        compiling = false;
        if (!signal.aborted) {
          if (currentMode !== requested || needsEnvironment()) updateLighting();
          else invalidate();
        }
      }
    }
    function needsEnvironment() {
      const env = environments.get(requested);
      return env && env.rt.texture !== scene.environment;
    }

    function applyTheme(mode) {
      currentMode = mode === 'night' ? 'night' : 'day';
      const isNight = currentMode === 'night';
      scene.fog.color.setHex(isNight ? 0x080b12 : 0xa0b5cc);
      scene.fog.near = isNight ? 22 : 44;
      scene.fog.far = isNight ? 74 : 132;

      const env = environments.get(currentMode);
      scene.background = env?.tex ?? new THREE.Color(isNight ? 0x080b12 : 0x99b3d1);
      scene.environment = env?.rt.texture ?? null;
      scene.backgroundRotation.y = scene.environmentRotation.y = isNight ? 0 : 128*Math.PI/180;
      scene.backgroundIntensity = isNight ? 0.024 : 0.96;
      scene.environmentIntensity = isNight ? 0.34 : 0.78;
      sun.intensity = isNight ? 0.14 : 5.65;
      sun.color.setHex(isNight ? 0x88a8dc : 0xfff3dc);
      hemi.intensity = isNight ? 0.11 : 0.15;
      fillL.intensity = isNight ? 0.07 : 0.11;
      renderer.toneMappingExposure = isNight ? 1.08 : 0.99;
      invalidate();
      for (const wl of wingLights) wl.l.intensity = isNight ? wl.night : wl.day;
      for (const mat of emissiveMats.halo) {
        mat.emissive.setHex(0xffc966);
        mat.emissiveIntensity = isNight ? 2.9 : 0.0;
      }
      for (const mat of emissiveMats.led) {
        mat.emissiveIntensity = isNight ? 3.2 : 1.3;
      }
      for (const mat of emissiveMats.om) {
        mat.emissiveIntensity = isNight ? 2.5 : 1.1;
      }
    }

    canvas.addEventListener('webglcontextlost',e=>{
      e.preventDefault();
      notify('lost');
    },{signal});
    canvas.addEventListener('webglcontextrestored',()=>{
      renderer.shadowMap.autoUpdate = false;
      renderer.shadowMap.needsUpdate = true;
      for (const env of environments.values()) pmrem.fromEquirectangular(env.tex,env.rt);
      if (ready) {renderScene();notify('ready');invalidate();}
    },{signal});
    // Posting a frame to WebGL is asynchronous. Don't build up seconds of
    // queued frames on slow GPUs or software renderers. Poll without blocking
    // input and let the next frame use the latest camera state.
    function acknowledge(renderMs = 0) {
      const mode = currentMode;
      // Submission time alone misses GPU saturation. Permit at most one
      // outstanding model frame, without waiting on the browser UI thread.
      const started = performance.now();
      const gl = renderer.getContext();
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);
      if (!fence) return notify('frame', { mode, ms: renderMs });
      gl.flush();
      const check = () => {
        if (signal.aborted || gl.isContextLost()) return;
        if (gl.clientWaitSync(fence,0,0) === gl.TIMEOUT_EXPIRED) {
          setTimeout(check,4);
          return;
        }
        gl.deleteSync(fence);
        notify('frame', { mode, ms: renderMs + performance.now() - started });
      };
      setTimeout(check,0);
    }

    function dispose() {
      abortCtrl.abort();
      const list = waiters; waiters = []; for (const resolve of list) resolve();
      for (const {rt,tex} of environments.values()) {rt.dispose();tex.dispose();}
      ambient.value.dispose();
      pmrem.dispose();
      bloomPass?.dispose();
      outputPass?.dispose();
      composer?.dispose();
      renderer.dispose();
    }

    async function boot(bytes) {
      let gltf, streaming = !!bytes;
      if (streaming) {
        gltf = await gltfLoader.parseAsync(bytes,modelBase);
      } else {
        const loader = new GLTFLoader();
        // Image elements support blob: images under the site's existing CSP.
        loader.register(parser => {
          parser.textureLoader = new THREE.TextureLoader();
          return {name:'LocalImageLoader'};
        });
        gltf = await loader.loadAsync(original);
      }
      if (signal.aborted) return;
      const root = gltf.scene;
      const seenMats = new Set();
      root.traverse((obj) => {
        if (!obj.isMesh) return;
        const mat = obj.material;
        const mName = (mat && mat.name) || '';
        const isGlass = mName.includes('Glass_Transparent');
        obj.castShadow = !isGlass && !mName.includes('LED_') && !mName.includes('Om_Plaque');
        obj.receiveShadow = !isGlass;

        if (mat && !seenMats.has(mat)) {
          seenMats.add(mat);
          finishMaterial(mat);
          if (isGlass) {
            mat.transparent = true;
            mat.opacity = 0.085;
            mat.color.setRGB(0.94,0.98,1);
            mat.depthWrite = false;
            mat.roughness = 0.025;
            mat.metalness = 0.85;
            mat.side = THREE.DoubleSide;
            mat.envMapIntensity = 1.55;
          } else if (mName === 'Om_Plaque_Glow') {
            mat.transparent = true;
            mat.alphaTest = 0.05;
            mat.side = THREE.DoubleSide;
            emissiveMats.om.push(mat);
          } else if (mName === 'Gold_Halo_Acrylic') {
            emissiveMats.halo.push(mat);
          } else if (mName.startsWith('LED_')) {
            emissiveMats.led.push(mat);
          } else if (mat.isMeshStandardMaterial) {
            mat.envMapIntensity = mName.includes('Gold') ? 1.15 : mName.includes('ACP') ? 0.95 : 0.72;
          }
          if (mat.map) mat.map.anisotropy = maxAniso;
        }
      });

      await batchBuilding(root);
      if (signal.aborted) return;
      scene.add(root);
      renderer.shadowMap.needsUpdate = true;
      // Bound the initial wait for the environment on slow connections.
      // Keep the shader inputs stable until the first frame has been drawn.
      const active = requested;
      if (pending.has(active)) {
        await Promise.race([pending.get(active),new Promise(done => setTimeout(done,240))]);
      }
      applyTheme(requested);
      if (signal.aborted) return;
      // Decode the small maps during shader compilation. Hold HD uploads
      // until the viewer is visible, and avoid a throwaway untextured draw.
      let asphaltJob;
      const textures = streaming && loadTextures(seenMats,renderer,invalidate,streamGate,({completed,total}) => {
        notify('textures', completed+'/'+total);
        notify('stage', '1');
        asphaltJob = upgradeAsphalt();
      });
      await compileScene();
      if (signal.aborted) return;
      renderer.shadowMap.needsUpdate = true;
      ready = true;
      notify('ready',{software:isSoftware});
      if (currentMode !== requested || needsEnvironment()) updateLighting();
      if (streaming) {
        const {completed,total} = await textures;
        notify('textures',completed+'/'+total);
        await asphaltJob;
        notify('stage', 'hd');
      } else {
        upgradeAsphalt();
        notify('textures','original');
        notify('stage','hd');
      }
    }

    ensureEnv(currentMode);
    return function receive({type,value}) {
      if (type === 'dispose') return dispose();
      if (signal.aborted) return;
      if (type === 'build') return boot(value);
      if (type === 'interacting') {
        interacting = !!value;
        wakeGate();
        return;
      }
      if (type === 'theme') {
        requested = value;
        ensureEnv(value);
        return updateLighting();
      }
      if (type === 'frame') {
        if (ready && !compiling) {
          syncView(value);
          const t0 = performance.now();
          renderScene();
          acknowledge(performance.now() - t0);
        } else notify('frame', { mode: null, ms: 0 });
      }
    };
}

if (typeof document === 'undefined') {
  const notify = (type,value) => self.postMessage({type,value});
  let receive;
  self.onmessage = async ({data}) => {
    try {
      if (data.type === 'init') receive = createStore(data.value,notify);
      else await receive(data);
    } catch (err) {
      console.error('Store worker:',err);
      notify('fallback');
    }
  };
}
