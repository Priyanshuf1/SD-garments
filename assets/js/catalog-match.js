'use strict';
function matchesCategory(product, targetCat) {
  if (!targetCat || targetCat === 'all' || targetCat === 'shop') return true;
  const handle = targetCat.toLowerCase();
  let pDept = (product.department || '').toLowerCase();
  const pCat = (product.category || '').toLowerCase();
  const pSub = (product.sub_category || '').toLowerCase();
  const pFit = (product.fit || '').toLowerCase();
  const pTags = (Array.isArray(product.tags) ? product.tags : (product.tags || '').split(','))
                  .map(t => t.trim().toLowerCase());
  const pTitle = (product.title || '').toLowerCase();
  const pType = (product.product_type || '').toLowerCase();

  // Intelligent auto-derivation if department was not set (e.g. manual admin products)
  if (!pDept) {
    const combo = (pCat + ' ' + pType + ' ' + pTitle + ' ' + pTags.join(' ')).toLowerCase();
    if (combo.includes('boy') || combo.includes('girl') || combo.includes('baby') || combo.includes('kid') || combo.includes('infant') || combo.includes('romper') || combo.includes('frock')) {
      pDept = 'kids';
    } else if (combo.includes('party') || combo.includes('jodhpuri') || combo.includes('blazer') || combo.includes('indo-western') || combo.includes('suit') || combo.includes('sherwani') || combo.includes('koti')) {
      pDept = 'party';
    } else if (combo.includes('accessory') || combo.includes('accessories') || combo.includes('belt') || combo.includes('wallet') || combo.includes('sunglass')) {
      pDept = 'accessories';
    } else {
      // Default domain is Men's Streetwear
      pDept = 'men';
    }
  }

  // New Arrivals
  if (handle === 'new-arrivals' || handle === 'newarrivals') {
    return product.homepage_section === 'new_arrivals' || pTags.includes('new arrival') || pTags.includes('new arrivals') || pTags.includes('new-arrival') || pTags.includes('new in');
  }
  // Accessories
  if (handle === 'accessories') {
    return pDept === 'accessories' || pCat === 'accessories' || pTags.includes('accessories') || pType.includes('jewelry') || pType.includes('bag') || pType.includes('sunglass');
  }
  // Basics
  if (handle === 'basics-alleyrich' || handle === 'basics') {
    return product.homepage_section === 'alleyrich_basics' || pTags.includes('basic') || pTags.includes('basics');
  }
  // Clearance
  if (handle === 'clearance' || handle === 'clearance-sale') {
    const rawPr = Number(product.variants?.[0]?.price || product.price || 0);
    const rawComp = product.variants?.[0]?.compare_at_price ? Number(product.variants[0].compare_at_price) : (product.compare_at_price ? Number(product.compare_at_price) : 0);
    return (rawComp > rawPr && rawComp > 0) || pTags.includes('clearance') || pTags.includes('sale');
  }

  // --- Department 1: Men's Wear ---
  if (handle === 'mens-wear') {
    return pDept.includes("men");
  }
  if (handle === 'mens-bottom-wear' || handle === 'bottoms') {
    return pDept.includes("men") && (
      pCat.includes("bottom") || pSub.includes("jean") || pSub.includes("pant") || pSub.includes("lower") || pSub.includes("cargo") || pSub.includes("trouser") ||
      pTitle.includes("jean") || pTitle.includes("cargo") || pTitle.includes("pant") || pTitle.includes("trouser") || pTitle.includes("lower") ||
      pTags.some(t => t.includes('bottom') || t.includes('jean') || t.includes('cargo') || t.includes('pant') || t.includes('trouser'))
    );
  }
  if (handle === 'mens-top-wear' || handle === 'tops') {
    return pDept.includes("men") && (
      pCat.includes("top") || pSub.includes("shirt") || pSub.includes("hoodie") || pSub.includes("jacket") || pSub.includes("sweater") || pSub.includes("t-shirt") ||
      pTitle.includes("shirt") || pTitle.includes("tee") || pTitle.includes("t-shirt") || pTitle.includes("hoodie") || pTitle.includes("jacket") || pTitle.includes("sweater") ||
      pType.includes("shirt") || pType.includes("top") || pTags.some(t => t.includes('shirt') || t.includes('tee') || t.includes('top'))
    );
  }
  if (handle === 'mens-coord-sets') {
    return pDept.includes("men") && (pCat.includes("co-ord") || pSub.includes("co-ord") || pTags.includes("co-ord") || pTitle.includes("co-ord") || pTitle.includes("set"));
  }

  if (['straight-fit-jeans','baggy-fit-jeans','narrow-fit-jeans','shirts','shirt'].includes(handle) && !/^men\b/.test(pDept)) return false;

  // Bottom Wear Subcategories & Fits
  if (handle === 'mens-jeans' || handle === 'jeans') {
    return pDept.includes("men") && (pSub.includes("jean") || pTags.includes("jeans") || pTitle.includes("jean") || pFit.includes("jean"));
  }
  if (handle === 'straight-fit-jeans') {
    return (pFit.includes("straight") || pTitle.includes("straight") || pTags.includes("straight-fit-jeans")) && (pSub.includes("jean") || pTitle.includes("jean") || pTags.includes("jeans"));
  }
  if (handle === 'baggy-fit-jeans') {
    return (pFit.includes("baggy") || pTitle.includes("baggy") || pTags.includes("baggy-fit-jeans") || pTitle.includes("balloon") || pTitle.includes("wide")) && (pSub.includes("jean") || pTitle.includes("jean") || pTags.includes("jeans"));
  }
  if (handle === 'narrow-fit-jeans') {
    return (pFit.includes("narrow") || pTitle.includes("narrow") || pTags.includes("narrow-fit-jeans") || pTitle.includes("slim") || pFit.includes("slim")) && (pSub.includes("jean") || pTitle.includes("jean") || pTags.includes("jeans"));
  }
  if (handle === 'cargo-joggers') {
    return pDept.includes("men") && (pSub.includes("cargo") || pSub.includes("jogger") || pTitle.includes("cargo") || pTitle.includes("jogger") || pTags.includes("cargo-joggers"));
  }
  if (handle === 'formal-pants') {
    return pDept.includes("men") && (pTags.includes('formal-pants') || (/formal/.test(pSub+' '+pTitle) && /bottom|pant|trouser/.test(pCat+' '+pTitle+' '+pSub)));
  }
  if (handle === 'trousers') {
    return pDept.includes("men") && (pSub.includes("trouser") || pTitle.includes("trouser") || pTags.includes("trousers"));
  }
  if (handle === 'lowers') {
    return pDept.includes("men") && (pSub.includes("lower") || pTitle.includes("lower") || pTitle.includes("sweatpant") || pTags.includes("lowers"));
  }

  // Top Wear Subcategories (Accurate Shirt matching - excludes T-shirts, Tees, Sweatshirts)
  if (handle === 'shirts' || handle === 'shirt') {
    const combo = (pTitle + ' ' + pCat + ' ' + pSub + ' ' + pType + ' ' + pTags.join(' ')).toLowerCase();
    const isTeeOrSweat = combo.includes('t-shirt') || combo.includes('tshirt') || /\btees?\b/.test(combo) || combo.includes('sweatshirt') || combo.includes('hoodie') || combo.includes('vest') || combo.includes('tank');
    if (isTeeOrSweat) return false;
    return combo.includes('shirt');
  }
  if (handle === 't-shirts' || handle === 'tshirts') {
    return pDept.includes("men") && (pSub.includes("t-shirt") || pTitle.includes("t-shirt") || pTitle.includes("tshirt") || pTitle.includes("tee") || pTags.includes("t-shirts"));
  }
  if (handle === 'hoodies') {
    return pDept.includes("men") && (pSub.includes("hoodie") || pTitle.includes("hoodie") || pTags.includes("hoodies"));
  }
  if (handle === 'sweatshirts') {
    return pDept.includes("men") && (pSub.includes("sweatshirt") || pTitle.includes("sweatshirt") || pTags.includes("sweatshirts"));
  }
  if (handle === 'sweaters') {
    return pDept.includes("men") && (pSub.includes("sweater") || pTitle.includes("sweater") || pTags.includes("sweaters"));
  }
  if (handle === 'jackets') {
    return pDept.includes("men") && (pSub.includes("jacket") && !pSub.includes("half") || pTitle.includes("jacket") && !pTitle.includes("half") || pTags.includes("jackets"));
  }
  if (handle === 'half-jackets' || handle === 'vests') {
    return pDept.includes("men") && (pSub.includes("half jacket") || pTitle.includes("half jacket") || pTags.includes("half-jackets") || pTitle.includes("vest") || pType.includes("vest"));
  }
  if (handle === 'short-kurtas') {
    return pDept.includes("men") && (pSub.includes("short kurta") || pTitle.includes("short kurta") || pTags.includes("short-kurtas"));
  }

  // --- Department 2: Party Wear ---
  if (handle === 'party-wear') {
    return pDept.includes("party") || pCat.includes("party") || pTags.includes("party-wear");
  }
  if (handle === 'jodhpuri-suits') {
    return pDept.includes("party") && (pCat.includes("jodhpuri") || pSub.includes("jodhpuri") || pTitle.includes("jodhpuri"));
  }
  if (handle === 'blazers') {
    return pDept.includes("party") && (pCat.includes("blazer") || pSub.includes("blazer") || pTitle.includes("blazer"));
  }
  if (handle === 'three-piece-suits') {
    return pDept.includes("party") && (pCat.includes("three-piece") || pSub.includes("three-piece") || pTitle.includes("three-piece") || pTitle.includes("3-piece"));
  }
  if (handle === 'indo-western') {
    return pDept.includes("party") && (pCat.includes("indo") || pSub.includes("indo") || pTitle.includes("indo"));
  }
  if (handle === 'koti-kurta-sets') {
    return pDept.includes("party") && (pCat.includes("koti") || pSub.includes("koti") || pTitle.includes("koti"));
  }
  if (handle === 'long-kurtas') {
    return pDept.includes("party") && (pCat.includes("long kurta") || pSub.includes("long kurta") || pTitle.includes("long kurta"));
  }
  if (handle === 'nehru-jackets') {
    return pDept.includes("party") && (pCat.includes("nehru") || pSub.includes("nehru") || pTitle.includes("nehru"));
  }

  // --- Department 3: Kids Wear ---
  if (handle === 'kids-wear') {
    return pDept.includes("kid") || pCat.includes("kid") || pCat.includes("baby") || pTags.includes("kids-wear");
  }
  // Boys' Clothing
  if (handle === 'boys-clothing') {
    return pCat.includes("boys") || pTitle.includes("boy");
  }
  if (handle === 'boys-casual-wear') {
    return (pCat.includes("boys") || pTitle.includes("boy")) && (pSub.includes("casual") || pTags.includes("casual-wear") || (!pSub.includes("ethnic") && !pTitle.includes("kurta") && !pTitle.includes("suit")));
  }
  if (handle === 'boys-t-shirts') {
    return (pCat.includes("boys") || pTitle.includes("boy")) && (pFit.includes("t-shirt") || pTitle.includes("tee") || pTitle.includes("t-shirt"));
  }
  if (handle === 'boys-shirts') {
    return (pCat.includes("boys") || pTitle.includes("boy")) && (pFit.includes("shirt") && !pFit.includes("t-shirt") || pTitle.includes("shirt") && !pTitle.includes("t-shirt"));
  }
  if (handle === 'boys-jeans') {
    return (pCat.includes("boys") || pTitle.includes("boy")) && (pFit.includes("jean") || pTitle.includes("jean"));
  }
  if (handle === 'boys-cargo-joggers') {
    return (pCat.includes("boys") || pTitle.includes("boy")) && (pFit.includes("cargo") || pFit.includes("jogger") || pTitle.includes("cargo") || pTitle.includes("jogger"));
  }
  if (handle === 'boys-lowers') {
    return (pCat.includes("boys") || pTitle.includes("boy")) && (pFit.includes("lower") || pTitle.includes("lower") || pTitle.includes("pant"));
  }
  if (handle === 'boys-coord-sets') {
    return (pCat.includes("boys") || pTitle.includes("boy")) && (pFit.includes("co-ord") || pTitle.includes("co-ord") || pTitle.includes("set"));
  }
  if (handle === 'boys-night-suits') {
    return (pCat.includes("boys") || pTitle.includes("boy")) && (pFit.includes("night") || pTitle.includes("night") || pTitle.includes("pajama"));
  }
  if (handle === 'boys-ethnic-wear') {
    return (pCat.includes("boys") || pTitle.includes("boy")) && (pSub.includes("ethnic") || pTitle.includes("kurta") || pTitle.includes("suit") || pTitle.includes("indo"));
  }
  if (handle === 'boys-kurta-pajama') {
    return (pCat.includes("boys") || pTitle.includes("boy")) && (pFit.includes("kurta") || pTitle.includes("kurta"));
  }
  if (handle === 'boys-indo-western') {
    return (pCat.includes("boys") || pTitle.includes("boy")) && (pFit.includes("indo") || pTitle.includes("indo"));
  }
  if (handle === 'boys-jodhpuri') {
    return (pCat.includes("boys") || pTitle.includes("boy")) && (pFit.includes("jodhpuri") || pTitle.includes("jodhpuri"));
  }
  if (handle === 'boys-three-piece-suits') {
    return (pCat.includes("boys") || pTitle.includes("boy")) && (pFit.includes("three-piece") || pTitle.includes("three-piece") || pTitle.includes("suit"));
  }

  // Girls' Clothing
  if (handle === 'girls-clothing') {
    return pCat.includes("girls") || pTitle.includes("girl");
  }
  if (handle === 'girls-casual-wear') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pSub.includes("casual") || pTags.includes("casual-wear") || pTitle.includes("tee") || pTitle.includes("top") || pTitle.includes("jean") || pTitle.includes("midi"));
  }
  if (handle === 'girls-jeans') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pFit.includes("jean") || pTitle.includes("jean"));
  }
  if (handle === 'girls-tops-tshirts') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pFit.includes("top") || pFit.includes("t-shirt") || pTitle.includes("tee") || pTitle.includes("top"));
  }
  if (handle === 'girls-coord-sets') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pFit.includes("co-ord") || pTitle.includes("co-ord") || pTitle.includes("set"));
  }
  if (handle === 'girls-jumpsuits') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pFit.includes("jumpsuit") || pTitle.includes("jumpsuit"));
  }
  if (handle === 'girls-midi-dresses') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pFit.includes("midi") || pTitle.includes("midi"));
  }
  if (handle === 'girls-party-wear') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pSub.includes("party") || pTitle.includes("frock") || pTitle.includes("gown") || pTitle.includes("lehenga") || pTitle.includes("dress"));
  }
  if (handle === 'girls-frocks') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pFit.includes("frock") || pTitle.includes("frock"));
  }
  if (handle === 'girls-gowns') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pFit.includes("gown") || pTitle.includes("gown"));
  }
  if (handle === 'girls-lehenga-sets') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pFit.includes("lehenga") || pTitle.includes("lehenga"));
  }
  if (handle === 'girls-dresses') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pFit.includes("dress") || pTitle.includes("dress"));
  }
  if (handle === 'girls-winter-wear') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pSub.includes("winter") || pTitle.includes("sweater") || pTitle.includes("jacket") || pTitle.includes("hoodie") || pTitle.includes("sweatshirt"));
  }
  if (handle === 'girls-sweaters') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pFit.includes("sweater") || pTitle.includes("sweater"));
  }
  if (handle === 'girls-jackets') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pFit.includes("jacket") || pTitle.includes("jacket"));
  }
  if (handle === 'girls-hoodies') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pFit.includes("hoodie") || pTitle.includes("hoodie"));
  }
  if (handle === 'girls-sweatshirts') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pFit.includes("sweatshirt") || pTitle.includes("sweatshirt"));
  }
  if (handle === 'girls-winter-coord-sets') {
    return (pCat.includes("girls") || pTitle.includes("girl")) && (pFit.includes("winter co-ord") || (pTitle.includes("winter") && pTitle.includes("co-ord")));
  }

  // New Born
  if (handle === 'baby-clothing' || handle === 'babytee') {
    return pCat.includes("new born") || pCat.includes("baby") || pDept.includes("baby");
  }
  if (handle === 'baby-rompers') {
    return (pCat.includes("new born") || pCat.includes("baby") || pDept.includes("baby")) && (pSub.includes("romper") || pTitle.includes("romper") || pFit.includes("romper"));
  }
  if (handle === 'baby-jumpsuits') {
    return (pCat.includes("new born") || pCat.includes("baby") || pDept.includes("baby")) && (pSub.includes("jumpsuit") || pTitle.includes("jumpsuit") || pFit.includes("jumpsuit"));
  }
  if (handle === 'newborn-baby-clothes') {
    return (pCat.includes("new born") || pCat.includes("baby") || pDept.includes("baby")) && (pSub.includes("newborn") || pTitle.includes("newborn") || pFit.includes("newborn"));
  }
  if (handle === 'baby-clothing-sets') {
    return (pCat.includes("new born") || pCat.includes("baby") || pDept.includes("baby")) && (pSub.includes("set") || pTitle.includes("set") || pFit.includes("set"));
  }
  if (handle === 'baby-coord-sets') {
    return (pCat.includes("new born") || pCat.includes("baby") || pDept.includes("baby")) && (pSub.includes("co-ord") || pTitle.includes("co-ord") || pFit.includes("co-ord"));
  }
  if (handle === 'baby-frocks') {
    return (pCat.includes("new born") || pCat.includes("baby") || pDept.includes("baby")) && (pSub.includes("frock") || pTitle.includes("frock") || pFit.includes("frock"));
  }
  if (handle === 'baby-dresses') {
    return (pCat.includes("new born") || pCat.includes("baby") || pDept.includes("baby")) && (pSub.includes("dress") || pTitle.includes("dress") || pFit.includes("dress"));
  }

  // Fallback fuzzy match
  return pTags.some(t=>t.replace(/[^a-z0-9]+/g,'-')===handle) || pTitle.includes(handle) || pCat.includes(handle) || pSub.includes(handle);
}
matchesCategory.labels = {
  "all": "ALL PRODUCTS",
  "shop": "ALL COLLECTIONS",
  "wishlist": "MY SAVED WISHLIST",
  "new-arrivals": "NEW ARRIVALS",
  "mens-wear": "MEN'S WEAR",
  "mens-bottom-wear": "MEN'S BOTTOM WEAR",
  "mens-jeans": "JEANS",
  "straight-fit-jeans": "STRAIGHT FIT JEANS",
  "baggy-fit-jeans": "BAGGY FIT JEANS",
  "narrow-fit-jeans": "NARROW FIT JEANS",
  "cargo-joggers": "CARGO / JOGGER PANTS",
  "formal-pants": "FORMAL PANTS",
  "trousers": "TROUSERS",
  "lowers": "LOWERS",
  "mens-top-wear": "MEN'S TOP WEAR",
  "shirts": "SHIRTS",
  "t-shirts": "T-SHIRTS",
  "hoodies": "HOODIES",
  "sweatshirts": "SWEATSHIRTS",
  "sweaters": "SWEATERS",
  "jackets": "JACKETS",
  "half-jackets": "HALF JACKETS",
  "short-kurtas": "SHORT KURTAS",
  "mens-coord-sets": "CO-ORD SETS",
  "party-wear": "PARTY WEAR",
  "jodhpuri-suits": "JODHPURI SUITS",
  "blazers": "BLAZERS",
  "three-piece-suits": "THREE-PIECE SUITS",
  "indo-western": "INDO-WESTERN WEAR",
  "koti-kurta-sets": "KOTI-KURTA SETS",
  "long-kurtas": "LONG KURTAS",
  "nehru-jackets": "NEHRU JACKETS",
  "kids-wear": "KIDS WEAR",
  "boys-clothing": "BOYS' CLOTHING",
  "boys-casual-wear": "BOYS' CASUAL WEAR",
  "boys-t-shirts": "BOYS' T-SHIRTS",
  "boys-shirts": "BOYS' SHIRTS",
  "boys-jeans": "BOYS' JEANS",
  "boys-cargo-joggers": "BOYS' CARGO PANTS / JOGGERS",
  "boys-lowers": "BOYS' LOWERS",
  "boys-coord-sets": "BOYS' CO-ORD SETS",
  "boys-night-suits": "BOYS' NIGHT SUITS",
  "boys-ethnic-wear": "BOYS' ETHNIC WEAR",
  "boys-kurta-pajama": "BOYS' KURTA PAJAMA SETS",
  "boys-indo-western": "BOYS' INDO-WESTERN SETS",
  "boys-jodhpuri": "BOYS' JODHPURI SETS",
  "boys-three-piece-suits": "BOYS' THREE-PIECE SUITS",
  "girls-clothing": "GIRLS' CLOTHING",
  "girls-casual-wear": "GIRLS' CASUAL & DAILY WEAR",
  "girls-jeans": "GIRLS' JEANS",
  "girls-tops-tshirts": "GIRLS' TOPS & T-SHIRTS",
  "girls-coord-sets": "GIRLS' CO-ORD SETS",
  "girls-jumpsuits": "GIRLS' JUMPSUITS",
  "girls-midi-dresses": "GIRLS' MIDI DRESSES",
  "girls-party-wear": "GIRLS' PARTY WEAR",
  "girls-frocks": "GIRLS' FROCKS",
  "girls-gowns": "GIRLS' GOWNS",
  "girls-lehenga-sets": "GIRLS' LEHENGA SETS",
  "girls-dresses": "GIRLS' DRESSES",
  "girls-winter-wear": "GIRLS' WINTER WEAR",
  "girls-sweaters": "GIRLS' SWEATERS",
  "girls-jackets": "GIRLS' JACKETS",
  "girls-hoodies": "GIRLS' HOODIES",
  "girls-sweatshirts": "GIRLS' SWEATSHIRTS",
  "girls-winter-coord-sets": "GIRLS' WINTER CO-ORD SETS",
  "baby-clothing": "NEW BORN",
  "baby-rompers": "ROMPERS",
  "baby-jumpsuits": "BABY JUMPSUITS",
  "newborn-baby-clothes": "NEWBORN BABY CLOTHES",
  "baby-clothing-sets": "NEW BORN SETS",
  "baby-coord-sets": "BABY CO-ORD SETS",
  "baby-frocks": "BABY FROCKS",
  "baby-dresses": "BABY DRESSES",
  "accessories": "ACCESSORIES",
  "basics-alleyrich": "ALLEYRICH BASICS",
  "newarrivals": "NEW ARRIVALS",
  "tops": "TOPS & TEES",
  "bottoms": "PANTS & BOTTOMS",
  "vests": "VESTS & TANKS",
  "tshirts": "T-SHIRTS",
  "longsleeves": "FULL SLEEVE T-SHIRTS",
  "babytee": "BABY TEES",
  "basics": "ALLEYRICH BASICS",
  "clearance": "CLEARANCE SALE",
  "all-collections": "COLLECTIONS & SEASONAL DROPS",
  "drops": "COLLECTIONS & SEASONAL DROPS"
};
if (typeof module !== 'undefined') module.exports = matchesCategory;
