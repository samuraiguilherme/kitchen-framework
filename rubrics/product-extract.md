# Product decision extraction rubric v1

List every product decision the candidate makes: any statement of what the product should do, for whom, under which rules, permissions, limits, prices, defaults, wording or behavior, including decisions stated in passing. Technical implementation choices that do not change product behavior are not product decisions.

- One entry per decision. `location` is the exact path and one-based line range of the sentence or clause that makes it, with its text copied verbatim. Keep spans tight.
- Quote the whole clause that makes a decision. Never split one decision across several entries: "Guests can join a meeting by phone or by video link." is one decision, not "Guests can join a meeting" plus "by phone or by video link". Two entries may share a sentence only when it makes two separate decisions.
- Classify `topic` with the policy taxonomy and state a short normalized `subject`.
- In a completeness pass you receive the candidate and an earlier list. Return only decisions missing from that list in `omitted`, and leave `decisions` empty.
