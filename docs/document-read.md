# FLOOR document reads

On the existing session detail route (standalone HTTP or the NOC session
operation), opt in with `format=doc-v1`. Session metadata, filters, record
ordering, pagination and read receipts are unchanged. The default HTML and
`format=text` projections remain available to older clients.

A card body is an ordered array of `document` pieces and inert image
placeholders. A document may have its first page inline or just a descriptor.
Use the same session, `tip`, `tier`, `order`, `errors` and `usage` to retrieve a
piece, passing `line`, the zero-based `card` within that line, the zero-based
`piece`, `revision` and byte `offset` (start at `0`). Do not pass `after` when
reading a piece. Follow `nextOffset` to EOF. A locator can go missing (`404`) or
refer to a changed revision (`409`); in either case refresh the card rather
than assembling pages from disparate versions.

FLOOR never publishes artwork IDs or action tokens in these bodies. A reader
must implement the shared profile's inert image/HTML handling and URL action
policy independently. No document read executes tools or marks a session read.

Local conformance tests use the approved `fixtures/document-read` in the
sibling `refAInery-spec` checkout. The NOC integration checks expect its doc-v1
relay. See the sibling SPEC's `requirements/document-wire-v1.md` for the shared
wire contract.
