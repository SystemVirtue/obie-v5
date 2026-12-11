# Private R2 media gateway

`djamms-r2-gateway` is the only public HTTP path to the `djamms-v1` bucket.
The bucket's `r2.dev` endpoint and its direct custom-domain binding must both
be disabled; `cloudflare.djamms.app` is attached to this Worker instead.

## Authorization

Supabase Edge Functions mint short-lived ECDSA P-256 URLs only after their
existing guest-session, signed-in Admin, or active Player endpoint checks.
The signature covers the expiration, canonical origin, and exact R2 object key.
The Worker rejects unsigned, expired, malformed, or wrong-origin requests and
supports `GET`, `HEAD`, and byte ranges.

Persist only canonical, unsigned URLs and the bucket/object-key identity.
Never write a signed URL to a database row, application log, or Worker secret.
The P-256 PKCS#8 private key belongs only in the Supabase
`R2_URL_SIGNING_PRIVATE_KEY` Edge Function secret. The matching base64-encoded
SPKI public key and `R2_URL_SIGNING_ORIGIN=https://cloudflare.djamms.app` are
Worker configuration values; the public key is not secret.

## Verification and cutover

Run the signing/gateway tests with:

```sh
deno test supabase/functions/_shared/r2-signing.test.ts \
  supabase/functions/_shared/r2-gateway.test.ts
```

Before reopening production, verify all of the following:

1. The Worker has its `BUCKET` R2 binding and signing configuration.
2. The R2 custom domain and `r2.dev` domain are disabled on the bucket.
3. `cloudflare.djamms.app` is attached to the Worker and reports active.
4. Unsigned `GET` and `HEAD` requests return `403`; signed `GET`, `HEAD`, and
   Range requests succeed through the custom hostname.
5. Player, guest Kiosk, legacy Kiosk, and Admin media-library flows work.
6. No app stores signed URLs; canonical URLs fail when requested directly
   without a signature.

Do not treat Worker HTTP privacy as protection for the S3-compatible API. R2
access-key rotation is a separate follow-up task and remains outstanding until
the exposed credentials are rotated.
