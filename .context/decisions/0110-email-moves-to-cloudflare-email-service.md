# ADR 0110: Email moves to the Cloudflare Email Service

**Status:** accepted
**Date:** 2026-10-23
**Accepted:** 2026-10-26
**Owner:** Seyed Yahya Shirazi
**Amended:** 2026-12-14 (Resend retired; see the amendment at the end; where the two differ the amendment governs)

## Context

NEMAR sends all of its mail through Resend and receives none: mail to `nemar.org` goes to an external host the platform cannot read.
The maintainer wants one mail system the platform owns end to end, so that incoming mail can become tickets and replies can come from a shared address (epic #1893).
Cloudflare's Email Service sends from a Worker through a `send_email` binding and receives through Email Routing into the Worker's `email()` handler, on the account that already runs everything else.
Email Routing is zone-level, and its catch-all rule exists only at the apex, so a subdomain can be given literal addresses only.
Enabling routing for the staging subdomain required enabling it for the apex, so since 2026-10-23 the apex MX points at Email Routing and its catch-all forwards to the inbox that held the domain's mail before; incoming mail is unchanged, and the cutover phase points the catch-all at the Worker.

## Decision

Mail moves to the Cloudflare Email Service in phases, and Resend is retired after a soak.

- **Sending** goes through the `send_email` binding. `EMAIL_PROVIDER` selects it: `cloudflare` sends through the binding, while unset, empty or `resend` is Resend, so production, which set nothing, stayed on Resend until its own phase (0.10.25 sets `cloudflare`). Any other value, and `cloudflare` with no binding, is a configuration error that sends nothing and never falls back to Resend; a send refused for that reason counts as a certain non-delivery.
- **One provider switch, one fence.** The provider is chosen inside `sendEmail`, after the non-production delivery fence (`isEmailDeliveryAllowed`, issue #957, unchanged) and the `[DEV]` wrap, so every wrapper and the broadcast path inherit both and neither is repeated. Cloudflare error codes that say nothing was delivered become `EmailRejectedError`; an internal error, an unknown code or no code stays a plain error, because the message may have been accepted.
- **During the soak,** Resend is a fallback only for these Cloudflare refusals, which certainly sent nothing and which Resend can answer: `E_RATE_LIMIT_EXCEEDED`, `E_DAILY_LIMIT_EXCEEDED`, `E_ACCOUNT_SUSPENDED` and `E_SENDER_DOMAIN_NOT_AVAILABLE`.
  The fallback is gated by `EMAIL_FALLBACK="resend"`, which is set only in production.
  A timeout, an internal error or an unknown error never falls back, because the message may have been accepted and a second send would duplicate it (maintainer, 2026-10-23).
  After the soak Resend is removed.
- **Announcements go through a Queue** when the Cloudflare provider is active: `nemar admin notify` enqueues one message per recipient and the same Worker consumes them one send at a time.
  A send that may have been accepted (a timeout, an internal error) is counted as unknown and never retried, because a retry could deliver the announcement twice.
  A rate or daily limit refusal says nothing was delivered, so that message is retried with a growing delay and the rest of its batch waits too; after ten retries it is recorded as a failure.
  Recipients are de-duplicated, and each recipient's outcome is recorded once, so a redelivered message is neither sent nor counted twice.
  Progress is read with `nemar admin notify --status <id>`.
- **Bounce and complaint events** are published by Cloudflare into a Queue through an event subscription per sending domain, and this Worker stores `message.bounced` and `message.complained` in D1 for 180 days.
  Every other event type is acknowledged and dropped, and the message subject is never stored.
  Cloudflare suppresses those recipients itself; the table is the platform's own record.
- **Production flips by configuration only.**
  It carries the binding from the start, but `EMAIL_PROVIDER` is set to `cloudflare` only after Cloudflare raises the daily sending limit and staging has run cleanly.
- **Receiving** goes through Email Routing into the Worker, which stores each raw message in a private R2 bucket under `inbound/raw/YYYY/MM/DD/<uuid>.eml` with the envelope as object metadata, and does nothing else in phase 1. A Worker with no `MAIL_INBOUND` binding rejects the message, so production, which has neither the binding nor a routing rule, cannot take mail in by accident.
- **Staging proves it first,** on `test.nemar.org`: the dev Worker's binding is restricted to staging sender addresses (`allowed_sender_addresses`), so it structurally cannot send as `nemar.org`, and it receives literal addresses on the subdomain. Routing rules are created by the operator, not by Wrangler's `addresses` key, which needs a newer Wrangler than the repository pins and would make every CI deploy depend on Email Routing permissions.
- **Direction, not yet decided:** incoming mail becomes tickets. Tags come from the recipient address and its plus-tag, rules route a message to a queue, some queues are restricted, and replies are sent from the shared support address. Phase 3 settles this and amends this record.

## Consequences

One system sends and receives, and the staging Worker can no longer reach Resend with a key it still holds.
The dev `RESEND_API_KEY` stays set until the final phase, because several senders check for the key before calling `sendEmail`; deleting it earlier would silence staging mail.
The Cloudflare path sends a plain-text part derived from the HTML as well, and bounds a call with a timer rather than an abort signal, since the binding takes none; a timed-out send is reported as possibly accepted.
Cloudflare returns no per-recipient batch, so a broadcast on this provider is one send per recipient; that is acceptable for staging, and production announcements use the Queue above.
The catch-all exists only at the apex, so its delivery to the Worker is first exercised at the cutover, and staging cannot show what an unrouted address does there.

## Alternatives considered

- **Keep Resend and add inbound elsewhere:** two vendors and two sets of DNS records for one mailbox domain, and incoming mail still not owned by the platform.
- **Email Routing forwarding to personal inboxes:** nothing to build, but no tickets, no record kept by the platform, and the same single points of failure as today.
- **A hosted helpdesk:** fastest to a ticket queue, but a new vendor holding user mail, and the queue rules and restrictions would not be NEMAR's.
- **Switch production directly:** the sending path can be proven on a subdomain, so proving it on staging first costs one phase and risks no outage on the real domain; only moving the apex catch-all to the Worker waits for the cutover.

## Amendment of 2026-12-14: Resend is retired

On 2026-12-14 the owner retired Resend, as the decision above planned after the soak (#1900).
Every message is sent through the `send_email` binding (`EMAIL`), and nothing else.

- There is no fallback.
  A Cloudflare refusal is final, including the four the soak retried once through Resend (`E_RATE_LIMIT_EXCEEDED`, `E_DAILY_LIMIT_EXCEEDED`, `E_ACCOUNT_SUSPENDED`, `E_SENDER_DOMAIN_NOT_AVAILABLE`), so a sign-in code is still never sent twice.
  The announcement Queue keeps retrying its own limit refusals, as decided above.
- `EMAIL_PROVIDER` and `EMAIL_FALLBACK` are removed from the code and from both `[vars]` tables.
  With one provider the switch has one legal value: it guards nothing a typo could reach, and a missing or mistyped value could only stop mail.
  A Worker without the binding sends nothing: `sendEmail` throws `EmailProviderConfigError`, a certain non-delivery, before any call.
- The senders that checked `RESEND_API_KEY` before sending check for the binding instead (`isMailConfigured`).
  Production and staging both bind it, so they send in exactly the cases they did while the key was set: who receives mail, and when, is unchanged, and deleting the key changes nothing.
- The non-production delivery fence (`DEV_EMAIL_ALLOWLIST`, exact addresses) and the production-only admin mail are unchanged.
  Their reason now rests on the staging Worker's live binding, which restricts its senders to `test.nemar.org` but not its recipients.
- No code reads `RESEND_API_KEY`; the owner deletes the secret on production and staging after the release.
  Deleting `RESEND_API_KEY` changes nothing from 0.10.77 on; a Worker rollback past 0.10.77 after the key is deleted stops the mail from every sender that checks `RESEND_API_KEY` (sign-in codes, admin notices), so the key is deleted only after 0.10.77 has settled.
  The test network guard still refuses `api.resend.com`, so no test can reach Resend either.

ADRs 0009, 0044, 0054, 0088 and 0112 name Resend or `RESEND_API_KEY` as the mail path of their time and are not edited; where they describe the provider, this amendment is the current statement.

Tested by `backend/test/email-provider.test.ts` (a refusal is final, with leftover Resend settings in the environment) and `backend/test/email-provider-vars.test.ts` (no provider setting in either `[vars]` table, both bindings and their senders pinned, and no source file reading a Resend setting).

## Receipts

- Epic #1893 and its phase 1 issue #1894; the epic's working notes are in `.context/epic_email_cloudflare.md`.
- `backend/src/services/email.ts` (`resolveEmailProvider`, `sendEmail`), `backend/src/services/inbound-mail.ts`, `backend/wrangler-sccn.toml` (`[[env.dev.send_email]]`, `MAIL_INBOUND`).
- `backend/src/services/email-outbox.ts`, `backend/src/services/email-events.ts`, migrations `0100_broadcast_queue.sql` and `0101_email_delivery_events.sql`.
- Tests: `backend/test/email-provider.test.ts`, `email-send-binding.test.ts`, `broadcast-cloudflare.test.ts`, `inbound-mail.test.ts`, `email-outbox.test.ts`, `email-events.test.ts`.
