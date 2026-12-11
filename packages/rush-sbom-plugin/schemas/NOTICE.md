# Vendored schemas

`bom-1.6.schema.json`, `spdx.schema.json`, and `jsf-0.82.schema.json` accompany
CycloneDX 1.6 and are distributed under the Apache License 2.0, not under this
package's MIT licence. [`LICENSE-APACHE-2.0`](LICENSE-APACHE-2.0) is the full
licence text.

The CycloneDX schemas are © OWASP Foundation. Anders Rundgren developed JSON
Signature Format (JSF) as part of the OpenKeyStore project.

## Where they came from

Each file is a copy of `res/schema/<name>.SNAPSHOT.schema.json` from
[CycloneDX JavaScript Library](https://github.com/CycloneDX/cyclonedx-javascript-library)
10.1.0 (tag `v10.1.0`, commit `85cfb55a09ba12779541ebf391d5d05352095c00`), renamed
to its canonical filename. The library took them from
[CycloneDX/specification](https://github.com/CycloneDX/specification) at commit
`b29bae660048e0ad2fbc5f2972927b442ce951c4`; its `res/schema/README.md` lists the
changes it made to the bom schema.

| file | library file | library SHA-256 | shipped SHA-256 |
|---|---|---|---|
| `bom-1.6.schema.json` | `bom-1.6.SNAPSHOT.schema.json` | `83821ba49aa366ad1f1d16c34837d05edd010f036f652e310db1c77d57b37c58` | `83821ba49aa366ad1f1d16c34837d05edd010f036f652e310db1c77d57b37c58` |
| `jsf-0.82.schema.json` | `jsf-0.82.SNAPSHOT.schema.json` | `8bae002c25e723db7ee1f26afde680ae1a2b1a8f6b4b4b0fd65dc3becb090aae` | `4fb82b04ebd47e073f23cc074f57253badb9be713b05605640c8aa3f029d6d86` |
| `spdx.schema.json` | `spdx.SNAPSHOT.schema.json` | `ea6e844ee6fba1e93473d94834d0ee0996970533497935f932f73d488ffdf4a3` | `ea6e844ee6fba1e93473d94834d0ee0996970533497935f932f73d488ffdf4a3` |

## Changes made here

`jsf-0.82.schema.json` is changed. Its `$comment` no longer carries the JSF
author's contact address, and ends with a sentence that says so and links the
unmodified file. Nothing else differs, and `$comment` takes no part in
validation (JSON Schema draft-07 core, section 9). The other two files are
byte-identical to the library's.

## NOTICE of CycloneDX JavaScript Library 10.1.0

```text
CycloneDX JavaScript Library
Copyright (c) OWASP Foundation. All Rights Reserved.

This product includes software developed by the
CycloneDX community (https://cyclonedx.org/).
```
