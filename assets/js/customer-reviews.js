(() => {
  const form = document.getElementById('review-form');
  const message = form.querySelector('[role=status]');
  const fields = form.elements;
  const list = document.getElementById('published-reviews');
  fetch('/api/products?fields=id,title').then(r=>{if(!r.ok)throw Error('Catalog error');return r.json();}).then(({products})=>{
    for (const product of products) fields.productId.add(new Option(product.title, product.id));
    fields.productId.value = new URLSearchParams(location.search).get('productId') || '';
  }).catch(()=>{message.textContent='Could not load products. Please refresh.';});

  if (!window.AuthEngine?.getToken()) {
    const note = document.createElement('p');
    note.textContent = 'Sign in to your account before writing a review.';
    form.prepend(note);
  }
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    const button = form.querySelector('button');
    button.disabled = true;
    message.textContent = 'Submitting…';
    try {
      const token = window.AuthEngine?.getToken();
      const response = await fetch('/api/reviews',{
        method:'POST',
        headers:{'Content-Type':'application/json', ...(token ? {Authorization:'Bearer '+token} : {})},
        body:JSON.stringify({
          productId:fields.productId.value,rating:fields.rating.value,comment:fields.comment.value,
          photo:await readReviewPhoto(fields.photo.files[0])
        })
      });
      form.querySelector('a').hidden = response.status !== 401;
      const data = await response.json();
      if (!response.ok || !data.success) throw Error(data.message || 'Please try again.');
      message.textContent = 'Thank you. Your review is awaiting approval.';
      form.reset();
    } catch (err) {message.textContent = err.message;}
    finally {button.disabled = false;}
  });

  fetch('/api/published-reviews').then(r => r.json()).then(({reviews})=>{
    if (!reviews.length) list.textContent = 'There are no published reviews yet.';
    for (const review of reviews) {
      const entry = document.createElement('article');
      entry.id = 'review-'+review.id;
      const title = document.createElement('h2');
      title.textContent = review.productTitle + ' · ' + review.rating + ' / 5';
      const body = document.createElement('p');
      body.textContent = review.comment;
      entry.append(title, body);
      if (review.photo) {
        const photo = new Image();
        photo.alt = 'Customer photo of '+review.productTitle;
        photo.loading = 'lazy';
        photo.src = review.photo;
        entry.append(photo);
      }
      list.append(entry);
    }
    if (location.hash.startsWith('#review-')) document.getElementById(location.hash.slice(1))?.scrollIntoView();
  }).catch(()=>{ list.textContent = 'Reviews are temporarily unavailable.'; });
})();