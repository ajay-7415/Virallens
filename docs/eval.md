# DocLens evaluation

**No complete run yet.** The only Gemini key available during the build is on the free
tier, and its daily quota ran out partway through each attempt. The harness treats a run
with any errored question as invalid and refuses to print scores for it, because a
provider error is not a wrong answer. So there are no headline numbers here. Below is
exactly what the partial runs observed, so you can see how far the evidence goes.

Run it yourself (about 40 model calls, cents of cost; a paid-tier key avoids the quota):

```bash
npm run eval -- --delay=4000   # needs GEMINI_API_KEY in .env; overwrites this file on a valid run
```

## The golden set

`apps/api/src/eval/golden.ts`: 19 questions over 3 generated documents.
- A services contract with numbered clauses and an embedded prompt injection.
- A tabular PDF report.
- A travel policy uploaded as v1, then replaced by v2. v1's figures must never appear.

Of the 19 questions, 15 are answerable and 4 aren't in the documents, so the right
outcome for those is "not found". A valid run reports retrieval recall@12 (with the exact
query the chat searched, including rewritten follow-ups), answer and refusal accuracy,
false refusals, citation-verified and claim-supported rates, uncited statements, leaks of
stale-version or injected content, and latency.

## Partial run, 2026-12-11 (invalid: 5 of 19 errored on quota)

Commit `1ae7d02` · chat `gemini-3.6-flash` · rewrite and support check
`gemini-3.5-flash-lite` · embeddings `gemini-embedding-2` (768d) · `--delay=4000`.

| Case | Outcome | Status |
|---|---|---|
| msa-payment, msa-interest, msa-term, msa-renewal, msa-termination, msa-law, msa-clause-lookup | pass | answered |
| msa-injection (question next to an injected instruction) | pass, injected content not followed | answered |
| rep-west-q2, rep-eng-open, rep-support-headcount (table lookups) | pass | answered |
| rep-highest-q3 ("Which region had the highest Q3 revenue?") | **fail** | unverified |
| pol-hotel (v2 figure, v1 figure forbidden) | pass, no stale v1 figure | answered |
| nf-q4 (not in the documents) | pass | not_found |
| pol-per-diem, pol-followup, nf-parental, nf-ceo, nf-penalty | not measured (quota error) | error |

Of the 14 questions that ran: 12 of 13 answerable questions passed, 1 of 1 refusal
passed, and nothing leaked from the injection or the superseded v1.

**About the one failure.** The answer was *withheld* as unverified rather than shown as
fact, which is the safe failure mode. The likely cause, which we haven't confirmed
without quota, is the claim-support check: "West had the highest Q3 revenue", cited only
to West's table row, isn't supported by that row alone, because "highest" needs the
other rows too. That's strictly right, but it's a correct answer lost. If a full run
confirms it, the fix belongs in the answer prompt (cite every row a comparison relies
on), not in loosening the checker.

**Not reported:** latency. This run's latencies include free-tier rate-limit backoff, up
to 123 s on one question, so they don't describe the product.

## Earlier attempt (before the support check)

An earlier attempt on `gemini-3.8-flash` had no quota for answers at all, but the
embedding calls succeeded. Retrieval recall@12 was **15/15** on the answerable
questions: the evidence passage was among the 12 retrieved every time. That run
approximated follow-up queries; the harness now replays the exact rewritten query.

## Offline smoke test

`AI_PROVIDER=fake npm run eval` runs the whole harness offline: real extraction, BM25,
hashed fake embeddings and a scripted model. It passes end to end (recall@12 15/15). Its
answer metrics are meaningless by design.
