// Uses an ephemeral local store and never touches customer data.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'ar-reviews-'));
const data = path.join(folder,'data');
fs.mkdirSync(data);
for (const file of ['lib','server.js']) fs.cpSync(file,path.join(folder,file),{recursive:true});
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
    const photo = 'data:image/jpeg;base64,'+fs.readFileSync('assets/videos/hero_mobile.jpg').toString('base64');
    const payload = {productId:17,rating:4,comment:'Review test',status:'Approved',photo};
    const feed = '/api/published-reviews', dashboard = '/api/admin/reviews';
    const published = async()=> (await call(feed)).reviews;
    const {token} = await call('/api/auth/signup','POST',{email:'review@example.test',name:'Test User',phone:'9876543210',password:randomUUID()+'X1!'},null,201);
    await call('/api/reviews','POST',payload,null,401);
    await call('/api/reviews','POST',{...payload,photo:'invalid'},token,400);
    const pending = await call('/api/reviews','POST',payload,token,201);
    assert.equal(pending.status,'Pending');
    assert.equal((await published()).length,0);
    const [review] = (await call(dashboard,'GET',null,admin)).reviews;
    const item = dashboard+'/'+review.id;
    const url = feed+'/'+review.photoKey;
    await call(url,'GET',null,null,404);
    assert.ok((await call(dashboard+'/photo/'+review.photoKey,'GET',null,admin)).length>1000);
    await call(item,'PUT',{status:'Approved'},admin);
    const [visible] = await published();
    assert.equal(visible.photo,url);
    assert.equal(visible.customerId,undefined);
    assert.equal((await call(feed+'?productId=18')).reviews.length,0);
    assert.ok((await call(url)).length>1000);
    await call(item,'PUT',{status:'Pending'},admin);
    await call(url,'GET',null,null,404);
    console.log('PASS customer submission, private moderation, approval, product filtering and unpublishing');
    const created = (await call(dashboard,'POST',payload,admin,201)).review;
    const adminItem = dashboard+'/'+created.id;
    assert.equal((await published()).length,1);
    await call(adminItem,'PUT',{photo},admin);
    await call(feed+'/'+created.photoKey,'GET',null,null,404);
    await call(adminItem,'PUT',{photo:null},admin);
    assert.equal((await published())[0].photo,null);
    await call(adminItem,'DELETE',null,admin);
    await call(item,'DELETE',null,admin);
    assert.deepEqual(fs.readdirSync(path.join(data,'review-photos')),[]);
    assert.deepEqual(await published(),[]);
    console.log('PASS admin creation, photo replacement, removal, deletion and cleanup');
  } catch (err) {
    console.error(err);
    process.exitCode=1;
  } finally {
    server.close();
    server.closeAllConnections();
    fs.rmSync(folder,{recursive:true,force:true});
  }
});
