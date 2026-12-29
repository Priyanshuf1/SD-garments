'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const {start} = require('./checkout_lab.cjs');

async function run() {
  const lab=await start();
  try {
    process.env.TURNSTILE_ENABLED='true';
    process.env.TURNSTILE_SITE_KEY='test-public';
    process.env.TURNSTILE_SECRET_KEY='test-private';
    process.env.TURNSTILE_FAIL_MODE='closed';
    for (const page of ['/checkout','/admin.html']) {
      const html=await (await fetch(lab.root+page)).text();
      assert.match(html,/turnstile.js" data-sitekey="test-public"/);
      assert.ok(!html.includes('test-private'));
    }
    const rejected=await fetch(lab.root+'/api/checkout/create-order',{method:'POST',body:'{}'});
    assert.equal(rejected.status,400);
    const response=await rejected.json();
    assert.match(response.message,/Captcha/);
    assert.equal(response.retrySameKey,true,'Verification failure must not abandon an existing checkout');
    let count=0;
    const requests=[];
    const window={
      turnstile:{
        render(widget,options){options.callback('test-'+(++count));return 'fixture';},
        remove(){}
      },
      fetch:async (input,options)=>{ requests.push(options.headers?.get('cf-turnstile-response'));return Response.json({}); }
    };
    const document={currentScript:{dataset:{sitekey:'test-public'}},
      head:{append(script){script.onload();}},body:{append(){}},querySelector(){},
      createElement:()=>({style:{},remove(){}})};
    vm.runInNewContext(fs.readFileSync('assets/js/turnstile.js','utf8'),{
      window,document,Headers,Request,Response,URL,setTimeout,clearTimeout,location:new URL(lab.root)
    });
    const routes=['checkout/create-order','admin/orders','orders','auth/login','auth/signup',
      'auth/send-otp','auth/magic-link','auth/send-reset-otp','auth/forgot-password','ai/chat','chat'];
    for (const route of routes) await window.fetch('/api/'+route,{method:'POST'});
    assert.deepEqual(requests,routes.map((_,i)=>'test-'+(i+1)));
    await window.fetch('https://example.invalid/api/auth/login',{method:'POST'});
    await window.fetch('/api/products',{method:'GET'});
    assert.equal(count,routes.length);
    console.log('PASS local challenge integration, protected POST routes, retry tokens and origin scoping');
  } finally { lab.close(); }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
