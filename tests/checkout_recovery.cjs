'use strict';
// Isolated matching, stock and recovery checks. No external database or network.
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {PGlite} = require('@electric-sql/pglite');
const otp = require('../lib/totp');

async function run(scenario) {
  const pg = new PGlite();
  const lab = await require('./checkout_lab.cjs').start();
  try {
    const {admin,customer,root,gateway,notify,paymentFor} = lab;
    const db = require(path.join(lab.folder,'lib/db.js'));
    const redis = require(path.join(lab.folder,'lib/redis.js'));
    await pg.exec(fs.readFileSync('init-db.sql','utf8'));
    for (const f of fs.readdirSync('migrations').filter(f=>f.endsWith('.up.sql')).sort())
      await pg.exec(fs.readFileSync('migrations/'+f,'utf8'));
    const query = target=>async (sql,args)=>{
      const result=await target.query(sql,args);
      return {...result,rowCount:result.affectedRows || result.rows.length};
    };
    db.isConfigured=true;
    process.env.ALLOW_JSON_FALLBACK='false';
    db.query=query(pg);
    db.runInTransaction=fn=>pg.transaction(tx=>fn({query:query(tx)}));
    const staff={'x-admin-key':admin};
    async function api(route,body,status=200,headers=staff,method=body?'POST':'GET') {
      const response=await fetch(root+'/api/'+route,{method,headers:{...headers,'Content-Type':'application/json'},
        body:body ? JSON.stringify(body) : undefined});
      const result=await response.json();
      assert.equal(response.status,status,route+' '+result.message);
      return result;
    }
    const add=async(title,variants)=>(await api('admin/products',{title,price:900,
      variants:variants.map(([title,inventory_quantity],i)=>({title,inventory_quantity,price:900+i*100}))},201)).product;
    const tee=await add('Field shirt',[['S',5],['M',7]]);
    const hat=await add('Cap',[['Default',5]]);
    const line=(p,i=0)=>({id:p.id,handle:p.handle,variantId:p.variants[i].id,size:p.variants[i].title,quantity:1});
    const stock=async(p,i=0)=>(await db.variants.getById(p.variants[i].id)).inventory_quantity;
    const online={items:[line(tee)],customer,paymentMethod:'Cashfree Online Payment'};
    const cod={items:[line(tee,1),line(hat)],customer,paymentMethod:'Cash on Delivery (COD)'};
    const place=(body,key=randomUUID(),status=201)=>api('checkout/create-order',body,status,{'Idempotency-Key':key});
    const orderPath=id=>'admin/orders/'+id;
    const edit=(id,body,status=200)=>api(orderPath(id),body,status,staff,'PUT');
    const remove=(id,status)=>api(orderPath(id),null,status,{...staff,
      'x-admin-totp':otp.generateTotp(process.env.ADMIN_2FA_SECRET)},'DELETE');
    process.env.ADMIN_2FA_SECRET=otp.generateBase32Secret();

    if (scenario) return await scenario({lab,db,api,place,edit,orderPath,staff,online,cod,stock,tee,hat,line});
    await api('admin/products',{title:'Tiny',price:0.001,stock:1},400);
    const key=randomUUID();
    const send=global.fetch;
    global.fetch=async (url,options)=>{
      const result=await send(url,options);
      if (String(url).endsWith('/pg/orders')) throw Error('Lost reply after provider acceptance');
      return result;
    };
    const first=(await place(online,key)).order;
    global.fetch=send;
    assert.equal(gateway.size,1);
    assert.equal(await stock(tee),4);
    const cache=redis.cacheGet;
    redis.cacheGet=async()=>null;
    const replay=(await place(online,key,200)).order;
    redis.cacheGet=cache;
    assert.equal(first.id,replay.id);
    assert.equal(first.paymentSessionId,replay.paymentSessionId);
    assert.equal(first.checkoutToken,replay.checkoutToken);
    await place({...online,paymentMethod:cod.paymentMethod},key,409);
    await place(online,randomUUID(),409);
    assert.equal(gateway.size,1);
    assert.equal((await notify(first.id)).status,200);
    for (const ref of ['extra1','extra2','extra1']) {
      const ack=await notify(first.id,{...paymentFor(first.id),cf_payment_id:ref});
      assert.equal(ack.status,200);
    }
    const paid=await db.orders.getById(first.id);
    assert.deepEqual(paid.paymentReviews.map(r=>r.reference),['extra1','extra2']);
    assert.equal((await db.payments.getByOrderId(first.id)).length,1);
    await api(orderPath(first.id)+'/delhivery-awb',{},409);
    assert.equal(await stock(tee),4);
    const late=(await place(online)).order;
    gateway.get(late.id).status='EXPIRED';
    await edit(late.id,{orderStatus:'Cancelled'});
    await notify(late.id);
    await remove(late.id,409);
    assert.ok((await db.orders.getById(late.id)).paymentReview);
    console.log('PASS gateway recovery, cache eviction, financial exceptions and stock');

    const manual={...cod,total:(await api('checkout/calculate',cod)).total};
    const headers={...staff,'Idempotency-Key':randomUUID()};
    const id=(await api('admin/orders',manual,201,headers)).order.id;
    assert.equal((await api('admin/orders',manual,200,headers)).order.id,id);
    assert.equal(await stock(hat),4);
    const convert=(original,status)=>api('admin/products/'+hat.id,{sizeChanges:[{
      title:'M',original,convertFrom:hat.variants[0].id,inventory_quantity:'5'
    }]},status,staff,'PUT');
    await convert(5,409);
    await convert(4,409);
    const book=status=>api(orderPath(id)+'/delhivery-awb',{},status);
    const cancel=status=>api(orderPath(id)+'/delhivery-cancel',{},status);
    async function failAwbSave(action) {
      const run=db.runInTransaction;
      db.runInTransaction=fn=>run(tx=>fn({query:(sql,args)=>{
        if (sql.includes('UPDATE orders SET awb=')) throw Error('Simulated failed commit');
        return tx.query(sql,args);
      }}));
      try { await action(502); } finally { db.runInTransaction=run; }
    }
    await failAwbSave(book);
    await edit(id,{orderStatus:'Cancelled'},409);
    assert.equal(await stock(hat),4);
    await book(200);
    await edit(id,{customer:{address:'Changed after dispatch'}},409);
    assert.equal(lab.shipments.length,1);
    await failAwbSave(cancel);
    await book(409);
    await cancel(200);
    await edit(id,{orderStatus:'Cancelled'});
    assert.equal(await stock(hat),5);
    await convert(5,200);
    process.env.ALLOW_JSON_FALLBACK='true';
    const deleteRow=db.orders.delete;
    db.orders.delete=async()=>{throw Error('Database unavailable');};
    await remove(id,503);
    db.orders.delete=deleteRow;
    // Reauthentication consumes its time step even on a rolled-back write.
    process.env.ADMIN_2FA_SECRET=otp.generateBase32Secret();
    assert.ok((await api('admin/orders')).orders.some(o=>o.id===id));
    await remove(id,200);
    assert.equal(await db.orders.getById(id),null);
    console.log('PASS manual order retry, conversion guards, carrier recovery and deletion');

    const blue=(await api('admin/collections',{title:'Coastal blue'},201)).collection;
    const red=(await api('admin/collections',{title:'Coral red'},201)).collection;
    await api('admin/collections/'+red.id,{handle:blue.handle},409,staff,'PUT');
    const discount=(await api('admin/discounts',{code:'TEST20',type:'percentage',value:20,
      usageLimit:4,perUserLimit:3},201)).discount;
    await api('admin/discounts/'+discount.id,{usageLimit:2,perUserLimit:2},200,staff,'PUT');
    const coupon=await db.coupons.get('TEST20');
    assert.equal(coupon.global_usage_limit,2);
    assert.equal(coupon.per_user_limit,2);
    const signup=await api('auth/signup',{...customer,email:'other@example.invalid',password:randomUUID()+'Zz1!'},201,{});
    const auth={Authorization:'Bearer '+signup.token};
    await api('auth/profile',{city:'Delhi',address:'One street',pincode:'110001'},200,auth,'PUT');
    await api('auth/profile',{city:'',address:'',pincode:''},200,auth,'PUT');
    const stale=[line(tee)];
    redis.getUserCart=async()=>stale;
    redis.setUserCart=async()=>false;
    await api('cart/sync',{cart:Array(51).fill(line(tee))},400,auth);
    await api('cart/sync',{cart:[]},200,auth);
    const me=(await api('auth/me',null,200,auth)).user;
    assert.equal(me.address,'');
    assert.equal(me.city,'');
    assert.deepEqual(me.cart,[]);
    assert.deepEqual((await api('cart',null,200,auth)).cart,[]);
    console.log('PASS collection collisions, coupon limits, explicit clears and stale bag cache');
  } finally {
    lab.close();
    await pg.close();
  }
}
module.exports=run;
if (require.main===module) run().catch(error=>{console.error(error);process.exitCode=1;});
