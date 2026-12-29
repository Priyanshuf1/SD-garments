// Loaded only when the store enables managed verification. One token per submission.
(() => {
  'use strict';
  const sitekey=document.currentScript.dataset.sitekey;
  const protectedPaths=new Set(['checkout/create-order','orders','admin/orders','auth/signup','auth/login',
    'auth/send-otp','auth/magic-link','auth/forgot-password','auth/send-reset-otp','chat','ai/chat']
    .map(route=>'/api/'+route));
  const send=window.fetch.bind(window);
  let loading;
  function ready() {
    if (!loading) loading=new Promise((resolve,reject)=>{
      const script=document.createElement('script');
      script.src='https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.onload=()=>window.turnstile ? resolve(window.turnstile) : reject(Error('Verification unavailable'));
      script.onerror=()=>reject(Error('Verification unavailable'));
      document.head.append(script);
    }).catch(error=>{ loading=null; throw error; });
    return loading;
  }
  async function verify() {
    const widget=document.createElement('div');
    widget.style.cssText='position:fixed;bottom:16px;left:50%;transform:translateX(-50%);z-index:2147483647';
    (document.querySelector('dialog[open]') || document.body).append(widget);
    let id,timeout,api,done=false;
    try {
      return await new Promise((resolve,reject)=>{
        const fail=()=>reject(Error('Verification incomplete'));
        timeout=setTimeout(fail,120000);
        ready().then(client=>{
          if (done) return;
          api=client;
          id=api.render(widget,{sitekey,appearance:'interaction-only',size:'flexible',
            callback:resolve,'error-callback':fail,'expired-callback':fail,'timeout-callback':fail});
        }).catch(fail);
      });
    } finally {
      done=true;
      clearTimeout(timeout);
      if (id!==undefined) api.remove(id);
      widget.remove();
    }
  }
  window.fetch=async (input,options={})=>{
    const req=input instanceof Request ? input : null;
    const url=new URL(req?.url || input,location.href);
    if (url.origin!==location.origin || (options.method || req?.method || 'GET').toUpperCase()!=='POST' ||
        !protectedPaths.has(url.pathname.replace(/\/+$/,''))) return send(input,options);
    const headers=new Headers(options.headers || req?.headers);
    if (!headers.has('cf-turnstile-response')) {
      try {
        const token=await verify();
        if (!token) throw Error('No verification');
        headers.set('cf-turnstile-response',token);
      } catch {
        const message='Verification could not finish. Please retry.';
        return Response.json({success:false,message,reply:message},{status:503});
      }
    }
    return send(input,{...options,headers});
  };
})();
