/**
 * ALLEYRICH Delhivery Express B2C Logistics Adapter
 * Direct integration with Delhivery Express Production API & Pan-India Serviceability Matrix.
 * 
 * Account: SD Garments
 * Warehouse: SD Garments (PIN: 209721, Chhibramau, UP)
 */

const DELHIVERY_PROD_URL = 'https://track.delhivery.com';
const DELHIVERY_STAGE_URL = 'https://staging-express.delhivery.com';
const DELHIVERY_TIMEOUT_MS = 10000;

const METRO_PINCODE_PREFIXES = [
  '400', '401', // Mumbai & MMR
  '110', '122', '201', // Delhi, Gurgaon, Noida (NCR)
  '560', // Bengaluru
  '500', // Hyderabad
  '600', // Chennai
  '700', // Kolkata
  '411', // Pune
  '380'  // Ahmedabad
];

function isSyntheticAwbAllowed() {
  return process.env.ALLOW_SYNTHETIC_AWB === 'true' && process.env.NODE_ENV !== 'production';
}

function getConfig() {
  const env = (process.env.DELHIVERY_ENV || 'production').toLowerCase();
  const baseUrl = env === 'staging' ? DELHIVERY_STAGE_URL : DELHIVERY_PROD_URL;
  const token = process.env.DELHIVERY_API_TOKEN || '';
  const warehouse = process.env.DELHIVERY_WAREHOUSE_NAME || 'SD Garments';
  const warehousePin = process.env.DELHIVERY_WAREHOUSE_PINCODE || '209721';
  const clientName = process.env.DELHIVERY_CLIENT_NAME || 'SD Garments';

  return {
    baseUrl,
    token,
    warehouse,
    warehousePin,
    clientName,
    isConfigured: Boolean(token && token.length > 10)
  };
}

/**
 * Validates whether a 6-digit PIN code is a well-formed Indian postal code
 * Valid range: 110001 to 855117 (Civilian) and 900001 to 909999 (Army Postal Service)
 * @param {string|number} pincode
 * @returns {boolean}
 */
function isValidIndianPincode(pincode) {
  if (!pincode) return false;
  const str = String(pincode).trim();
  if (!/^[1-9][0-9]{5}$/.test(str)) return false;
  const num = parseInt(str, 10);
  if (num < 110001 || num > 909999) return false;
  if (num > 855117 && (num < 900001 || num > 909999)) return false;
  return true;
}

/**
 * Checks pincode delivery and COD serviceability across Pan-India
 * Fails closed on unconfigured token, API error, timeout, or empty delivery_codes.
 * @param {string|number} pincode 6-digit Indian PIN code
 */
async function checkPincodeServiceability(pincode) {
  if (!pincode) {
    return { success: false, serviceable: false, cod: false, codAvailable: false, message: 'PIN code is required. Please provide a valid 6-digit Indian postal code.' };
  }
  if (!isValidIndianPincode(pincode)) {
    return { success: false, serviceable: false, cod: false, codAvailable: false, message: 'Invalid PIN code. Please enter a valid 6-digit Indian postal code.' };
  }

  const cleanPin = String(pincode).trim().replace(/\D/g, '');
  const prefix3 = cleanPin.substring(0, 3);
  const isMetro = METRO_PINCODE_PREFIXES.includes(prefix3);
  const slaDays = isMetro ? '2-3' : '3-5';
  const estimatedDays = `${slaDays} business days`;
  const region = isMetro ? 'Metro Express' : 'Standard Express';

  const config = getConfig();
  if (!config.isConfigured) {
    return {
      success: false,
      serviceable: false,
      pincode: cleanPin,
      mode: 'api_error',
      cod: false,
      codAvailable: false,
      prepaidAvailable: false,
      error: 'Delhivery API token is not configured',
      message: 'Unable to verify delivery serviceability right now. Please try again later.'
    };
  }

  try {
    const url = `${config.baseUrl}/c/api/pin-codes/json/?filter_codes=${cleanPin}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Token ${config.token}`,
        'Accept': 'application/json'
      },
      signal: AbortSignal.timeout(DELHIVERY_TIMEOUT_MS)
    });

    if (res.ok) {
      const data = await res.json();
      const codes = data.delivery_codes || [];
      if (codes.length) {
        const postal = codes[0].postal_code || {};
        const serviceable = postal.pre_paid === 'Y' || postal.cod === 'Y';
        return {
          success: true,
          serviceable,
          pickup: postal.pickup === 'Y',
          pre_paid: postal.pre_paid === 'Y',
          pincode: cleanPin,
          carrier: 'Delhivery Express Air Priority',
          mode: 'live_api',
          city: postal.city || postal.district || '',
          state: postal.state_code || '',
          region,
          slaDays,
          estimatedDays,
          cod: postal.cod === 'Y',
          codAvailable: postal.cod === 'Y',
          prepaidAvailable: postal.pre_paid === 'Y',
          freeShipping: true,
          message: serviceable
            ? `Serviceable via Delhivery Express Air (Estimated delivery: ${estimatedDays}).`
            : 'This PIN code is currently not serviceable by Delhivery.'
        };
      }
      return {
        success: false,
        serviceable: false,
        pincode: cleanPin,
        mode: 'api_error',
        cod: false,
        codAvailable: false,
        prepaidAvailable: false,
        error: 'PIN code not found in Delhivery serviceability response',
        message: 'This PIN code is currently not serviceable by Delhivery.'
      };
    }

    return {
      success: false,
      serviceable: false,
      pincode: cleanPin,
      mode: 'api_error',
      cod: false,
      codAvailable: false,
      prepaidAvailable: false,
      error: `Delhivery API returned HTTP ${res.status}`,
      message: 'Unable to verify delivery serviceability right now. Please try again later.'
    };
  } catch (err) {
    console.warn('[DELHIVERY LIVE API WARNING]:', err.message);
    return {
      success: false,
      serviceable: false,
      pincode: cleanPin,
      mode: 'api_error',
      cod: false,
      codAvailable: false,
      prepaidAvailable: false,
      error: err.message,
      message: 'Unable to verify delivery serviceability right now. Please try again later.'
    };
  }
}

