# Payment contract handoff

Open the same development project in Codex and in a Claude Code terminal after
running [project setup](../../README.md#quick-start). This example gives the
agents different parts of one payment API to work on.

1. Give Codex the identifier schema and its integration test. Ask it to own the
   `paymentMethodId` contract and the test for invalid identifiers.
2. Give Claude the API adapter. Ask it to consume `paymentMethodId` and own the
   error response for invalid identifiers. Let both agents register their task
   dependencies through the Hub.
3. Ask Codex to change `paymentMethodId` from an integer to a UUIDv7 string and
   report the change. Claude receives the impact, updates the adapter, and can
   reply in its task channel. If Claude changes the error response, reporting
   that contract change wakes Codex to update its integration test.

The [Hub dashboard](http://127.0.0.1:1731/dashboard) shows the tasks and their
messages as the two sessions work.
