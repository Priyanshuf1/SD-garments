// Uses an ephemeral local store and never touches customer data.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'ar-catalog-'));
const data = path.join(folder,'data');
fs.mkdirSync(data);
fs.mkdirSync(path.join(folder,'assets','js'),{recursive:true});
for (const file of ['lib','server.js','index.html','collections.html','assets/js/catalog-match.js']) fs.cpSync(file,path.join(folder,file),{recursive:true});
fs.writeFileSync(path.join(data,'products.json'),JSON.stringify({products:[{id:17,title:'Test item',handle:'item',variants:[]}]}));
fs.writeFileSync(path.join(data,'reviews.json'),'[]');
for (const key of Object.keys(process.env)) {
  if (/SUPABASE|REDIS|DATABASE|RDS_|^PG|BREVO|SMTP|RESEND|TWILIO|CASHFREE|RAZORPAY|ADMIN_|SECRET/.test(key)) delete process.env[key];
}
const admin = randomUUID();
Object.assign(process.env,{NODE_PATH:path.resolve('node_modules'),NODE_ENV:'test',ALLOW_JSON_FALLBACK:'true',
  ADMIN_SECRET_KEY:admin,AUTH_SESSION_SECRET:randomUUID()});
require('module').Module._initPaths();
const server = require(path.join(folder,'server.js')).server;
server.listen(0,'127.0.0.1',async()=>{
  try {
    const root = 'http://127.0.0.1:'+server.address().port;
    async function call(url,method='GET',body,token,expected=200) {
      const headers = {'Content-Type':'application/json'};
      if (token) headers.Authorization = 'Bearer '+token;
      const res = await fetch(root+url,{method,headers,body:body ? JSON.stringify(body) : undefined});
      assert.equal(res.status,expected,method+' '+url+' got '+res.status+' expected '+expected);
      if (expected>=400) return;
      if (res.headers.get('content-type')==='image/jpeg') return Buffer.from(await res.arrayBuffer());
      return res.json();
    }
    const {aggregateMarketingRecipients}=require('../lib/whatsapp');
    const optOut={status:'Unsubscribed',email:'old@example.invalid',phone:'9876543210'};
    const recipients=aggregateMarketingRecipients([optOut],[{...optOut,email_consent:true,whatsapp_consent:true}]);
    assert.equal(recipients.totalEmails+recipients.totalPhones,0);
    const match = require('../assets/js/catalog-match');
    assert.equal(match({title:'Formal Oxford shirt',department:"Men's Wear",category:'Top Wear'},'formal-pants'),false);
    assert.equal(match({title:'Girls wide jeans',department:'Kids Wear'},'baggy-fit-jeans'),false);
    assert.equal(match({tags:['Holiday Edit']},'holiday-edit'),true);
    const email = 'sample@example.invalid';
    const contact = {email,phone:'9876543210',whatsapp_consent:true};
    await call('/api/newsletter','POST',{email,phone:'123'},null,400);
    await call('/api/newsletter','POST',contact,null,201);
    assert.equal((await call('/api/newsletter','POST',contact)).alreadySubscribed,true);
    const audience=async()=>(await call('/api/admin/subscribers','GET',null,admin)).subscribers;
    const subs=await audience();
    assert.equal(subs.length,1);
    assert.equal(subs[0].phone,'919876543210');
    assert.equal(subs[0].whatsapp_consent,true);
    await call('/api/admin/subscribers/'+subs[0].id,'DELETE',null,admin);
    assert.equal((await audience()).length,0);
    const customerPath='/api/admin/customers';
    await call(customerPath,'POST',{name:'Customer'},admin,400);
    const user=(await call(customerPath,'POST',{email,name:'Customer'},admin,201)).customer;
    assert.equal(user.phone,'');
    assert.equal(user.city,'');
    await call(customerPath,'POST',{name:'Duplicate',email:email.toUpperCase()},admin,409);
    await call(customerPath+'/'+user.id,'DELETE',null,admin);
    assert.equal((await call(customerPath,'GET',null,admin)).customers.length,0);
    console.log('PASS subscriber consent, duplicate signup, removal and customer directory');
    const base = '/api/admin/products';
    await call(base,'POST',{title:'Test',variants:[{title:'XL'},{title:'xl'}]},admin,400);
    const single = (await call(base,'POST',{title:'Single',price:900,stock:4},admin,201)).product;
    await call(base+'/'+single.id,'PUT',{originalStock:4,stock:3},admin);
    await call(base+'/'+single.id,'PUT',{originalStock:4,stock:2},admin,409);
    const coupon = {code:'SAVE',type:'percentage',value:20};
    await call('/api/admin/discounts','POST',{...coupon,value:101},admin,400);
    await call('/api/admin/discounts','POST',coupon,admin,201);
    await call('/api/admin/discounts','POST',{...coupon,code:' save '},admin,409);
    await call('/api/admin/settings','POST',{shippingThreshold:-1},admin,400);
    await call('/api/admin/settings','POST',{shippingThreshold:1000},admin);
    assert.equal((await call('/api/admin/settings','GET',null,admin)).settings.shippingThreshold,1000);
    const quote = () => call('/api/checkout/calculate','POST',{items:[{
      id:single.id,handle:single.handle,variantId:single.variants[0].id,quantity:1
    }]});
    assert.ok((await quote()).shipping > 0);
    const free = (await call('/api/admin/discounts','POST',{code:'SHIP',type:'shipping',minOrderValue:0},admin,201)).discount;
    const applyShipping = () => call('/api/checkout/calculate','POST',{code:'SHIP',items:[{id:single.id,variantId:single.variants[0].id,quantity:1}]});
    assert.equal((await applyShipping()).shipping,0);
    const route = '/api/admin/discounts/'+free.id;
    await call(route,'PUT',{minOrderValue:-1},admin,400);
    await call(route,'PUT',{isActive:false},admin);
    assert.ok((await applyShipping()).shipping>0);
    await call(route,'DELETE',null,admin);
    assert.equal((await applyShipping()).coupon,null);
    await call('/api/admin/settings','POST',{supportPhone:'9876543210',instagram:'@example_shop'},admin);
    const support = await fetch(root+'/contact/whatsapp',{redirect:'manual'});
    assert.equal(support.headers.get('location'),'https://wa.me/919876543210');
    assert.ok((await (await fetch(root+'/')).text()).includes('instagram.com/example_shop'));
    console.log('PASS free shipping lifecycle, storefront support and social destinations');
    const home = async () => (await fetch(root+'/')).text();
    assert.match(await home(),/name="shipping-threshold" content="1000"/);
    await call('/api/admin/settings','POST',{shippingThreshold:900,announcements:['New & limited']},admin);
    assert.equal((await quote()).shipping,0);
    const refreshed = await home();
    assert.match(refreshed,/name="shipping-threshold" content="900"/);
    assert.ok(refreshed.includes('New &amp; limited'));
    const drops = '/api/admin/collections';
    await call(drops,'POST',{title:'Studio Edit',handle:'studio-edit'},admin,201);
    await call(drops,'POST',{title:'Studio Edit',handle:'studio-edit'},admin,409);
    await call(base+'/'+single.id,'PUT',{tags:'studio-edit',homepage_section:'new_arrivals'},admin);
    for (const url of [drops,'/api/collections']) {
      const list = (await call(url,'GET',null,admin)).collections;
      assert.equal(list.find(c=>c.handle==='studio-edit').products_count,1);
    }
    assert.equal((await call('/api/products?collection=studio-edit')).products[0].homepage_section,'new_arrivals');
    console.log('PASS admin to storefront shipping, announcements, placement and collection counts');
    // Reused display names must never redirect a saved order to another product.
    const duplicate = (await call(base,'POST',{title:single.title,handle:'second-style',price:2000,stock:5},admin,201)).product;
    const checkItem = (item,status=200) => call('/api/checkout/calculate','POST',{items:[{quantity:1,...item}]},null,status);
    const original = await checkItem({id:single.id,handle:single.handle,title:single.title,variantId:single.variants[0].id});
    assert.equal(original.subtotal,900);
    await checkItem({title:single.title},409);
    await checkItem({id:single.id,handle:duplicate.handle},409);
    await checkItem({id:'retired',title:single.title},400);
    assert.equal((await checkItem({handle:duplicate.handle})).subtotal,2000);
    console.log('PASS duplicate product names, conflicting references and retired bag lines');
    const {product} = await call(base,'POST',{
      title:'Party jumpsuit',category:'New Born',price:800,
      images:[{src:'/front.jpg'},{src:'/back.jpg'}],
      variants:[{title:'0-3 months',inventory_quantity:2},{title:'3-6 months',inventory_quantity:0}]
    },admin,201);
    assert.equal(product.department,'Kids Wear');
    const category = '/api/products?collection=baby-jumpsuits';
    assert.equal((await call(category)).products.length,1);
    const item = base+'/'+product.id;
    const change = {id:product.variants[0].id,title:'0-3 months',original:2,inventory_quantity:1};
    const {product:updated} = await call(item,'PUT',{
      sizeChanges:[change],body_html:'Details',fit:'Relaxed',sub_category:'Jumpsuits',images:[]
    },admin);
    assert.equal(updated.variants[0].inventory_quantity,1);
    assert.equal(updated.variants[1].inventory_quantity,0);
    assert.equal(updated.images.length,0);
    assert.ok(!updated.image && !updated.hoverImage);
    await call(item,'PUT',{sizeChanges:[change]},admin,409);
    const saved = (await call(category)).products[0];
    assert.equal(saved.fit,'Relaxed');
    assert.equal(saved.sub_category,'Jumpsuits');
    assert.equal(saved.body_html,'Details');
    assert.ok(!JSON.stringify(saved).includes('/front.jpg'));
    console.log('PASS create, department, collection, stock conflict, description and gallery removal');
  } catch (err) {
    console.error(err);
    process.exitCode=1;
  } finally {
    server.close();
    server.closeAllConnections();
    fs.rmSync(folder,{recursive:true,force:true});
  }
});
