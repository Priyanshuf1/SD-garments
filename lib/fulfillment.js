'use strict';

const failure = (status, message) => ({status, body:{success:false, message}});
const ok = fields => ({status:200, body:{success:true, ...fields}});

function trackingDetails(data, awb) {
  const packages = data?.ShipmentData;
  if (!Array.isArray(packages)) return null;
  const shipment = packages.map(row => row?.Shipment).find(row => String(row?.AWB) === String(awb));
  const scan = shipment?.Status;
  if (!scan?.Status) return null;
  return {
    awb, status:String(scan.Status), type:String(scan.StatusType || ''),
    location:String(scan.StatusLocation || ''), scannedAt:String(scan.StatusDateTime || ''),
    instructions:String(scan.Instructions || ''), checkedAt:new Date().toISOString()
  };
}

// A carrier request and a local order edit are separate operations. Only
// emit a patch on a confirmed carrier response for this shipment.
async function run(order, action, carrier) {
  if (!order) return failure(404, 'Order not found');
  const awb = String(order.delhiveryWaybill || order.trackingNumber || order.awb || '').trim();
  if (action === 'track') {
    if (!awb) return failure(409,'No waybill is assigned.');
    if (order.syntheticShipment) return failure(409,'Test shipments have no carrier scans.');
    const tracking = trackingDetails(await carrier.trackShipment(awb),awb);
    return tracking ? ok({tracking}) : failure(502,'No matching carrier scan is available yet. Check the tracking link.');
  }

  if (action === 'book' && awb) {
    return ok({idempotent:true,awb,waybill:awb,order,isLiveDispatch:!order.syntheticShipment,
      trackingUrl:order.trackingUrl,shippingLabelUrl:order.shippingLabelUrl || carrier.getPackingSlipUrl(awb,order.id)});
  }
  if ([order.orderStatus,order.status,order.paymentStatus].some(s => /^(delivered|fulfilled|cancelled|canceled|refunded|returned)$/i.test(s))) {
    return failure(409,'This order is closed. No shipment changes were made.');
  }
  if (action === 'cancel') {
    if (!awb) return failure(409,'No active shipment to cancel.');
    const result = order.syntheticShipment && process.env.NODE_ENV !== 'production'
      ? {success:true} : await carrier.cancelShipment(awb);
    if (result?.success !== true) return failure(502,'Cancellation was not confirmed. Tracking has been kept. Check Delhivery before retrying.');
    const updatedAt = new Date().toISOString();
    const patch = {awb:'',trackingNumber:'',delhiveryWaybill:'',trackingUrl:'',carrier:'',
      shippingLabelUrl:'',shippingDetails:null,orderStatus:'Processing',fulfillment_status:'Processing',
      shippingStatus:'Unfulfilled',syntheticShipment:false,updatedAt,
      lastCancelledShipment:{awb,requestedAt:updatedAt}};
    return {...ok({message:'Delhivery accepted the cancellation. Check the previous waybill before rebooking.',order:{...order,...patch}}),patch};
  }

  const cod = /\bcod\b|cash on delivery/i.test(order.paymentMethod);
  if (/^(failed|pending cod confirmation)$/i.test(order.paymentStatus) ||
      (!cod && !/^paid$/i.test(order.paymentStatus)) || order.inventoryReleasedAt) {
    return failure(409,'Check payment, COD confirmation and stock reservation before dispatch.');
  }
  if (!Array.isArray(order.items) || !order.items.length ||
      order.items.some(item => !Number.isInteger(Number(item?.quantity)) || Number(item.quantity) <= 0) ||
      !Number.isFinite(Number(order.total)) || Number(order.total) < 0) {
    return failure(409,'Check the order items, quantities and total before dispatch.');
  }
  const result = await carrier.createShipment(order);
  if (result?.invalidAddress) return failure(422,result.error);
  const waybill = String(result?.waybill || '').trim();
  if (result?.success !== true || !waybill || (result.synthetic && process.env.NODE_ENV === 'production')) {
    return failure(502,'Booking was not confirmed. No waybill was saved. Check Delhivery before retrying.');
  }
  const patch = {awb:waybill,trackingNumber:waybill,delhiveryWaybill:waybill,
    trackingUrl:result.trackingUrl,shippingLabelUrl:result.packingSlipUrl,
    carrier:result.carrier || 'Delhivery',orderStatus:'Shipped',fulfillment_status:'Shipped',
    shippingStatus:'Manifested',syntheticShipment:!!result.synthetic,updatedAt:new Date().toISOString()};
  patch.shippingDetails = {waybill,carrier:patch.carrier,trackingUrl:patch.trackingUrl,packingSlipUrl:patch.shippingLabelUrl};
  return {...ok({awb:waybill,waybill,isLiveDispatch:!result.synthetic,
    message:'Waybill assigned.',trackingUrl:patch.trackingUrl,shippingLabelUrl:patch.shippingLabelUrl,
    order:{...order,...patch}}),patch};
}
module.exports = {run, failure};