/**
 * Creates and manifests a live shipment order on Delhivery Express (cmu/create.json)
 * Automatically allocates a genuine Delhivery AWB tracking waybill.
 * Synthetic AWBs are only permitted when ALLOW_SYNTHETIC_AWB=true AND NODE_ENV !== 'production'.
 * @param {object} order Order details from database/storefront
 */
async function createShipment(order) {
  const config = getConfig();
  if (!config.isConfigured) {
    if (isSyntheticAwbAllowed()) {
      return generateDelhiveryAwb(order);
    }
    return {
      success: false,
      error: 'Delhivery API is not configured'
    };
  }

  const customer = order.customer || {};
  const cleanPhone = String(customer.phone || '').replace(/\D/g, '').slice(-10);
  const cleanPin = String(customer.pincode || '').trim();
  if (!/^[6-9]\d{9}$/.test(cleanPhone) || !['name','address','city','state'].every(k => String(customer[k] || '').trim())) {
    return {success:false,invalidAddress:true,error:'Complete the shipping address and phone before dispatch.'};
  }

  if (!/^[1-9]\d{5}$/.test(cleanPin)) {
    return {
      success: false,
      invalidAddress: true,
      error: 'Valid 6-digit shipping destination PIN code is required for Delhivery dispatch'
    };
  }

  const paymentMode = /\bcod\b|cash on delivery/i.test(order.paymentMethod) && !/^paid$/i.test(order.paymentStatus) ? 'COD' : 'Prepaid';
  const totalAmount = Number(order.total || 0);
  const codAmount = paymentMode === 'COD' ? totalAmount : 0;

  const itemsDesc = (order.items || [])
    .map(i => `${i.title || 'Apparel'}${i.size ? ' (' + i.size + ')' : ''} x${i.quantity || 1}`)
    .join(', ')
    .slice(0, 240) || 'ALLEYRICH Luxury Streetwear';

  const totalQty = (order.items || []).reduce((sum, i) => sum + (Number(i.quantity) || 1), 0) || 1;
  const estWeightGrams = Math.max(450, totalQty * 450);

  const shipmentPayload = {
    shipments: [
      {
        name: customer.name || 'Valued Client',
        add: `${customer.address || ''} ${customer.locality || ''}`.trim() || 'Address On File',
        pin: cleanPin,
        city: customer.city || 'Destination City',
        state: customer.state || 'State',
        country: customer.country || 'India',
        phone: cleanPhone,
        order: String(order.id || `ORD-${Date.now()}`),
        payment_mode: paymentMode,
        return_pin: config.warehousePin,
        return_city: 'Chhibramau',
        return_phone: process.env.DELHIVERY_WAREHOUSE_PHONE || undefined,
        return_add: process.env.DELHIVERY_WAREHOUSE_ADDRESS || 'SD Garments Warehouse, Chhibramau, Kannauj',
        return_state: 'Uttar Pradesh',
        return_country: 'India',
        products_desc: itemsDesc,
        order_date: order.createdAt || new Date().toISOString(),
        total_amount: totalAmount,
        cod_amount: codAmount,
        weight: estWeightGrams,
        quantity: totalQty,
        seller_name: config.clientName,
        seller_add: 'SD Garments Warehouse, Chhibramau',
        seller_inv: String(order.id || ''),
        pickup_location: config.warehouse
      }
    ],
    pickup_location: {
      name: config.warehouse,
      add: process.env.DELHIVERY_WAREHOUSE_ADDRESS || 'SD Garments Facility, G.T. Road, Chhibramau',
      city: 'Chhibramau',
      pin_code: Number(config.warehousePin),
      country: 'India',
      phone: process.env.DELHIVERY_WAREHOUSE_PHONE || undefined
    }
  };

  let uncertain=false;
  let lastError = 'Delhivery did not return a valid waybill';
  try {
    const url = `${config.baseUrl}/api/cmu/create.json`;
    const formBody = new URLSearchParams();
    formBody.append('format', 'json');
    formBody.append('data', JSON.stringify(shipmentPayload));

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Token ${config.token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json'
      },
      body: formBody.toString(),
      signal: AbortSignal.timeout(DELHIVERY_TIMEOUT_MS)
    });

    const data = await res.json().catch(() => ({}));
    const pkg = data?.packages?.[0];

    if (res.ok && data.success !== false && pkg?.status === 'Success' &&
        /^[a-zA-Z0-9-]{1,80}$/.test(String(pkg.waybill || '')) && (!pkg.refnum || String(pkg.refnum) === String(order.id))) {
      const waybill = String(pkg.waybill);
      return {
        success: true,
        waybill,
        awb: waybill,
        carrier: 'Delhivery Express Air Priority',
        trackingUrl: `https://www.delhivery.com/track/package/${waybill}`,
        packingSlipUrl: getPackingSlipUrl(waybill, order.id),
        status: 'Manifested & Shipped',
        packages: data.packages
      };
    }

    uncertain = res.status>=500 || Boolean(pkg?.waybill) || (data.success!==false && pkg?.status!=='Fail');
    lastError = (Array.isArray(pkg?.remarks) && pkg.remarks.join('; ')) ||
      pkg?.remarks ||
      data?.rmk ||
      data?.error ||
      `Delhivery CMU returned HTTP ${res.status}`;
  } catch (err) {
    uncertain=true;
    lastError = err.message;
    console.warn('[DELHIVERY CMU WARNING]:', err.message);
  }

  if (isSyntheticAwbAllowed()) {
    return generateDelhiveryAwb(order);
  }

  return {
    success: false,
    uncertain,
    error: lastError
  };
}

