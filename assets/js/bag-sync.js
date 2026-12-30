'use strict';

// Share one purchase reference across tabs, without storing delivery details.
window.AlleyBag = (() => {
  const bagKey='ar_active_bag';
  const snapshot=()=>localStorage.getItem('alleyrich_cart') || localStorage.getItem('alleyrich_cart_v1');
  const owner=()=>{const u=JSON.parse(localStorage.getItem('alleyrich_user') || 'null');return String(u?.id || u?.email || '');};
  const pendingKey=()=> 'ar_clear_bag_'+owner();
  async function reference(cart,generate) {
    function get() {
      try {
        const prev=JSON.parse(localStorage.getItem(bagKey)||'null');
        if (prev?.cart===cart && prev.until>Date.now() && prev.owner===owner()) return prev.id;
        const id=generate();
        localStorage.setItem(bagKey,JSON.stringify({cart,id,owner:owner(),until:Date.now()+86400000}));
        return id;
      } catch { return generate(); }
    }
    return navigator.locks ? navigator.locks.request(bagKey,get) : get();
  }
  async function retryClear() {
    const key=pendingKey();
    const raw=localStorage.getItem(key);
    if (!raw) return true;
    try {
      const token=localStorage.getItem('alleyrich_token');
      const res=await fetch('/api/cart/sync',{method:'POST',credentials:'same-origin',keepalive:true,
        headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
        body:JSON.stringify({cart:[],expectedCart:JSON.parse(raw)})});
      if (!res.ok && !(res.status===409 && (await res.json()).cartChanged)) return false;
      if (localStorage.getItem(key)===raw) localStorage.removeItem(key);
      return true;
    } catch { return false; }
  }
  async function purchased(cart) {
    try {
    sessionStorage.removeItem('ar_pending_checkout');
    if (!cart || snapshot()!==cart) return;
    const user=JSON.parse(localStorage.getItem('alleyrich_user') || 'null');
    const cloud=user || localStorage.getItem('alleyrich_token');
    if (cloud) localStorage.setItem(pendingKey(),cart);
    for (const key of ['alleyrich_cart','alleyrich_cart_v1','bag_pending',bagKey]) localStorage.removeItem(key);
    if (user) localStorage.setItem('alleyrich_user',JSON.stringify({...user,cart:[]}));
    if (cloud) await Promise.race([retryClear(),new Promise(resolve=>setTimeout(resolve,2500))]);
    } catch { /* An order that already settled must still reach its confirmation page. */ }
  }
  function limit(p) {
    const variants=p.variants || [];
    if (!String(p.tags || '').split(',').some(t=>t.trim().toLowerCase()==='drop') && !variants.some(v=>v.is_drop_item))
      return p.dropLimit || 0;
    const bounds=variants.map(v=>Number(v.max_qty_per_customer)).filter(n=>Number.isInteger(n)&&n>0);
    return bounds.length ? Math.min(...bounds) : Number(document.querySelector('meta[name=drop-limit]')?.content || 2);
  }
  function allowed(p,cart,delta) {
    const cap=limit(p);
    if (!cap || delta<=0) return true;
    const used=cart.filter(i=>String(i.id)===String(p.id) || (i.handle && i.handle===p.handle))
      .reduce((sum,i)=>sum+Number(i.quantity),0);
    if (used+Number(delta)<=cap) return true;
    const msg='Limit of '+cap+' per bag for '+p.title+'.';
    if (window.AlleyRichApp?.showToast) window.AlleyRichApp.showToast(msg);
    else window.alert(msg);
    return false;
  }
  return {reference,purchased,retryClear,limit,allowed};
})();
