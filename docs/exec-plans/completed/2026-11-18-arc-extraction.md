# Arc job extraction

## Objective

Extract complete Arc job descriptions from its public job-post API.

## Scope and out of scope

- Register Arc detail URLs and extract validated API responses, preserving metadata.
- Do not alter existing listing checkpoints.

## Verification path

- Exercise URL validation, extraction, identity checks, errors, and integration wiring.
- Run typecheck, Biome, and the default Node suite.
- Verify the supplied Seez listing against the live public API.

## Risks and blockers

- The supplied page and API example refer to different jobs; derive the API key from the page URL.
- Arc responds with HTTP 409 for a nonexistent key; do not infer a stale listing from that response.

## Progress log

- 2026-11-18: Implemented Arc API extraction and registry integration. A live request extracted the Seez job with matching identity. Typecheck, Biome, all 576 default tests, and all 41 queue tests passed.

## Open decisions

- None.
