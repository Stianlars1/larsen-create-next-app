# @larsen-utvikling/billing

Stripe payment for small apps. One file describes what the app sells, the same
way in test and live. A webhook gives access once per purchase and takes it
away when the money goes back. `doctor` lists what is missing.

Not published to npm. It has not been run against Stripe yet, see
[What is not covered](#what-is-not-covered).

It needs Node.js 22.20 or newer, a Stripe account of the app's own, and
Postgres.

## 1. Describe the app

`app.config.json`. No key and no Stripe id belongs in it.

```json
{
  "app": "demo-app",
  "name": "Demo App",
  "hex": "#1F6FEB",
  "products": [
    {
      "key": "membership",
      "name": "Demo App membership",
      "taxCode": "txcd_10103001",
      "managed": true,
      "prices": [
        { "key": "monthly", "amount": 300, "currency": "usd", "taxBehavior": "inclusive", "interval": "month" }
      ]
    },
    {
      "key": "report",
      "name": "Demo App report",
      "taxCode": "txcd_10103001",
      "managed": true,
      "perItem": true,
      "prices": [
        { "key": "once", "amount": 500, "currency": "usd", "taxBehavior": "inclusive" }
      ]
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `amount` | In the smallest unit of the currency |
| `taxBehavior` | `inclusive` when the price on the page is what the buyer pays. With `exclusive`, tax is only added for a product with `managed` |
| `interval` | `month` or `year`. Left out for a one-time price |
| `managed` | `true` sells through Stripe Managed Payments, which handles tax abroad. `false` sells in Norway only |
| `perItem` | `true` when the same buyer buys the product again and again, once for each thing it unlocks. Decide before the first sale: a purchase made without it has no item, so its buyer loses the access when it is switched on |

## 2. Set the environment

| Variable | Value |
| --- | --- |
| `BILLING_MODE` | `test` or `live`. There is no default |
| `STRIPE_SECRET_KEY` | A secret or restricted key from the same mode. See [Permissions](#permissions-of-a-restricted-key) |
| `STRIPE_WEBHOOK_SECRET` | `billing webhook apply` puts it in Vercel |

They are read on first use, so a build works without them.

### Permissions of a restricted key

The names are from Stripe's
[permission reference](https://docs.stripe.com/stripe-apps/reference/permissions.md),
which is written for Stripe Apps. The Dashboard may word them differently.

| Resource | The app | `billing catalog apply` and `webhook apply` |
| --- | --- | --- |
| Checkout Sessions | Write | |
| Payment Intents | Read | |
| Charges and Refunds | Write | |
| Payment Disputes | Read | |
| Invoices | Read | |
| Subscriptions | Write | |
| Prices | Read | Write |
| Products | Read | Write |
| Accounts | Read, for `doctor` | Read |
| Webhook Endpoints, Event Destinations | Read, for `doctor` | Write |

Write includes read. Invoices are needed for one-time purchases too: Stripe
makes one for each sale through Managed Payments, and without the permission the
webhook answers 500 to `invoice.paid`. The package also lists invoice payments,
which the reference does not name. If a permission is missing, the check named
`database` in `doctor` shows the failed event and what Stripe answered.

## 3. Add it to the app

`db` is anything with the `query` of node-postgres. Run `ensureSchema(db)` once,
or put the output of `billing schema` in a migration.

```ts
// src/lib/billing.ts
import { createBilling } from "@larsen-utvikling/billing";
import { Pool } from "pg";
import config from "../../app.config.json";

const db = new Pool({ connectionString: process.env.DATABASE_URL });
export const billing = createBilling({ config, db });
```

```ts
// src/app/api/webhooks/stripe/route.ts
import { billing } from "@/lib/billing";

export const POST = billing.handleWebhook;
```

Open the checkout on the server, and send the buyer to `url`:

```ts
const { url } = await billing.createCheckout({
  product: "report",
  price: "once",
  item: reportId, // only for a product with perItem
  customerRef, // the signed-in user's id, or a random id in a cookie
  country, // required when managed is false, such as "NO"
  successUrl: "https://demo-app.example/thanks",
  cancelUrl: "https://demo-app.example/pricing",
});
```

`customerRef` decides who gets the access. Never take it from the browser as it
is, and never use an e-mail address.

With `perItem`, check that the item belongs to this buyer before the checkout
opens. The package can not know. Anyone who pays for an item gets `true` from
`hasAccess` for it, so if that alone opens the content, a stranger can buy their
way into somebody else's.

On the thank-you page, where the buyer often arrives before the webhook does:

```ts
const { access, item } = await billing.confirmCheckout({ sessionId, customerRef });
```

Unlock the `item` in the answer, not one from the address bar. Everywhere else:

```ts
const paid = await billing.hasAccess({ customerRef, product: "report", item: reportId });
```

Errors the app can act on are `BillingError` with a stable `code`:

| Code from `createCheckout` | What happened |
| --- | --- |
| `already-has-access` | The buyer has paid for this already |
| `still-running` | A paid purchase could not be read from Stripe yet, or a refunded or disputed membership is still charged. A second one would charge twice. A payment that is still on its way is not seen, see [What is not covered](#what-is-not-covered) |
| `country-required`, `country-not-supported` | The product is sold in Norway only |
| `catalog-out-of-date` | The file has changed. Run `billing catalog apply` |

## 4. Set up Stripe

```bash
npx --no billing catalog                  # show what would change
npx --no billing catalog apply            # make it so
npx --no billing webhook apply --url https://demo-app.example/api/webhooks/stripe
npx --no billing doctor                   # what is missing, and who can do it
```

Keep `--no`. The name `billing` on npm belongs to somebody else, and without it
`npx` can download that package when this one is not installed in the folder.

`webhook apply` needs the Vercel CLI and a linked folder. The same commands with
`--live --confirm demo-app` and a live key set up the live account.

Call `billing.doctor()` inside the app too. Only the app can see its database,
and the check named `purchases` lists what a person must put right:

- a buyer abroad who was turned away, but whose refund failed. Stripe asks the
  seller to pay such a buyer another way. When that is done, run this with the
  payment that `doctor` names, and it is neither asked for nor refunded again:
  `UPDATE billing_purchases SET refund_settled = array_append(refund_settled, 'pi_...') WHERE 'pi_...' = ANY (refund_owed)`
- a membership abroad that was turned away, but could not be canceled. It may
  still be charged. Cancel it at Stripe and refund every payment
- two purchases of the same thing by the same buyer, for example from two open
  tabs. Cancel and refund one of them
- a membership that was refunded or disputed and is still charged. Refunding a
  period does not end a membership at Stripe

## When access ends

| Event | Access |
| --- | --- |
| Full refund | Gone. For a membership, until the next period is paid. Back if the refund fails or is canceled |
| Partial refund | Kept |
| An inquiry from the bank | Kept, until it becomes a dispute |
| Open or lost dispute, about any period | Gone. Back if the dispute is won, also when that happens late |
| Payment is late (`past_due`) | Kept for as long as Stripe says `past_due`. Let the [subscription settings](https://dashboard.stripe.com/settings/billing/subscriptions) cancel the membership or mark it unpaid after the last retry, or it can last forever |
| Membership ended or unpaid | Gone |

## What is not covered

- **A real run.** The tests use the real Stripe SDK against an imitation built
  from Stripe's documentation. A sandbox may show differences, most likely
  around Managed Payments.
- **A lost last event.** Stripe tries to deliver an event for three days. If the
  app is down for longer, a membership that ended keeps its access until another
  event about it arrives.
- **Two open tabs.** Two checkouts opened at the same time can both be paid. It
  is reported, not stopped. Stripe can also
  [limit a customer to one subscription](https://docs.stripe.com/payments/checkout/limit-subscriptions),
  by e-mail address.
- **A slow payment.** With a method that takes days, such as a bank debit,
  nothing is stored until the money arrives. The checkout opens again in the
  meantime, and both can be paid. `doctor` reports it afterwards. Tell the buyer
  that the payment is on its way when `confirmCheckout` answers `not-paid`.
- Sign-in, receipts by e-mail, a page where members manage their membership, and
  other providers than Stripe.

## Develop

```bash
npm ci
npm run typecheck
npm test
BILLING_TEST_DATABASE_URL=postgres://... npm test   # on a Postgres server
```
