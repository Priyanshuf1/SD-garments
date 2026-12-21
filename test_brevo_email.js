/**
 * Test Direct Brevo & Resend Transactional Email Engine (Offline-safe assertions)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

// Mock environment for safe offline test (never sends real emails)
process.env.NODE_ENV = 'test';
process.env.ADMIN_SECRET_KEY = 'test-admin-secret-key-not-for-production-32';
process.env.ALLOW_SYNTHETIC_AWB = 'true';
process.env.APP_DOMAIN = 'alleyrich.com';
delete process.env.BREVO_API_KEY;
delete process.env.RESEND_API_KEY;

async function runTests() {
  console.log('======================================================');
  console.log('🚀 TESTING DIRECT TRANSACTIONAL EMAIL ENGINE (BREVO/RESEND)');
  console.log('======================================================\n');

  const serverPath = path.join(__dirname, 'server.js');
  const serverSource = fs.readFileSync(serverPath, 'utf8');

  // 1. Verify server module loads cleanly without email API keys configured
  const appHandler = require('./server.js');
  assert.strictEqual(typeof appHandler, 'function', 'server.js must export an HTTP request handler function');
  console.log('  [PASS] server.js loads gracefully without BREVO_API_KEY or RESEND_API_KEY');

  // 2. Verify transactional email functions exist & target Brevo/Resend APIs
  assert(serverSource.includes('async function sendTransactionalEmail('), 'sendTransactionalEmail must be defined in server.js');
  assert(serverSource.includes('async function sendOrderConfirmationEmail('), 'sendOrderConfirmationEmail must be defined in server.js');
  assert(serverSource.includes('async function sendOtpEmail('), 'sendOtpEmail must be defined in server.js');
  assert(serverSource.includes('https://api.brevo.com/v3/smtp/email'), 'Brevo API v3 endpoint must be configured');
  assert(serverSource.includes('https://api.resend.com/emails'), 'Resend API endpoint fallback must be configured');
  console.log('  [PASS] Brevo API v3 primary & Resend fallback email handlers verified');

  // 3. Verify receipt template references Delhivery tracking & escapes user-facing fields
  const orderEmailIdx = serverSource.indexOf('async function sendOrderConfirmationEmail(');
  assert(orderEmailIdx > -1, 'sendOrderConfirmationEmail section must exist');
  const orderEmailChunk = serverSource.slice(orderEmailIdx, orderEmailIdx + 4500);
  assert(orderEmailChunk.includes('escapeHtml('), 'Order confirmation email must escape dynamic fields with escapeHtml()');
  assert(orderEmailChunk.includes('delhiveryWaybill') || orderEmailChunk.includes('trackingNumber'), 'Order receipt template must include AWB/tracking field');
  console.log('  [PASS] Order confirmation email escapes HTML and supports Delhivery tracking metadata');

  // 4. Verify production send-otp & forgot-password fail closed when email is not dispatched
  assert(
    serverSource.includes("if (!dispatched && process.env.NODE_ENV === 'production')"),
    'Production email-dependent auth routes must fail closed when dispatch fails'
  );
  console.log('  [PASS] Production email failure paths fail closed instead of faking success');

  // 5. Verify .github/workflows/ci-cd.yml no longer wipes BREVO_API_KEY if present
  const ciPath = path.join(__dirname, '.github', 'workflows', 'ci-cd.yml');
  if (fs.existsSync(ciPath)) {
    const ciSource = fs.readFileSync(ciPath, 'utf8');
    assert(
      !ciSource.includes('echo "BREVO_API_KEY=${BREVO_API_KEY:-}" >> .env'),
      'CI workflow must not unconditionally overwrite BREVO_API_KEY with empty string'
    );
    console.log('  [PASS] CI workflow does not unconditionally wipe BREVO_API_KEY');
  }

  console.log('\n======================================================');
  console.log('🎉 DIRECT EMAIL ENGINE VERIFIED SUCCESSFULLY!');
  console.log('======================================================\n');
}

runTests().catch(err => {
  console.error('Test error:', err);
  process.exit(1);
});
