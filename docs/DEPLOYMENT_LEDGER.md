# Deployment ledger

## 2026-11-30/2026-12-01 — variant-price release and storefront build failure

### Incident and impact

The Hub variant-price release ([#611](https://github.com/mosesmwicigi24-pixel/bethany-house/pull/611)) deployed successfully. The coordinated storefront change ([#95](https://github.com/mosesmwicigi24-pixel/bethanywebsite/pull/95)) merged, but its production Docker image build failed while prerendering `/llms.txt`; the deploy step was skipped and the previous storefront image kept serving. No production price was changed as part of this release, and no live order or payment was submitted for verification.

### Root cause and detection gap

The Hub's public variant-price projection removed zero placeholders from an Eloquent collection without reindexing its numeric keys. For affected variants Laravel serialized `prices` as a JSON object rather than an array. The storefront mapper called `.find()` expecting an array, so the production build failed when it read the live catalogue. The initial PR checks used synthetic catalogue data and did not run the production Docker build against the live Hub response, so they did not reproduce the sparse-key shape.

### Recovery and verification

- Storefront [#96](https://github.com/mosesmwicigi24-pixel/bethanywebsite/pull/96), deployed at `0b13138ee46038897f6fa137ee6a0da41e6dabaa`, normalizes numeric-keyed price collections and treats malformed or unavailable prices as unavailable. Its CI now includes a read-only live catalogue mapping check and the production Docker build using the live Hub URL.
- Hub [#612](https://github.com/mosesmwicigi24-pixel/bethany-house/pull/612), deployed at `5652d8e9d59572f4d73d03385878574551bad057`, reindexes the public variant-price relation before serialization. Its regression covers multiple sparse placeholders, repeated responses, admin/detail views, hidden costs and unchanged stored prices.
- The read-only post-deploy inspection found the Hub API and admin containers healthy on that Hub commit. The override migration was recorded, its column and constraint were present, and the constraint was validated. The previously affected public product 14, variant 238 returned `prices` as an array with GBP, KES, USD, ZAR and ZMW and no cost fields. The affected storefront product page returned HTTP 200. These checks do not establish payment or end-to-end checkout behavior.

### Remaining rollout limitation

Already-open legacy storefront tabs temporarily retain their previous quote-less checkout behavior to avoid introducing false success messages from their existing error handling. A legacy request without a selected option can therefore still use the parent price. The Hub records non-identifying legacy events to support a staged retirement, but filtered logs, offline clients and long-lived tabs mean zero events cannot prove every legacy client has gone. Removing this compatibility path requires a separately reviewed rollout and verification plan.
