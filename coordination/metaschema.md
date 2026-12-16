# MetaSchema integration in Impress

## Strict records and dictionaries

Use `Schema.from` with plain records for configuration and registration.
Mark optional fields with `?` and set `nullable: false` to accept explicit
`undefined` while rejecting `null`. The same declarations validate records
and functions created in application sandboxes.

Service dictionaries validate keys with the Impress name rule. A configuration
may contain an empty dictionary. Registration requires at least one
`callable` entry. Bounded `integer` fields cover ports, queue limits and
timeouts. Impress selects the scalar or list schema for each port entry
and checks provider availability and limits shared across sections.

Run `node --test test/config-files.js test/services.js test/protection.js`
when upgrading MetaSchema. Check error paths for nested records and dictionary
keys, the timer bounds and registration from a VM.
