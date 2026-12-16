# Coordination for Impress #2030

These documents capture the original requests for neighboring projects.
Impress requires Metacom server preparation and reply draining, as well
as strict record and dictionary validation in MetaSchema.

| Owner                       | Request                                                             | State            |
| --------------------------- | ------------------------------------------------------------------- | ---------------- |
| Metacom                     | [Server preparation, discovery and response completion](metacom.md) | Required         |
| MetaSchema                  | [Strict records and dictionaries](metaschema.md)                    | Required         |
| Metautil                    | [Cancellable queue](metautil.md)                                    | Proposed         |
| GlobalStorage and XXII.chat | [Storage and server integration](integration.md)                    | Check on upgrade |

## How to work in parallel

Use the shared local coordination directory for active proposals, replies
and integration results when it is available. Keep local reports out of
this repository.

1. For a ready change, test the reported revisions together in a temporary
   consumer installation. Check what the application actually resolves with
   `require.resolve('metacom')`. Run Impress `npm test`, then XXII.chat
   `npm run types` and `npm run test:backend`. Record the SHAs and any failing
   command in the response.
2. Impress removes the corresponding local implementation once these tests
   pass. Keep Impress work together in [#2030](https://github.com/metarhia/impress/pull/2030).
   Switch each Git dependency back to npm in the manifest and lockfile
   once the required capabilities ship. Update the README and remove
   `--allow-git=root` from CI when the last Git dependency is gone.

Current Metacom reference is [#573](https://github.com/metarhia/metacom/pull/573),
branch `xxii-unified`, lockfile revision `6e70f6f0b7e10d37e5e33fe4cabea51e9efab002`.
Refresh that revision deliberately when accepting another change.