/**
 * Tracks shipment real-time across Delhivery network
 * @param {string} waybill AWB number
 */
async function trackShipment(waybill) {
  if (!waybill) return null;
  const config = getConfig();
  if (!config.isConfigured) return null;
  try {
    const url = `${config.baseUrl}/api/v1/packages/json/?waybill=${encodeURIComponent(waybill)}`;
    const res = await fetch(url, {
      headers: {
        'Authorization': `Token ${config.token}`,
        'Accept': 'application/json'
      },
      signal: AbortSignal.timeout(DELHIVERY_TIMEOUT_MS)
    });
    if (res.ok) {
      return await res.json();
    }
  } catch (err) {
    console.error('Delhivery tracking error:', err.message);
  }
  return null;
}

/**
 * Generates a synthetic Delhivery Express Waybill (AWB) for non-production test/dev only.
 * @param {object} order
 * @returns {{success: boolean, synthetic: boolean, awb: string, waybill: string, carrier: string, trackingUrl: string, packingSlipUrl: string, status: string}}
 */
function generateDelhiveryAwb(order) {
  const randomSuffix = Math.floor(1000000 + Math.random() * 9000000);
  const awb = `14092${randomSuffix}`;
  return {
    success: true,
    synthetic: true,
    awb,
    waybill: awb,
    carrier: 'Delhivery Express Air Priority',
    trackingUrl: `https://www.delhivery.com/track/package/${awb}`,
    packingSlipUrl: getPackingSlipUrl(awb, order?.id),
    status: 'Manifested & Shipped'
  };
}

function getPackingSlipUrl(waybill, orderId) {
  if (orderId) {
    return `/api/admin/orders/${orderId}/shipping-label`;
  }
  return `/api/admin/orders/awb-${encodeURIComponent(waybill)}/shipping-label`;
}

function getPackingSlipPdfUrl(waybill) {
  const config = getConfig();
  return `${config.baseUrl}/api/p/packing_slip?wbns=${encodeURIComponent(waybill)}&pdf=true`;
}

