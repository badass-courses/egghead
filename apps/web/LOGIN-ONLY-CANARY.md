# Existing-member magic-link canary

This is a **default-off, local-proven policy**, not permission to deploy or change credentials. It does not change beta, commerce, the content reader, or the default production auth policy.

## Policy

`EGGHEAD_LOGIN_ONLY_CANARY=1` selects the fence in production or local Docker. Other values, beta and local-on-Vercel leave this fence off. Restart the process when changing environment configuration; this is not a mutable per-request rollout switch.

When selected:

- Auth.js registers only Postmark, even if GitHub credentials exist. The own form uses the same strict provider and never issues reclaim allowances or lifts suppression.
- Both initial requests and verified callbacks require an existing exact email identity and current suppression clearance. A link issued before erasure or user removal cannot establish a new session. Session reads recheck suppression without revoking stored rows.
- The existing constrained auth facade refuses account creation, profile mutation and, for this policy, account linking. It uses `AUTH_DATABASE_URL`, never the content reader, for token/session and email-verification writes. The existing 15 prepared SQL shapes and their argument checks are unchanged.
- Token consumption uses the existing exact-pair SELECT/DELETE capabilities. Only a successful one-row deletion wins. The published adapter's 90-second repeated-click behavior remains unchanged outside this policy.
- Auth.js logs only fixed messages. Own-form errors discard private causes before the server-action error surface. Disabled delivery cannot print a full email body or magic link in this mode. Nonessential anonymous-progress and reclaim callbacks do not run.

A missing secret, suppression key, mail configuration or constrained writer refuses operations; it never falls back to standard auth. The writer must use a different database identity on the same host/database as the content reader. That check proves configuration separation, not deployed SQL grants.

## Local proof

`pnpm auth:wiring:contract` runs the actual assembled application route/provider/callback and own-form flow with synthetic identities. Only Next platform context, SQL transport and outgoing HTTP are replaced. It covers existing/unknown/suppressed identities, previously issued links, deletion races, replay, missing configuration, private SQL/provider errors, GitHub absence, standard off-mode and unchanged beta behavior. No live identities or mail services are used.

`LOGIN_CANARY_MYSQL_URL=<new-loopback-root-URL>/login_canary_test pnpm auth:canary:mysql` is a separate physical MySQL proof. It refuses a remote host or an existing database. Use only a disposable suite-owned MySQL server. It creates synthetic schema, a SELECT-only reader and a separate narrowly granted auth user; external mail remains replaced. It follows the actual callback and session through real MySQL and proves reader writes fail. Destroy the owned disposable server after checking the result. This is not a live permissions, TLS, Vitess or delivery proof.

## Separate deployment prerequisites

Before any credential or flag change, the owner must authorize deployment and have the custodian provide `AUTH_SECRET`, the approved Rails-compatible suppression HMAC key, a distinct `AUTH_DATABASE_URL`, and Postmark sender/key with `SEND_EMAILS=true`. Keep `DATABASE_URL` on the existing SELECT-only identity. Prove both URLs target the intended database and use verified remote TLS. Read back actual table/column grants and exercise the required statements on the approved target; do not infer grants from these local fixtures. No User INSERT, account linking or suppression UPDATE is needed by the canary.

The owner must approve the destination, canonical auth URL/cookies and traffic scope; verify the real provider list, authorized full callback/session and closed logs before widening traffic. Real mail delivery, deployed permissions/schema/TLS, secret custody and explicit production authorization remain separate gates. Do not deploy this by setting beta runtime or the beta auth flag. Turning this new flag off returns the prior standard policy; it is **not** an emergency all-auth kill switch. A rollback requiring authentication to remain closed must keep its traffic fence, rather than assume off-mode closes standard production auth.
