# Coordination for Impress #2030

These documents capture the original requests for neighboring projects.
Impress now requires Metacom server preparation and reply draining.

| Owner                       | Request                                                             | State            |
| --------------------------- | ------------------------------------------------------------------- | ---------------- |
| Metacom                     | [Server preparation, discovery and response completion](metacom.md) | Required         |
| MetaSchema                  | [Strict records and dictionaries](metaschema.md)                    | Proposed         |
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
   Switch the Metacom manifest and lockfile back to a published npm version
   once the required capabilities ship. Remove `--allow-git=root` from the
   CI install command and update the README at the same time.

Current Metacom reference is [#573](https://github.com/metarhia/metacom/pull/573),
branch `xxii-unified`, lockfile revision `6e70f6f0b7e10d37e5e33fe4cabea51e9efab002`.
Refresh that revision deliberately when accepting another change.