/**
 * Fetches Delhivery's packing slip server-side using Authorization header so the admin
 * browser never gets redirected unauthenticated to Delhivery's API.
 * @param {string} waybill
 * @returns {Promise<{ok: boolean, status: number, contentType: string|null, buffer: Buffer|null, error: string|null}>}
 */
async function fetchPackingSlipBuffer(waybill) {
  if (!waybill) {
    return { ok: false, status: 400, contentType: null, buffer: null, error: 'Waybill is required' };
  }
  const config = getConfig();
  if (!config.isConfigured) {
    return { ok: false, status: 503, contentType: null, buffer: null, error: 'Delhivery API is not configured' };
  }

  try {
    const url = getPackingSlipPdfUrl(waybill);
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Token ${config.token}`,
        'Accept': 'application/pdf, application/json'
      },
      signal: AbortSignal.timeout(DELHIVERY_TIMEOUT_MS)
    });

    const contentType = res.headers.get('content-type') || '';
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        contentType: contentType || null,
        buffer: null,
        error: `Delhivery packing slip API returned HTTP ${res.status}`
      };
    }

    if (contentType.toLowerCase().includes('application/json')) {
      const data = await res.json().catch(() => ({}));
      const pdfLink = data?.packages?.[0]?.pdf_download_link;
      if (pdfLink && /^https:\/\//i.test(pdfLink)) {
        const pdfRes = await fetch(pdfLink, {
          method: 'GET',
          signal: AbortSignal.timeout(DELHIVERY_TIMEOUT_MS)
        });
        if (!pdfRes.ok) {
          return {
            ok: false,
            status: pdfRes.status,
            contentType: pdfRes.headers.get('content-type') || null,
            buffer: null,
            error: `Failed to download Delhivery PDF sticker (HTTP ${pdfRes.status})`
          };
        }
        return {
          ok: true,
          status: pdfRes.status,
          contentType: pdfRes.headers.get('content-type') || 'application/pdf',
          buffer: Buffer.from(await pdfRes.arrayBuffer()),
          error: null
        };
      }
      return {
        ok: false,
        status: 404,
        contentType,
        buffer: null,
        error: 'Delhivery packing slip not found for this waybill'
      };
    }

    return {
      ok: true,
      status: res.status,
      contentType: contentType || 'application/pdf',
      buffer: Buffer.from(await res.arrayBuffer()),
      error: null
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      contentType: null,
      buffer: null,
      error: err.message
    };
  }
}

async function cancelShipment(waybill) {
  if (!waybill) return { success: false, error: 'Waybill is required', message: 'Waybill is required' };
  const config = getConfig();
  if (!config.isConfigured) {
    return { success: false, error: 'Delhivery API is not configured', message: 'Delhivery API is not configured' };
  }
  try {
    const url = `${config.baseUrl}/api/p/edit`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Token ${config.token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({ waybill, cancellation: 'true' }),
      signal: AbortSignal.timeout(DELHIVERY_TIMEOUT_MS)
    });
    const data = await res.json().catch(() => ({}));
    const statusStr = String(data?.status ?? '').trim().toLowerCase();
    const rmkStr = String(data?.rmk ?? data?.remark ?? '').trim().toLowerCase();
    const hasFailurePayload =
      data?.status === false ||
      statusStr === 'false' ||
      statusStr === 'fail' ||
      statusStr === 'failed' ||
      statusStr === 'error' ||
      Boolean(data?.error) ||
      rmkStr.includes('not found') ||
      rmkStr.includes('failed') ||
      rmkStr.includes('error') ||
      rmkStr.includes('invalid') ||
      /cannot|can't|unable|not (?:be )?cancel|rejected|already delivered/.test(rmkStr);

    const accepted = ['true','success','successful','cancelled','canceled'].includes(statusStr) || data?.success === true;
    if (!res.ok || !accepted || hasFailurePayload || data?.success === false) {
      const errorMsg = data?.error || data?.rmk || data?.remark || `Delhivery cancellation failed (HTTP ${res.status})`;
      const rejected = res.status<500 && ![408,429].includes(res.status) &&
        /already delivered|cancellation (?:rejected|refused)|cannot be cancel/.test(rmkStr);
      return { success: false, rejected, status: res.status, error: errorMsg, message: errorMsg, data };
    }
    return { success: true, status: res.status, data };
  } catch (err) {
    return { success: false, error: err.message, message: err.message };
  }
}

module.exports = {
  getConfig,
  isValidIndianPincode,
  checkPincodeServiceability,
  createShipment,
  trackShipment,
  generateDelhiveryAwb,
  getPackingSlipUrl,
  getPackingSlipPdfUrl,
  fetchPackingSlipBuffer,
  cancelShipment
};
