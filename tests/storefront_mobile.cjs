// Run against a local storefront using Node 22+ and Chrome (set CHROME_PATH on other platforms).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: sleep} = require('node:timers/promises');

async function verify() {
  const site = new URL(process.env.STOREFRONT_URL || 'http://127.0.0.1:3000');
  assert.ok(['localhost', '127.0.0.1'].includes(site.hostname), 'Use a local test storefront');
  const chrome = process.env.CHROME_PATH || (process.platform === 'win32'
    ? path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe')
    : process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'alleyrich-hero-'));
  const browser = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', '--no-first-run',
    process.env.STORE_SOFTWARE_GL === '1' ? '--use-angle=swiftshader' : '--enable-gpu', '--enable-unsafe-swiftshader', '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    '--user-data-dir=' + profile, 'about:blank'], {stdio: 'ignore', windowsHide: true});
  let socket;
  try {
    await new Promise((resolve, reject) => { browser.once('spawn',resolve); browser.once('error',reject); });
    const portFile = path.join(profile,'DevToolsActivePort');
    for (let i=0; !fs.existsSync(portFile) && i<100; i++) await sleep(100);
    const port = fs.readFileSync(portFile,'utf8').split('\n')[0];
    const pages = await (await fetch('http://127.0.0.1:'+port+'/json')).json();
    socket = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve,reject) => { socket.onopen=resolve; socket.onerror=reject; });
    let sequence=0;
    const pending = new Map();
    socket.onmessage = ({data}) => {
      const message = JSON.parse(data);
      if (!pending.has(message.id)) return;
      pending.get(message.id)(message);
      pending.delete(message.id);
    };
    function send(method,params={}) {
      return new Promise((resolve,reject) => {
        const id=++sequence;
        pending.set(id, message => message.error ? reject(Error(message.error.message)) : resolve(message.result));
        socket.send(JSON.stringify({id,method,params}));
      });
    }
    async function evaluate(expression) {
      const value=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
      if (value.exceptionDetails) throw Error(value.exceptionDetails.exception?.description || expression);
      return value.result.value;
    }
    async function until(expression) {
      for(let i=0;i<150;i++){ if(await evaluate(expression))return; await sleep(150); }
      throw Error('Browser timed out waiting for '+expression);
    }
    await send('Page.enable');
    await send('Page.addScriptToEvaluateOnNewDocument',{source:"localStorage.setItem('allyrich_cookie_consent','essential')"});
    await send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
    const size = width => send('Emulation.setDeviceMetricsOverride',{width,height:812,deviceScaleFactor:1,mobile:true});
    async function open(route, ready) {
      await send('Page.navigate',{url:new URL(route,site).href});
      await until("document.readyState !== 'loading' && ("+ready+")");
    }
    async function layout(label) {
      await until("!!document.querySelector('[data-foldable]')");
      for (const width of [320,338,360,390,430,768]) {
        await size(width);
        await sleep(110);
        const result = await evaluate(`(() => {
          const bounds = element => element.getBoundingClientRect();
          const controls = [...document.querySelectorAll('header .header-actions>*, header .header-actions-group>*, #store-header .header__secondary-nav a')].filter(el=>el.offsetWidth);
          const logo = document.querySelector('header .allyrich-header-brand, #store-header .header__logo');
          const footer = document.querySelector('.site-footer__columns');
          const newsletter = document.querySelector('.site-footer__newsletter-btn');
          const links = [...footer.querySelectorAll('a,.footer-toggle')].filter(el=>el.offsetWidth);
          const compact = innerWidth < 700;
          const signup = compact ? document.querySelector('.site-footer__newsletter .footer-toggle') : newsletter;
          const fits = el => bounds(el).left >= -1 && bounds(el).right <= innerWidth + 1;
          return {
            width: document.documentElement.scrollWidth,
            header: controls.every(el=>fits(el) && (!logo || bounds(logo).right <= bounds(el).left+1)),
            footer: !!links.length && links.every(fits) && !!signup?.offsetWidth && fits(signup) && bounds(signup).bottom <= bounds(footer).top+1 &&
              (!compact || document.querySelector('.site-footer__content').offsetHeight < 550)
          };
        })()`);
        assert.deepEqual(result,{width,header:true,footer:true},label+' '+width+' '+JSON.stringify(result));
        if (width===320) assert.ok(await evaluate(`(() => {
          const buttons = [...document.querySelectorAll('.footer-toggle')];
          if(buttons.length!==3)return false;
          for (const button of buttons) {
            button.click();
            const panel=document.getElementById(button.getAttribute('aria-controls'));
            if (getComputedStyle(panel).display==='none' || !panel.querySelector('a,input')?.offsetWidth || document.querySelectorAll('.footer-toggle[aria-expanded=true]').length!==1) return false;
            button.click();
          }
          return document.documentElement.scrollWidth===innerWidth;
        })()`),label+' footer panels');
      }
      console.log('PASS mobile layout',label);
    }
    await size(390);
    await open('/collections/all',"!!document.querySelector('.site-footer__columns')");
    await layout('collection');
    const product = await evaluate("document.querySelector('a[href^=\"/products/\"]')?.pathname");
    if (product) {
      await open(product,"!!document.querySelector('#size-options-container>*')");
      await layout('product');
      await size(320);
      await evaluate("window.scrollTo({top:document.body.scrollHeight,behavior:'instant'})");
      await until("document.body.classList.contains('pdp-sticky-active')");
      await evaluate("window.scrollTo({top:0,behavior:'instant'})");
      await until("!document.body.classList.contains('pdp-sticky-active')");
      console.log('PASS sticky bar after jumping past the Add to Bag button in either direction');
      await evaluate("window.scrollTo({top:document.body.scrollHeight,behavior:'instant'})");
      await sleep(550);
      assert.ok(await evaluate(`(() => {
        const bottom = document.querySelector('.site-footer__copyright').getBoundingClientRect().bottom;
        return [...document.querySelectorAll('#ar-chat-trigger-btn,#ar-ai-launcher,.pdp-mobile-sticky-bar.visible')]
          .filter(el => el.offsetWidth).every(el => el.getBoundingClientRect().top >= bottom);
      })()`), 'Fixed shopping controls must clear the copyright');
    }
    await open('/',"!!document.querySelector('#sd-garments-iframe')");
    await layout('home');
    await send('Emulation.setDeviceMetricsOverride',{width:390,height:812,deviceScaleFactor:3,mobile:true});
    assert.equal(await evaluate("document.querySelector('.review-hero-title').textContent.trim()"),'Customer Reviews');
    const frame = "document.querySelector('#sd-garments-iframe')";
    await evaluate(frame+".scrollIntoView({block:'center',behavior:'instant'})");
    const viewer = frame+'.contentDocument';
    await until(viewer+"?.querySelector('.loading.done') !== null && !!"+viewer+"?.querySelector('#btn-theme:not([hidden])')");
    assert.equal(await evaluate("getComputedStyle("+viewer+".querySelector('#stage')).touchAction"),'pan-y');
    await until("((stage)=>stage.width/stage.clientWidth > 1)("+viewer+".querySelector('#stage'))");
    const density = await evaluate("((stage)=>stage.width / stage.clientWidth)("+viewer+".querySelector('#stage'))");
    assert.ok(Math.abs(density-3) < 0.01, 'mobile render density '+density);
    const zoom = key => evaluate("((s)=>{s.dispatchEvent(new KeyboardEvent('keydown',{key:'"+key+"'}));return parseInt(s.getAttribute('aria-description'))})("+viewer+".querySelector('#stage'))");
    assert.equal(await zoom('-'),100);
    assert.ok(await zoom('+')>100);
    assert.equal(await zoom('Home'),100);
    assert.equal(await zoom('-'),100);
    console.log('PASS default framing, zoom in, reset and maximum distance');
    const stage = viewer+".querySelector('#stage')";
    const getZoom = () => evaluate("parseInt("+stage+".getAttribute('aria-description'))");
    const centerModel = async () => {
      await evaluate(frame+".scrollIntoView({block:'center',behavior:'instant'})");
      await sleep(200);
      return evaluate("((r)=>({x:Math.floor(r.x+r.width/2),y:Math.floor(r.y+r.height/2)}))("+frame+".getBoundingClientRect())");
    };

    // Use browser input so default scrolling across the frame boundary is tested.
    const {x,y} = await centerModel();
    const start = await evaluate('Math.round(scrollY)');
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y});
    await send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX:0,deltaY:-86});
    await until('scrollY < '+(start-20));
    assert.equal(await getZoom(),100);
    await centerModel();
    await send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX:0,deltaY:-60,modifiers:2});
    await until("parseInt("+stage+".getAttribute('aria-description')) > 100");
    assert.ok(Math.abs(await evaluate('scrollY')-start)<5);
    const magnification = await getZoom();
    await send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX:0,deltaY:80});
    await until('scrollY > '+(start+20));
    assert.equal(await getZoom(),magnification);
    await zoom('Home');
    await centerModel();

    async function gesture(points) {
      for (let n=0; n<=10; n++) {
        await send('Input.dispatchTouchEvent',{type:n?'touchMove':'touchStart',touchPoints:points(n)});
        await sleep(24);
      }
      await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      await sleep(300);
    }
    await gesture(n => [{x:x+n,y:y+60-n*12,id:1}]);
    await until('scrollY > '+(start+20));
    assert.equal(await getZoom(),100);
    await centerModel();
    await gesture(n => [{x:x-34-n*4,y,id:1},{x:x+34+n*4,y,id:2}]);
    assert.ok(await getZoom()>100,'Two fingers should zoom');
    assert.ok(Math.abs(await evaluate('scrollY')-start)<5);
    await zoom('Home');
    await gesture(n => [{x:x+60-n*12,y:y+n,id:1}]);
    assert.ok(Math.abs(await evaluate('scrollY')-start)<5,'Dragging should stay on the model');
    assert.equal(await getZoom(),100);
    console.log('PASS wheel scroll before and after zoom, Ctrl-wheel, vertical swipe, pinch and horizontal drag');
    const count = Object.keys(require('../sd-garments-3d/models/store-index.json').files).length;
    await until(stage+".dataset.stage === 'hd' && "+stage+".dataset.textures === '"+count+"/"+count+"'");
    await evaluate(viewer+".querySelector('#btn-theme').click()");
    assert.equal(await evaluate(viewer+".querySelector('#btn-theme').textContent"),'Day');
    await until(stage+".dataset.mode === 'night'");
    await evaluate(viewer+".querySelector('#btn-theme').click()");
    await until(stage+".dataset.mode === 'day'");
    // While a lighting change is compiling, the final request must win.
    await evaluate("for (let i=0;i<3;i++) "+viewer+".querySelector('#btn-theme').click()");
    await until(stage+".dataset.mode === 'night' && "+viewer+".querySelector('#btn-theme').getAttribute('aria-busy') === 'false'");
    await evaluate(viewer+".querySelector('#btn-theme').click()");
    await until(stage+".dataset.mode === 'day'");
    console.log('PASS complete HD textures, rapid toggles and day/night/day rendering');
    await evaluate(viewer+".querySelector('#stage').dispatchEvent(new KeyboardEvent('keydown',{key:'Home'}))");
    console.log('PASS storefront model, mobile scroll policy, lighting and review title');
    const reel = "document.querySelector('#review-canvas-container')";
    await evaluate(reel + ".scrollIntoView({block:'center',behavior:'instant'})");
    await until("window.__reviewGallery?.rendered && window.__reviewGallery?.isInViewport");
    assert.equal(await evaluate("window.__reviewGallery.surface?.gl.getError() ?? window.__reviewGallery.firstDrawError"), 0, 'reel GL error');
    assert.equal(await evaluate("getComputedStyle(" + reel + ").touchAction"), 'pan-y');
    const key = k => evaluate(reel+".dispatchEvent(new KeyboardEvent('keydown',{key:"+JSON.stringify(k)+"}))");
    await key(' ');
    await until("window.__reviewGallery.paused && !window.__reviewGallery.rafId");
    const position = await evaluate("window.__reviewGallery.pos");
    await key('ArrowRight');
    await until("window.__reviewGallery.pos > "+(position+0.45));
    await until("!window.__reviewGallery.rafId");
    const previous = await evaluate("window.__reviewGallery.pos");
    const point = await evaluate("(()=>{const r="+reel+".getBoundingClientRect();return [r.left+r.width*.7,r.top+r.height*.5]})()");
    for (let delta=0; delta<=135; delta+=15) {
      await send('Input.dispatchTouchEvent',{
        type:delta ? 'touchMove' : 'touchStart', touchPoints:[{x:point[0]-delta,y:point[1]}]
      });
      await sleep(25);
    }
    await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await until("window.__reviewGallery.pos > "+(previous+0.4)+" && !window.__reviewGallery.isDragging");
    await key(' ');
    await evaluate("window.scrollTo({top:0,behavior:'instant'})");
    await until("!window.__reviewGallery.isInViewport && !window.__reviewGallery.rafId");
    const stopped = await evaluate("window.__reviewGallery.pos");
    await sleep(250);
    assert.equal(await evaluate("window.__reviewGallery.pos"), stopped, 'offscreen reel must sleep');
    console.log('PASS review photos, pause, swipe, keyboard navigation and offscreen sleep');
  } finally {
    socket?.close();
    if (browser.pid && browser.exitCode===null) {
      const closed=new Promise(resolve=>browser.once('close',resolve));browser.kill();await closed;
    }
    fs.rmSync(profile,{recursive:true,force:true,maxRetries:4,retryDelay:150});
  }
}
verify().catch(error=>{console.error(error.message);process.exitCode=1});
