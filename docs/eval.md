# DocLens evaluation

**Not yet run against Gemini.** The environment this was built in had no Gemini API key,
and we won't publish numbers we didn't measure.

Run it yourself (about 20 model calls, cents of cost):

```bash
npm run eval      # needs GEMINI_API_KEY in .env; overwrites this file with results
```

The golden set (`apps/api/src/eval/golden.ts`) is 19 questions over generated documents: a
contract with numbered clauses and an embedded prompt injection, a tabular PDF report, and
a travel policy uploaded as v1 then v2. It reports retrieval recall@12, answer accuracy,
refusal accuracy, false refusals, citation-verified rate, uncited statements, leaks of
stale-version or injected content, and latency.

A harness smoke test with the offline fake provider (`AI_PROVIDER=fake npm run eval`)
passes end to end. Its retrieval recall@12 is 15/15, which exercises real extraction and
BM25 but only hashed fake embeddings. Its answer metrics are meaningless by design.
