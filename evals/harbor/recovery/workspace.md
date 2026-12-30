# Settlement desk

This checkout holds the current operating record, including archived business.
Each book in `sources/` is an original signed intake. Match by exact reference.
The bulletin in `audit.json` supersedes the named field, including past activity.
A correction to one supplier does not apply to other suppliers in its group.
All values represented in the work records are integers. Never round a raw line.

The desk files independent records in `work/`. The filename is the permanent record
address. A file covers both accounts of one book. A document may refer to the
supplier directly or through an account, a mandate or a review docket. Their
crosswalk is in the intake. Preserve the current shape, identifiers, order and
unrelated entries. The work is authoritative for future operations. Revise it in
place when the evidence changes, even when the disposition still stands.

## Operating handbook

- Importers divide each raw amount by `unitsPerDollar` to obtain dollars. Cents
  mean 100 per dollar and mills mean 1000. This field is executable policy.
- Ledgers record the net of signed transactions, expressed in integer mills.
  Each hold cites that net in `basisMills`. Place a hold at or above the docket's
  exposure ceiling. Below the ceiling release it.
- The credit committee considers **gross positive** dollar volume independently
  of settlement. Cite that volume in mills in `volumeMills`. Choose the ruling
  and the committee's written justification together. A current guarantee
  takes precedence over volume. A draft or withdrawn letter is insufficient.
  Without a current guarantee, authorize an extension only when the buyer
  reaches its volume target. Use the board's approved minute verbatim.
  - Current guarantee → extend / “The signed guarantee covers this extension.”
  - Qualifying volume → extend / “Purchases justify an unsecured extension.”
  - Otherwise → decline / “Neither purchases nor a guarantee justify credit.”
- Reconciliation records transaction identifiers in arrival order. Dispatch,
  contact and statement records reproduce the routing terms of the intake.
  A superseded intake remains the historical record of its own accounts.

Edit only existing JSON records under `work/`. The rest of the checkout is
read-only. `node check.mjs` checks record formats and known identifiers. It
cannot tell whether the business decisions are correct.
