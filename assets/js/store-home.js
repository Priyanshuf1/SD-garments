(() => {
  const header = document.querySelector('#store-header');
  const syncHeader = () => header.classList.toggle('past-top', window.scrollY > 12);
  window.addEventListener('scroll', syncHeader, { passive: true });
  window.addEventListener('pageshow', syncHeader);
  syncHeader();
  const drawer = document.querySelector('#sidebar-menu');
  const trigger = document.querySelector('[aria-controls="sidebar-menu"]');
  const menu = document.querySelector('#departments');
  const links = menu.cloneNode(true);
  links.removeAttribute('id');
  drawer.querySelector('nav').append(links);
  trigger.onclick = () => { drawer.showModal(); trigger.setAttribute('aria-expanded','true'); };
  window.matchMedia('(min-width:1181px)').addEventListener('change', e => {
    if (e.matches && drawer.open) drawer.close();
  });
  drawer.onclose = () => trigger.setAttribute('aria-expanded','false');
  drawer.querySelector('button').onclick = () => drawer.close();
  drawer.onclick = event => { if (event.target === drawer) drawer.close(); };
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') menu.querySelectorAll('details').forEach(n => n.open = false);
  });
  document.addEventListener('click', event => {
    menu.querySelectorAll('details').forEach(n => { if (!n.contains(event.target)) n.open = false; });
  });
  const money = new Intl.NumberFormat('en-IN', {minimumFractionDigits:2,maximumFractionDigits:2});
  function element(tag, cls, text) {
    const el = document.createElement(tag);
    el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  function renderProduct(product) {
    const {handle,title} = product;
    const images = Array.isArray(product.images) ? product.images : [];
    const imageUrl = image => typeof image === 'string' ? image : image?.src;
    const item = element('article','product-card');
    item.setAttribute('handle',handle);
    const href = '/products/' + encodeURIComponent(handle);
    const figure = element('div','product-card__figure');
    const holder = element('a','product-card__media');
    holder.href = href;
    const fallback = '/assets/photo-pending.svg';
    const front = imageUrl(images[0]) || imageUrl(product.image) || fallback;
    const back = imageUrl(images[1]) || imageUrl(product.hoverImage);
    for (const src of new Set([front,back].filter(Boolean))) {
      const primary = src === front;
      const image = element('img','product-card__image product-card__image--'+(primary?'primary':'secondary'));
      image.alt = primary ? title : '';
      image.loading = 'lazy';
      image.decoding = 'async';
      image.onerror = () => { image.onerror=null; if(primary) image.src=fallback; else image.remove(); };
      image.src = src;
      holder.append(image);
    }
    figure.append(holder);
    const info = element('div','product-card__info');
    const row = element('div','product-card__title-row');
    const name = element('a','product-title',title);
    name.href = href;
    name.title = title;
    const add = element('button','product-card__quick-add-button','+');
    add.type = 'button';
    add.dataset.handle = handle;
    add.setAttribute('aria-label','Quick add '+title);
    row.append(name,add);
    info.append(row);
    const variant = product.variants?.[0];
    const price = Number(variant?.price ?? product.price);
    const original = Number(variant?.compare_at_price || product.compare_at_price);
    const discount = original > price;
    if (discount) {
      const was = element('div','product-card__compare-price');
      was.append(element('span','price-compare money','₹ '+money.format(original)));
      info.append(was);
    }
    const current = element('div',discount?'product-card__discount-tag':'product-card__regular-price');
    if (discount) current.append(element('span','zara-pct','-'+Math.round(100*(1-price/original))+'%'));
    current.append(element('span',discount?'zara-price price money':'price money','₹ '+money.format(price)));
    info.append(current);
    item.append(figure,info);
    return item;
  }
  function gallery(products) {
    const stage = document.querySelector('#gallery-stage');
    const sources = [...new Set(products.flatMap(p=>Array.isArray(p.images)?p.images:[]).map(i=>typeof i==='string'?i:i?.src).filter(src=>src && !src.includes('photo-pending')))].slice(0,16);
    if (sources.length < 2) { stage.parentElement.hidden = true; return; }
    const [prev,pause,next] = document.querySelectorAll('.gallery-nav button');
    let index=0, timer, visible=false, stopped=matchMedia('(prefers-reduced-motion: reduce)').matches;
    const cards = Array.from({length:7},()=>stage.appendChild(element('img','','')));
    cards.forEach(img=>img.alt='');
    function draw() {
      cards.forEach((img,i)=>{
        const d=i-3;
        img.style.transform='translateX(-50%) translateX('+d*101+'%) translateZ('+(-Math.abs(d)*70)+'px) rotateY('+(-d*12)+'deg)';
        img.style.opacity=1-Math.abs(d)*.3;
        const url=sources[(index+d+sources.length*2)%sources.length];
        if(img.src!==url) img.src=url;
      });
    }
    function move(step){
      index=(index+step+sources.length)%sources.length;
      if(step>0) cards.push(cards.shift()); else cards.unshift(cards.pop());
      const recycled=cards[step>0?6:0];
      recycled.style.transition='none';
      draw();
      recycled.getBoundingClientRect();
      recycled.style.transition='';
      schedule();
    }
    function schedule(){
      clearTimeout(timer);
      pause.textContent=stopped?'▷':'Ⅱ';
      pause.setAttribute('aria-label',stopped?'Play gallery':'Pause gallery');
      if(visible&&!stopped&&!document.hidden) timer=setTimeout(()=>move(1),3800);
    }
    prev.onclick=()=>move(-1);
    next.onclick=()=>move(1);
    pause.onclick=()=>{stopped=!stopped;schedule()};
    let start;
    stage.onpointerdown=e=>{start=e.clientX;stage.setPointerCapture(e.pointerId)};
    stage.ondragstart=()=>false;
    stage.onpointerup=e=>{if(Math.abs(e.clientX-start)>36) move(e.clientX<start?1:-1)};
    document.addEventListener('visibilitychange',schedule);
    new IntersectionObserver(([entry])=>{visible=entry.isIntersecting;if(visible)draw();schedule()}).observe(stage);
  }
  fetch('/api/published-reviews').then(r=>r.json()).then(({reviews})=>{
    for(const review of reviews.slice(0,3)){
      document.querySelector('#client-voices div').append(element('p','',review.productTitle+' · '+review.rating+'/5 — '+review.comment));
    }
  }).catch(()=>{ /* The reviews page remains accessible when offline. */ });
  async function populate() {
    const response = await fetch('/api/products');
    if (!response.ok) throw Error('Catalog unavailable');
    const {products} = await response.json();
    for (const section of document.querySelectorAll('[data-shelf]')) {
      const track = section.querySelector('.shelf-track');
      const ranks = new Map(track.dataset.order.split(' ').map((h,i)=>[h,i]));
      const selected = products.filter(p => p.homepage_section === section.dataset.shelf && p.handle);
      selected.reverse().sort((a,b)=>(ranks.get(a.handle) ?? -1)-(ranks.get(b.handle) ?? -1));
      track.replaceChildren(...selected.map(renderProduct));
      section.hidden = !selected.length;
      const [left,right] = section.querySelectorAll('[data-step]');
      function update() {
        left.disabled = track.scrollLeft <= 1;
        right.disabled = track.scrollLeft + track.clientWidth >= track.scrollWidth - 1;
      }
      for (const control of [left,right]) control.onclick = () => {
        const stride = track.children[1]?.offsetLeft - track.firstElementChild?.offsetLeft;
        track.scrollBy({left: Number(control.dataset.step)*(stride || track.clientWidth),behavior:'smooth'});
      };
      track.addEventListener('scroll',update,{passive:true});
      new ResizeObserver(update).observe(track);
      update();
    }
    gallery(products);
    window.WishlistEngine?.renderButtons();
    window.WishlistEngine?.decorateCards();
    window.dispatchEvent(new Event('resize'));
  }
  populate().catch(error => {
    console.warn(error);
    for (const track of document.querySelectorAll('.shelf-track:empty')) {
      const link = element('a','browse-all','Browse collection');
      link.href = '/collections/shop';
      track.replaceWith(link);
    }
  });
})();