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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'alleyrich-bag-'));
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
    await send('Emulation.setDeviceMetricsOverride',{width:390,height:820,deviceScaleFactor:1,mobile:true});
    await send('Page.navigate',{url:site.href});
    await until("!!window.QuickBuy && document.readyState !== 'loading'");
    const state = await evaluate(`(() => {
      QuickBuy.open({title:'Two prices',id:'test-style',handle:'test-style',variants:[
        {title:'S',id:'test-s',inventory_quantity:5,price:1000,compare_at_price:2000},
        {title:'M',id:'test-m',inventory_quantity:1,price:1500,compare_at_price:null}
      ]});
      const select = s => document.querySelector(s);
      const initial = select('.qb-save-badge').textContent;
      document.querySelectorAll('.qb-size-pill')[1].click();
      const updated = [initial,!!select('.qb-save-badge'),!!select('.qb-price-compare'),select('#qb-qty-plus').disabled];
      select('#qb-btn-add').click();
      const [line] = QuickBuy.getCart();
      document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      const closed = select('#global-cart-drawer').inert;
      QuickBuy.open({title:'Last piece',id:'test-style',variants:[{title:'M',id:'test-m',inventory_quantity:1,price:1500}]});
      return [...updated,line.size,line.price,line.quantity,closed,select('#qb-btn-add').disabled];
    })()`);
    assert.deepEqual(state,['-50%',false,false,true,'M',1500,1,true,true]);
    console.log('PASS size pricing, last unit, Escape and bag limits');
    for (const route of ['/reviews','/collections/shop','/products/basic-black-baggy-pants']) {
      await send('Page.navigate',{url:new URL(route,site).href});
      await until("location.pathname === "+JSON.stringify(route)+" && !!window.QuickBuy?.products?.length");
      assert.equal(await evaluate("performance.getEntriesByType('resource').filter(r=>r.name.endsWith('/api/products')).length"),1,route);
    }
    console.log('PASS one catalog request per page');
  } finally {
    socket?.close();
    if (browser.pid && browser.exitCode===null) {
      const closed=new Promise(resolve=>browser.once('close',resolve));browser.kill();await closed;
    }
    fs.rmSync(profile,{recursive:true,force:true,maxRetries:4,retryDelay:150});
  }
}
verify().catch(error=>{console.error(error.message);process.exitCode=1});
