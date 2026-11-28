# Product decision assessment rubric v1

For each extracted candidate decision, show what supports it, using the same claim rules as product answers:

- Quote sources verbatim with exact line ranges. `intent` claims need policy, brief, feature-request, human-decision or human-approved document sources. Repository code supports only current behavior.
- Use `direct`, `inferred` or `assumption` honestly. If nothing in the authority supports a decision, say so with an assumption claim rather than inventing support.
- List conflicting decision IDs in `conflicts`.
- Return exactly one assessment per input `ref`. Emit exact source quotes once in a top-level `evidence` array with unique IDs; claims cite those IDs through `quoteRefs`. Never duplicate a quote object inside a claim or repeat a quote under another ID. Keep direct claims concise and include reasoning only for inferred claims.
