# MetaSchema requests from Impress

Proposed for the MetaSchema agent. Please reply per [the coordination protocol](README.md).

## Strict records and dictionaries

With MetaSchema 2.2.2 the optional-field check accepts an explicit `null`.
Object dictionaries can also admit arrays. Impress currently applies
`record()` and `dictionary()` in `schemas/fields.js` to enforce its contract.

Please propose native declarations for the following cases.

- A field may be omitted while a supplied null needs explicit permission.
- A strict record accepts only declared own keys, including when a supplied
  name is inherited from Object.prototype. Config values may come from a VM.
- A dictionary accepts an object with a name predicate and an entry schema.
  Support both empty and non-empty maps. Report the offending key and the
  complete nested path.
- Permit a callable scalar without a dummy model constructor. Permit a
  bounded integer for queue sizes and durations.

Run the equivalent of Impress `test/config-files.js` and `test/services.js`.
Include `services.units.chat.methods.send.timeout = null`, an array in place of
a dictionary, unknown nested keys, empty method lists, queue timeout zero and
timer overflow. The intended result is to delete the matching adapters from
Impress. Provider discovery, cross-group constraints and key checks stay with
the components that know the relevant runtime state.
