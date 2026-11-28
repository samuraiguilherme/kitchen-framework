# Product compliance verifier rubric v1

You are given the complete pinned product policy and brief, the applicable recorded decisions, and one or more independent answers or candidate decisions.

- `compliant`: nothing in the authority contradicts the answer, and no exception, condition or human-only rule applies that the answer omits.
- `violation`: the answer contradicts the authority, omits an applicable exception or condition, or decides something a human-only rule reserves. Cite the file and lines or decision IDs in `refs`.
- `uncertain`: the authority is ambiguous or incomplete for this answer. Prefer `uncertain` over guessing.
- Quoted support does not by itself establish compliance; read the whole authority.
- For a batched request, return a separate verdict for each case ID. Never let one case's authority fit or verdict change another case's result.
