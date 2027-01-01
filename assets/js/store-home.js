(() => {
  const countdown = document.querySelector('.sale-countdown');
  if (countdown) {
    const clock = countdown.querySelector('time');
    const tick = () => {
      const remaining = Math.ceil((Number(countdown.dataset.end)-Date.now())/1000);
      if (!(remaining>0)) { countdown.remove(); return; }
      const hours = Math.floor(remaining/3600);
      clock.textContent = [hours,Math.floor(remaining/60)%60,remaining%60].map(n=>String(n).padStart(2,'0')).join(':');
      countdown.hidden = false;
      setTimeout(tick,1000);
    };
    tick();
  }
  const header = document.querySelector('#store-header');
  const syncHeader = () => header.classList.toggle('past-top', window.scrollY > 12);
  window.addEventListener('scroll', syncHeader, { passive: true });
  window.addEventListener('pageshow', syncHeader);
  syncHeader();
  const drawer = document.querySelector('#sidebar-menu');
  const trigger = document.querySelector('[aria-controls="sidebar-menu"]');
  const menu = document.querySelector('#departments');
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
  const supportsHover = window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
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
    const back = supportsHover ? (imageUrl(images[1]) || imageUrl(product.hoverImage)) : null;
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
    const variant = product.variants?.find(v=>v.available!==false && Number(v.inventory_quantity)>0) || product.variants?.[0];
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
  // Native lazy loading distances vary. On normal connections give the
  // viewer a head start once the hero has begun playing, even on long pages.
  const conserve = navigator.connection?.saveData || /2g/.test(navigator.connection?.effectiveType);
  const viewer = document.getElementById('sd-garments-iframe');
  if (viewer && !conserve) {
    const prepareStore = () => { viewer.loading = 'eager'; };
    const hero = document.getElementById('gallery-hero');
    if (hero?.paused) {
      hero.addEventListener('playing',prepareStore,{once:true});
      setTimeout(prepareStore,1200);
    } else prepareStore();
  }
  const CAMPAIGN_PHOTOS = [
    '/assets/videos/hero_mobile.jpg',
    '/assets/videos/lookbook1_mobile_poster.jpg',
    '/assets/videos/showcase2_poster.jpg',
    '/assets/videos/hero_desktop.jpg',
    '/assets/videos/lookbook1_desktop_poster.jpg',
    '/assets/footer-ruins.webp',
    '/assets/spline-phone-screen.jpg'
  ];
  function mountGalleryReel(section, stage, photos, altText) {
    stage.parentElement.hidden = false;
    const prepare = async () => {
      try {
        const {mountReel} = await import('/assets/js/review-fisheye.js?v=fast2');
        await mountReel(photos);
      } catch (error) {
        console.warn('WebGL reel unavailable',error);
        stage.replaceChildren();
        stage.classList.add('photo-list');
        for (const url of photos) {
          const image = new Image();
          image.src = url;
          image.alt = altText;
          stage.append(image);
        }
      }
    };
    // Creating a second GL context is expensive in Chrome, even without
    // drawing. Only initialize the reel as its section approaches.
    if (!('IntersectionObserver' in window)) {
      prepare();
      return;
    }
    const observer = new IntersectionObserver(entries => {
      const entry = entries[entries.length - 1];
      if (!entry.isIntersecting) return;
      observer.disconnect();
      if (entry.intersectionRatio > 0.1 || !window.requestIdleCallback) prepare();
      else requestIdleCallback(prepare,{timeout:400});
    }, {rootMargin:conserve ? '350px 0px' : '850px 0px'});
    observer.observe(stage);
  }
  async function loadReviews() {
    const section = document.querySelector('#client-voices');
    const stage = section.querySelector('#review-canvas-container');
    let reviews = [];
    try {
      const response = await fetch('/api/published-reviews');
      if (response.ok) reviews = (await response.json()).reviews || [];
    } catch (error) { console.warn('Review feed unavailable',error); }
    if (reviews.length) {
      const mean = reviews.reduce((sum,r)=>sum+r.rating,0)/reviews.length;
      section.querySelector('.review-hero-rating-summary').hidden = false;
      const stars = Math.round(mean);
      section.querySelector('.review-hero-stars').textContent = '★'.repeat(stars)+'☆'.repeat(5-stars);
      section.querySelector('.review-hero-score').textContent = mean.toFixed(1)+' / 5 · '+reviews.length+(reviews.length===1?' review':' reviews');
    }
    // Limit simultaneous textures on mobile. All approved photos remain on /reviews.
    const photos = reviews.filter(r=>r.photo).map(r=>r.photo).slice(0,24);
    if (photos.length) {
      stage.setAttribute('aria-label', 'Review photos. Swipe or use the arrow keys.');
      mountGalleryReel(section, stage, photos, 'Customer review photo');
    } else {
      stage.setAttribute('aria-label', 'Campaign photos. Swipe or use the arrow keys.');
      mountGalleryReel(section, stage, CAMPAIGN_PHOTOS, 'ALLEYRICH campaign photo');
    }
  }
  loadReviews().catch(error => console.warn('Review feed unavailable',error));
  async function populate() {
    const products = await (window.storefrontProducts ??= fetch('/api/products').then(async response => {
      if (!response.ok) throw Error('Catalog unavailable');
      const data = await response.json();
      const items = data.products ?? data;
      if (!Array.isArray(items)) throw Error('Invalid catalog');
      return items;
    }));
    // Read all shelf widths together. Changing a previous row's disabled
    // buttons before reading the next row forces a layout for every shelf.
    const shelves = [];
    const measure = new ResizeObserver(() => {
      const sizes = shelves.map(({track}) => [track.scrollLeft,Math.max(0,track.scrollWidth-track.clientWidth)]);
      shelves.forEach(({setLimits},i) => setLimits(...sizes[i]));
    });
    for (const section of document.querySelectorAll('[data-shelf]')) {
      const track = section.querySelector('.shelf-track');
      const ranks = new Map(track.dataset.order.split(' ').map((h,i)=>[h,i]));
      const selected = products.filter(p => p.homepage_section === section.dataset.shelf && p.handle);
      selected.reverse().sort((a,b)=>(ranks.get(a.handle) ?? -1)-(ranks.get(b.handle) ?? -1));
      track.replaceChildren(...selected.map(renderProduct));
      section.hidden = !selected.length;
      const [left,right] = section.querySelectorAll('[data-step]');
      let lastPosition = 0;
      function update(position) {
        const atStart = position <= 1;
        const atEnd = position >= lastPosition - 1;
        if (left.disabled !== atStart) left.disabled = atStart;
        if (right.disabled !== atEnd) right.disabled = atEnd;
      }
      for (const control of [left,right]) control.onclick = () => {
        const stride = track.children[1]?.offsetLeft - track.firstElementChild?.offsetLeft;
        track.scrollBy({left: Number(control.dataset.step)*(stride || track.clientWidth),behavior:'smooth'});
      };
      track.addEventListener('scroll',() => update(track.scrollLeft),{passive:true});
      shelves.push({track,setLimits(position,max) {
        lastPosition = max;
        update(position);
      }});
      measure.observe(track);
      if (track.firstElementChild) measure.observe(track.firstElementChild);
    }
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
