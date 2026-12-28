// Both submission forms use the same size limit and strip camera metadata.
window.readReviewPhoto = async function (file) {
  if (!file) return undefined;
  if (!['image/jpeg','image/webp','image/png'].includes(file.type) || file.size > 12*1024*1024)
    throw Error('Choose a JPEG, PNG or WebP photo under 12 MB.');
  const src = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = src;
    await img.decode();
    const scale = Math.min(1, 1440 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1,Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1,Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(img,0,0,canvas.width,canvas.height);
    for (const quality of [0.9,0.8,0.68,0.55]) {
      const data = canvas.toDataURL('image/jpeg',quality);
      if (data.length <= 1400000 && data.startsWith('data:image/jpeg;base64,')) return data;
    }
    throw Error('Please choose a smaller photo.');
  } finally { URL.revokeObjectURL(src); }
};
