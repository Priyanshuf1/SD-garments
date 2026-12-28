# ALLEYRICH checkout release

## Isolated rehearsal

Run `npm run preview:orders` from the repository root and open [the order lab](http://127.0.0.1:3002/). The lab creates a separate temporary store. Use its sample buyer. The sandbox does not require a Cashfree or Delhivery account. The storefront, order handler, pricing engine, payment confirmation, admin, bill and tracking views run locally. A separate test process substitutes the provider responses and collects emails in memory. Closing the lab with Ctrl+C removes its temporary store.

1. Choose **Start a test checkout**. Check the size, shipping and total. Try the optional code `TRIAL10`.
2. Open the payment window, cancel once, then retry the same order. Verify that the bag clears only after confirmation.
3. Return through **Local test** and choose **Open test admin**. Check the order number, paid amount and item in Orders. Print the bill. The lab marks the printout as a simulation.
4. Generate the test waybill, use **Latest scan**, and open the test label. The scan is a fixture. A booking assigns a waybill. It does not confirm physical pickup or delivery.
5. Mark the order delivered in admin and look up the order in the tracker. Repeat with COD to check that only unpaid COD parcels collect money.

Run `npm run test:orders` and `node tests/storefront_fulfillment.cjs` for automated regression checks. These use disposable data. Neither payment simulation nor its test routes are part of the production server.

## Cashfree activation after KYC

The existing gateway is Cashfree. The production checkout requires both credentials. Without them the online option is hidden, and online order creation is rejected before inventory reservation. The separate legacy `ONLINE_PAYMENTS_ENABLED` and `PAYMENT_PROVIDER` settings control another provider scaffold. They do not activate this checkout.

1. In a separate staging deployment use sandbox credentials and set `CASHFREE_ENV=sandbox`. Keep Delhivery on its staging environment there. The main deployment workflow targets production Delhivery, so do not use it to rehearse shipping.
2. In Cashfree, approve the storefront domain and configure the payment success webhook for the matching environment. The production endpoint is `https://alleyrich.com/api/webhooks/cashfree`. The endpoint checks the timestamp and signature over the original request body. The browser return page alone cannot confirm a payment. See [hosted checkout](https://www.cashfree.com/docs/payments/online/web/redirect) and [webhook verification](https://www.cashfree.com/docs/payments/online/webhooks/signature-verification).
3. For the existing GitHub deployment, set repository secrets `CASHFREE_APP_ID` and `CASHFREE_SECRET_KEY` together, then set the repository variable `CASHFREE_ENV` to `production`. Use the matching live pair only after sandbox verification. Redeploy and verify the effective container environment without logging secrets. The workflow preserves existing values when secrets are blank. To disable new online orders, clear both keys on the host and recreate the web service after reconciling outstanding payments.
4. Confirm the registered pickup name, address, PIN and phone with Delhivery. Configure `DELHIVERY_API_TOKEN` and `DELHIVERY_WAREHOUSE_PHONE` as secrets. Check that the deployment workflow's pickup details match the registered warehouse. Production label printing requires a carrier PDF. Never dispatch using a test printout.
5. Confirm sender delivery, seller information and applicable billing requirements. The printable order bill is not a GST tax invoice. Verify the tax configuration and any required tax-invoice integration separately.

## Acceptance before taking customer orders

- Verify one authorized payment and one abandoned checkout with the actual gateway. Confirm the gateway amount, one payment row, one email, one inventory reservation, and no duplicate order on reload.
- Check the webhook delivery log. A missed successful payment can be recovered through admin verification or the scheduled reconciliation job. Active or uncertain payments retain the hold. Investigate unresolved sessions and reconcile late payments on cancelled orders manually.
- Verify a serviceable and a non-serviceable PIN, an authorized test booking, the carrier PDF, a tracking scan and cancellation. The admin checks scans on demand. Staff update fulfillment status. No automatic pickup or automatic delivery transition is enabled.
- Confirm production database migrations, backups, restore, and the application health check. Check the final release against the deployed environment. Local tests do not cover live provider accounts or prove a bug-free deployment.
