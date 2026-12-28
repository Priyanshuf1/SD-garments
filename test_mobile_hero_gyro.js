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
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-background-networking',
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
    async function navigate(width,height,touch,reduce=false) {
      await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:2,mobile:touch});
      await send('Emulation.setTouchEmulationEnabled',{enabled:touch});
      await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:reduce?'reduce':'no-preference'}]});
      await send('Page.navigate',{url:site.href});
      await until("!!document.querySelector('#allyrich-3d-hero-container') && document.readyState !== 'loading'");
    }
    const hero="document.getElementById('allyrich-3d-hero-container')";
    const poster="document.getElementById('spline-phone-poster')";
    const button="document.getElementById('hero-enable-3d')";
    const requests="performance.getEntriesByType('resource').filter(r=>/\\/spline\\/(runtime\\.js|scene\\.splinecode)/.test(r.name)).length";
    const scroll="document.documentElement.style.scrollBehavior='auto';"+hero+".scrollIntoView({block:'center',behavior:'instant'})";
    await send('Network.enable');
    await navigate(390,844,true);
    await evaluate(scroll);
    assert.equal(await evaluate(button),null);
    await until(hero+".classList.contains('scene-ready')");
    assert.ok(await evaluate("(()=>{const c="+hero+".querySelector('canvas');return c.width/c.clientWidth>=1.24})()"),'High-density mobile canvas');
    const capture=async()=>{const r=await evaluate("(()=>{const r="+hero+".getBoundingClientRect();return {x:r.x+scrollX,y:r.y+scrollY,width:r.width,height:r.height,scale:0.5}})()");return (await send('Page.captureScreenshot',{clip:r})).data;};
    await sleep(600);
    const before=await capture();
    await evaluate("for(const gamma of [0,22]) window.dispatchEvent(new DeviceOrientationEvent('deviceorientation',{beta:45,gamma}))");
    await sleep(1100);
    assert.notEqual(await capture(),before,'Model responds to tilt');
    const scrollStart=await evaluate('scrollY');
    const swipe=await evaluate("(()=>{const r="+hero+".getBoundingClientRect();return {x:r.width/2,y:r.top+r.height/2}})()");
    await send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[swipe]});
    for(let i=1;i<=5;i++){await send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:swipe.x,y:swipe.y-i*22}]});await sleep(22)}
    await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await until('scrollY > '+(scrollStart+20));
    console.log('PASS automatic mobile scene, tilt and native swipe');
    await navigate(320,568,true,true); await evaluate(scroll); await until(poster+'.naturalWidth > 0'); await sleep(450);
    assert.equal(await evaluate(requests),0); assert.equal(await evaluate(button),null);
    console.log('PASS small screen with reduced motion');
    await navigate(1440,900,false); assert.equal(await evaluate(requests),0);
    await evaluate(scroll);
    await until(hero+".classList.contains('scene-ready')");
    await sleep(500);
    const desktopBefore = await capture();
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:1200,y:360});
    await sleep(850);
    assert.notEqual(await capture(),desktopBefore,'Model follows cursor');
    const track = "document.querySelector('.ar-ticker-track')";
    assert.ok(await evaluate(track+".firstElementChild.isEqualNode("+track+".lastElementChild)"));
    const transform = "getComputedStyle("+track+").transform";
    await evaluate(track+".scrollIntoView({block:'center',behavior:'instant'})");
    await sleep(500);
    const position = await evaluate(transform);
    await sleep(850);
    const nextPosition = await evaluate(transform);
    assert.notEqual(nextPosition,position,'Announcements should move from '+position);
    console.log('PASS desktop automatic model, cursor and looping announcements');
    await send('Network.setBlockedURLs',{urls:['*/assets/spline/scene.splinecode*']});
    await navigate(390,844,true); await evaluate(scroll);
    await until(hero+".classList.contains('scene-unavailable')");
    assert.equal(await evaluate('getComputedStyle('+poster+').visibility'),'visible');
    console.log('PASS failed scene keeps the model poster');
  } finally {
    socket?.close();
    if (browser.pid && browser.exitCode===null) {
      const closed=new Promise(resolve=>browser.once('close',resolve));browser.kill();await closed;
    }
    fs.rmSync(profile,{recursive:true,force:true,maxRetries:4,retryDelay:150});
  }
}
verify().catch(error=>{console.error(error.message);process.exitCode=1});
