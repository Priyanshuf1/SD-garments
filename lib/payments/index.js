'use strict';

const StubPaymentProvider = require('./stubProvider.js');

const stubProvider = new StubPaymentProvider('stub');
const razorpayStub = new StubPaymentProvider('razorpay');

const registry = {
  stub: stubProvider,
  razorpay: razorpayStub
};

function isOnlinePaymentsEnabled() {
  return process.env.ONLINE_PAYMENTS_ENABLED === 'true';
}

function getProvider(name = 'razorpay') {
  const key = String(name || 'razorpay').toLowerCase().trim();
  const selected = registry[key] || registry.stub;
  if (process.env.NODE_ENV === 'production' && selected instanceof StubPaymentProvider) {
    throw new Error('StubPaymentProvider is disabled in production. Configure a real payment provider before enabling online payments.');
  }
  return selected;
}

module.exports = {
  isOnlinePaymentsEnabled,
  getProvider,
  StubPaymentProvider
};
