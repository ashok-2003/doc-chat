# Retrieval quality components for a "chat with your documents" app (as of 2026-12-10)

Scope: embedding models, rerankers, hybrid fusion, query-side techniques, answerability/abstention with verifiable citations, and retrieval evaluation. Product lens: long PDFs with tables and exact terms ("clause 14.2", invoice IDs); a wrong answer is worse than no answer; TypeScript/Node with Postgres or LanceDB; about $2/day AI budget; mostly English, some Hindi.

Unless a line says otherwise, every price below was read from the cited page on **2026-12-10**. Vendor benchmark numbers are self-reported and flagged as such.

## 1. Embedding models: quality vs cost vs latency, multilingual, TS usability

### Takeaway
At late-2026 prices the embedding bill barely matters for this budget. The candidates are cheap (Voyage 4 family at $0.02 to $0.12 per 1M tokens with 200M free tokens; Gemini Embedding 2 at $0.20, or $0.10 batch; gemini-embedding-001 at $0.15 with a free tier). In the one independent multi-domain test found (it includes a contracts set), the top group (Voyage 4 Large, Cohere Embed 5 Pro/Fast, Gemini Embedding 2, Voyage 4) is statistically tied. OpenAI text-embedding-3 is clearly behind. The best value pick for this app is **voyage-4** or **voyage-4-lite** (quality near the top, very cheap, 200M free tokens, shared embedding space so you can upgrade later without re-indexing). **Gemini Embedding 2** is the pick if multilingual (Hindi) quality or a single Google vendor matters most. **EmbeddingGemma** via Transformers.js is the zero-cost local fallback.

### Cited Findings

**Google Gemini**
- `gemini-embedding-2`: listed "Stable", latest update April 2026. Up to 8,192 input tokens (longer input is **silently truncated**). Output 128 to 3072 dims via Matryoshka (MRL); 768/1536/3072 recommended. Truncated dims are auto-normalized. Multimodal: text, image, video, audio, PDF (up to 6 pages per request). "Over 100 languages." It has **no `task_type` field**: you put task prefixes in the text instead (query: `task: search result | query: {content}`, document: `title: {title} | text: {content}`). — [Google AI Studio embeddings docs](https://aistudio.google.com/docs/embeddings)
- `gemini-embedding-001`: Stable, June 2025. **2,048 max input tokens**, 128 to 3072 dims (MRL). You must normalize non-3072 outputs yourself. Supports `taskType`: `RETRIEVAL_QUERY`, `RETRIEVAL_DOCUMENT`, `QUESTION_ANSWERING`, `FACT_VERIFICATION`, `CODE_RETRIEVAL_QUERY`, `SEMANTIC_SIMILARITY`, `CLASSIFICATION`, `CLUSTERING`. — [Google AI Studio embeddings docs](https://aistudio.google.com/docs/embeddings)
- MRL quality curve on the docs page (model not named; most likely 001): MTEB 68.16 at 2048 dims, 68.17 at 1536, 67.99 at 768, 67.55 at 512, 66.19 at 256, 63.31 at 128. **768 dims loses about 0.2 points against 1536.** — [Google AI Studio embeddings docs](https://aistudio.google.com/docs/embeddings)
- Prices (paid tier, per 1M input tokens): gemini-embedding-2 text **$0.20** (batch $0.10), image $0.45, audio $6.50, video $12.00. gemini-embedding-001 **$0.15** (batch $0.075). Both models are listed as free on the Free Tier; Batch is not available on the free tier. — [Google AI Studio pricing](https://aistudio.google.com/docs/pricing)
- MTEB (Multilingual) mean (task): **Gemini Embedding 2 69.9** vs gemini-embedding-001 68.4. MTEB Code: 84.0 vs 76.0. ViDoRe v2 (text to document-page retrieval) nDCG@10: 64.9 vs Voyage Multimodal 3.5 at 65.5. — [Google DeepMind model page](https://deepmind.google/models/gemini/embedding/); paper [arXiv 2605.27295](https://arxiv.org/abs/2605.27295) (May 2026)
- Gemini Embedding 2 launched in public preview as `gemini-embedding-2-preview` on 2026-03-10. This comes from an AI-assisted news piece that also misreports the MTEB number, so treat the date as approximate. — [NYU Shanghai RITS](https://rits.shanghai.nyu.edu/ai/google-launches-gemini-embedding-2-its-first-multimodal-embedding-model/)
- TS: `@google/genai` → `ai.models.embedContent({ model, contents, config: { taskType, outputDimensionality } })`. `taskType` applies to 001 only. — [Google AI Studio embeddings docs](https://aistudio.google.com/docs/embeddings)

**Voyage AI (MongoDB)**
- Current text models (per 1M tokens): **voyage-4-large $0.12, voyage-4 $0.06, voyage-4-lite $0.02, voyage-context-4 $0.12**, voyage-code-4 $0.12. Each includes **200M free tokens**. voyage-law-2 / voyage-finance-2 cost $0.12 with 50M free. Older models (voyage-3.5 $0.06, voyage-3.5-lite $0.02, voyage-context-3 $0.18, voyage-3-large $0.18) get no free tokens. The Batch API is **33% off** with a 12-hour window; free tokens don't apply to batch. — [Voyage pricing](https://docs.voyageai.com/docs/pricing)
- The Voyage 4 family (voyage-4-large, voyage-4, voyage-4-lite, plus open-weights voyage-4-nano) was released **2026-01-15**. The models **share one embedding space**: you can index with voyage-4-large and query with voyage-4 or voyage-4-lite. Moving from Voyage 3.x needs re-embedding. — [Vercel AI Gateway: voyage-4](https://vercel.com/ai-gateway/models/voyage/voyage-4); [MongoDB update](https://www.mongodb.com/products/updates/the-voyage-4-series-now-available)
- Voyage's own RTEB claim (self-reported): voyage-4-large beats Gemini Embedding 001 by 3.87%, Cohere Embed v4 by 8.20% and OpenAI v3 Large by 14.05%. An independent small test found a much smaller gap: Recall@10 0.89 (voyage-4-large) vs 0.86 (OpenAI 3-large) vs 0.85 (Cohere embed-v4). — [Techsy comparison](https://techsy.io/en/blog/voyage-vs-openai-vs-cohere-embeddings)

**Independent multi-domain test (most relevant evidence found)**
- AIMultiple embedding leaderboard (dated 2026-10-01, updated 2026-12-04). Setup: 200 questions, 50 per domain, over finance annual reports (FinQA), **CUAD contracts**, IBM TechQA technotes and PubMed, 341k passages truncated to 256 tokens. nDCG@10: Voyage 4 Large 0.851, Cohere Embed 5 Pro 0.850, Cohere Embed 5 Fast 0.839, Gemini Embedding 2 0.830 (best recall@10 at 96.5%), Voyage 4 0.829, Voyage 4 Lite 0.793, Gemini Embedding 001 0.785, Cohere Embed v4.0 0.772, Codestral Embed 0.766, OpenAI text-embedding-3-large 0.704, Mistral Embed 0.687, OpenAI 3-small 0.657, BGE-M3 (dense) 0.614. **No significant difference among the top group (Voyage 4 Large through Gemini 001) after multiple-comparison correction.** 95% CIs are about ±0.035 (e.g. Voyage 4 Large 0.817 to 0.884). Workload cost for the same corpus: Voyage 4 $1.87, Gemini Embedding 2 $6.68, Voyage 4 Lite $0.62, OpenAI 3-small $0.60. — [AIMultiple](https://aimultiple.com/embedding-models)

**OpenAI**
- text-embedding-3-small **$0.02** and text-embedding-3-large **$0.13** per 1M tokens. No new OpenAI embedding model was found in 2026. — [OpenAI model page 3-small](https://developers.openai.com/api/docs/models/text-embedding-3-small); [3-large](https://developers.openai.com/api/docs/models/text-embedding-3-large)
- Batch is half price (e.g. 3-large $0.065/M). — [OpenRouter batch listing](https://openrouter.ai/openai/text-embedding-3-large%3Abatch) (aggregator)

**Cohere**
- Embed v4: about **$0.12/1M tokens**, 128K-token input, per aggregators and AWS Marketplace. Cohere's own pricing page lists no number. — [OpenRouter Embed v4](https://openrouter.ai/cohere/embed-v4); [cohere.com/pricing](https://cohere.com/pricing) (shows no Embed price)
- **Embed 5** (GA around 2026-10-01; sources give Sep 30, Oct 1 and Oct 8): Pro **$0.12/M**, Fast **$0.08/M**, 128K context, multimodal, shared embedding space between Pro and Fast. Claimed largest gains for Pro are in Farsi (+13), Telugu (+12) and **Hindi (+12)**. Another review notes Gemini Embedding 2 leads on several languages in Cohere's own tables. All secondary sources. — [MarkTechPost](https://www.marktechpost.com/2026/10/01/cohere-releases-embed-5/); [eesel.ai](https://www.eesel.ai/blog/cohere-embed-5); [The New Stack](https://thenewstack.io/cohere-embed-pro-fast/)

**Jina (now Elastic)**
- Elastic completed its acquisition of Jina AI in October 2025. The standalone Jina API keeps running with token-credit pricing (secondhand source). — [usagepricing.com](https://usagepricing.com/blueprint/jina-ai)
- Current models on the Elastic Inference Service: jina-embeddings-v5-text-small and -nano, v5-omni-small and -nano, jina-embeddings-v3, plus rerankers jina-reranker-v3.5, v3, v2-base-multilingual and m0. Pricing is consumption-based; no per-token figure is published there. — [Elastic Jina models](https://www.elastic.co/jina-search-models); [jina-embeddings-v5-text blog](https://www.elastic.co/search-labs/blog/jina-embeddings-v5-text)

**Mistral**
- mistral-embed: **$0.10/1M**, 8K context. — [Mistral model card](https://docs.mistral.ai/models/model-cards/mistral-embed-23-12); [OpenRouter](https://openrouter.ai/mistralai/mistral-embed-2312)

**Open models runnable in Node (Transformers.js / ONNX)**
- **EmbeddingGemma** (released 2025-09-04): 308M params, **2K-token context**, 768 dims with MRL to 512/256/128, 100+ languages. "Highest-ranking text-only multilingual embedding model under 500M" on MTEB at release. Node: `npm i @huggingface/transformers`, model `onnx-community/embeddinggemma-300m-ONNX`, dtype `fp32`, `q8` or `q4` (**fp16 not supported**). Required prefixes: query `task: search result | query: `, document `title: none | text: `. Medical-domain NDCG@10 (MIRIAD): base 0.834 vs Qwen3-Embedding-0.6B 0.849. — [Hugging Face blog](https://huggingface.co/blog/embeddinggemma); [ONNX model card](https://huggingface.co/onnx-community/embeddinggemma-300m-ONNX)
- **Qwen3-Embedding-0.6B**: 1024 dims, 32K sequence length. Transformers.js build `onnx-community/Qwen3-Embedding-0.6B-ONNX` (fp32/fp16/q8). In Qdrant's ONNX export, pooling and normalization are not in the graph. — [Qwen model card](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B); [onnx-community build](https://huggingface.co/onnx-community/Qwen3-Embedding-0.6B-ONNX); [Qdrant ONNX](https://huggingface.co/Qdrant/Qwen3-Embedding-0.6B-onnx)
- **BGE-M3**: Transformers.js-ready `Xenova/bge-m3` (feature-extraction pipeline). — [Xenova/bge-m3](https://huggingface.co/Xenova/bge-m3). It scored 0.614 nDCG@10 (dense only) in the AIMultiple test above.
- MTEB leaderboard state (secondary guides; versions are mixed and one table is internally inconsistent). Earlier 2026: gemini-embedding-001 led MTEB English at 68.32, and Qwen3-Embedding-8B scored 70.58 on multilingual. An October 2026 snapshot reportedly has Qwen3-Embedding-8B at 75.23 (English v2) and Microsoft harrier-oss-v1-27b leading multilingual v2 at 74.27. — [Modal MTEB article](https://modal.com/blog/mteb-leaderboard-article); [PremAI 2026 ranking](https://blog.premai.io/best-embedding-models-for-rag-2026-ranked-by-mteb-score-cost-and-self-hosting); [awesomeagents April 2026](https://awesomeagents.ai/leaderboards/embedding-model-leaderboard-mteb-april-2026/). Not verified on the live leaderboard.

### Inferences
- **Cost is not the constraint.** A 100-page contract or report is roughly 50k to 75k tokens (assumes about 500 to 750 tokens per page). Embedding it costs about $0.003 to $0.0045 with voyage-4, $0.001 to $0.0015 with voyage-4-lite, or $0.010 to $0.015 with gemini-embedding-2. Voyage's 200M free tokens cover roughly 3,000 such documents. Query embeddings are negligible. The $2/day goes on LLM calls (generation, contextualization, judging), not embeddings.
- **Recommended pick: voyage-4 (or voyage-4-lite) at 1024 dims.** It sits in the statistically tied top group on a test that includes contracts, costs about 3.5x less than Gemini Embedding 2 for that workload, and the shared space lets you re-embed only the documents (voyage-4-large) later while keeping cheap query embeddings. TS: REST, the `voyageai` npm package, or the Vercel AI SDK/Gateway.
- **Pick Gemini Embedding 2 instead if** Hindi or mixed-language documents become common (69.9 MMTEB, the best verified multilingual number here), if you want page-image embeddings of scanned PDF pages (ViDoRe v2 64.9), or if you want one Google bill. Budget $0.20/M and remember there is no `taskType`: prefixes go in the text.
- **Avoid gemini-embedding-001 for long chunks.** Its 2,048-token input cap clashes with parent/small-to-big chunking and table-heavy chunks. Its free tier is attractive for a demo, though. Check the free-tier data-use terms before putting users' private contracts through it; not verified here.
- **OpenAI text-embedding-3-small is cheap but measurably worse** (0.657 vs 0.829 nDCG@10 for voyage-4 at a similar workload cost). There is no reason to choose it unless the stack is OpenAI-only.
- **Local fallback (zero API cost):** EmbeddingGemma q8 in Node. Expect lower quality and a 2K-token context; CPU latency was not measured here. Qwen3-Embedding-0.6B is the stronger small open option if 32K context matters, at about twice the size.
- **voyage-context-4** ($0.12/M) is the "contextual embeddings without an LLM call" option; see section 3. Its API details weren't fetched in this session.

### Gaps
- No primary source for Cohere's official Embed v4 / Embed 5 prices (cohere.com/pricing shows none). Figures are from aggregators and news.
- No verified latency numbers for the embedding APIs, and no CPU latency for Transformers.js models in Node.
- Voyage 4 multilingual/Hindi quality was not found in a primary source.
- Jina standalone API prices for v5 models and rerankers were not found in a primary source.
- Live MTEB leaderboard values were not fetched directly; leaderboard snapshots in secondary blogs disagree.

## 2. Rerankers: price, latency, quality evidence, TS usability

### Takeaway
A cross-encoder reranker over the top 50 to 100 fused candidates is the single highest-leverage quality step. Anthropic's contextual retrieval tests cut the remaining failures by about a third with it, and Voyage reports +6% to +20% nDCG@10 over first-stage retrieval. **Voyage rerank-3-lite ($0.02/M) or rerank-3 ($0.05/M, 200M free tokens for new users)** is the best value pick. **zerank-2 ($0.025/M)** is attractive because it outputs *calibrated* 0-1 scores, which matters for abstention thresholds. Cohere Rerank 4 is good but priced per search ($2.00 to $2.50 per 1k), which is 2 to 6x more per query at this scale. LLM-as-reranker is viable in 2026 but adds refusals and latency.

### Cited Findings
- **Voyage rerank-3 / rerank-3-lite** (released **2026-09-30**): $0.05 and $0.02 per 1M tokens, the same as rerank-2.5. "First 200M tokens are free" for new users. 32K context. Instruction-following kept from 2.5. Vendor-reported NDCG@10 over 95 datasets, averaged across four first-stage retrievers: rerank-3 is **+2.72% vs Cohere Rerank v4.0 Pro**, +5.74% vs Rerank 4 Fast, +3.02% vs Qwen3-Reranker-8B and +0.96% vs rerank-2.5; rerank-3-lite is +2.23% vs Cohere Pro. Long documents (LongEmbed): rerank-3 +13.84% vs Cohere Pro. Multilingual (51 datasets, 31 languages): +1.19% vs Cohere Pro. Gain over first stage alone: **+20.33% (BM25), +16.67% (OpenAI 3-large), +6.38% (voyage-4-large)**. — [Voyage blog, rerank-3](https://blog.voyageai.com/2026/09/30/rerank-3/) (vendor benchmark)
- Voyage request limits: up to 1,000 documents per request, 600K total tokens. Billing tokens = (query tokens × number of docs) + sum of doc tokens. Results come sorted by `relevance_score`. **The docs state no score range and give no threshold guidance.** The TS `voyageai` npm package exposes rerank. — [Voyage reranker docs](https://docs.voyageai.com/docs/reranker); [Voyage pricing](https://docs.voyageai.com/docs/pricing)
- **Cohere Rerank 4 Pro / Fast** (released **2025-12-11**): 32K context, which Oracle says is up from 4K in v3.5 (VentureBeat says "four-fold", so the 3.5 baseline is disputed). 100+ languages. Reranks semi-structured JSON, and per Oracle also tables and code. Cohere calls it "self-learning" (tunable without annotations). — [Oracle docs](https://docs.oracle.com/iaas/Content/generative-ai/cohere-rerank-4-0.htm); [VentureBeat](https://venturebeat.com/ai/coheres-rerank-4-quadruples-the-context-window-to-cut-agent-errors-and-boost); [Vercel listing](https://vercel.com/ai-gateway/models/rerank-v4-pro)
- Cohere prices: Rerank 4 Pro **$2.50 per 1,000 searches** and Fast **$2.00 per 1,000** (aggregators; some aggregators mislabel these as per-1M-token prices). Cohere's pricing page defines a search unit as "one query with up to 100 documents", and says documents over 500 tokens (including the query) are split and each chunk counts as a separate document. Trial keys are free but rate-limited and not allowed for production. — [OpenRouter Rerank 4 Pro](https://openrouter.ai/models/cohere/rerank-4-pro); [Puter pricing guide](https://developer.puter.com/tutorials/cohere-api-pricing/); [cohere.com/pricing](https://cohere.com/pricing)
- **ZeroEntropy zerank-2**: **$0.025 / 1M tokens**. Outputs a **calibrated 0-1 relevance score plus a per-call confidence statistic**, and ZeroEntropy positions the score as a calibrated binary classifier. Open weights are **CC-BY-NC-4.0** (commercial use only via API or marketplaces). zerank-1-small is Apache-2.0. — [ZeroEntropy rerankers page](https://www.zeroentropy.dev/rerankers/); [calibrated classifier article](https://www.zeroentropy.dev/articles/smarter-context-compression-for-llm-pipelines-zerank-2-as-a-calibrated-classifier/); [HF zerank-2](https://huggingface.co/zeroentropy/zerank-2); [open-source alternatives article](https://www.zeroentropy.dev/articles/open-source-alternatives-to-cohere-rerank)
- **Jina**: jina-reranker-v3.5 is the newest. Elastic says it beats v3 by 50%+ on case law and is a drop-in replacement for v3. — [Elastic Jina models](https://www.elastic.co/jina-search-models)
- Latency (secondary blogs, inconsistent setups): Jina Reranker v3 about 188 ms at 81.33% Hit@1; zerank-2 about 265 ms; Cohere Rerank 4 Pro about 614 ms; Voyage rerank-2.5 about 613 ms. One study measured Voyage rerank-2.5 median latency at about 330 to 470 ms for K=50 to 100, with occasional provider-side spikes. — [alatirok 2026](https://alatirok.com/best-reranker-model-2026/); [AIMultiple rerankers](https://aimultiple.com/rerankers); [arXiv 2511.09545](https://arxiv.org/pdf/2511.09545)
- **LLM / "decision model" as reranker** (arXiv, 2026-11-25): the best decision models (Perplexity Decider v1.2/v1.3) match Voyage Rerank 3 and Cohere Rerank 4 Pro (nDCG@10 0.540) "at 20 to 45% of their cost". They lead on reasoning-heavy queries but trail by 0.02 on BEIR. Pricing is typically $0.01 to $0.10 per 1M input tokens. Downsides: Google's content filter blocked 6.8% of queries to Gemini Decision 1, and GPT-6 Luna refused 2.4%. Single author, no latency reported. — [arXiv 2611.35121](https://arxiv.org/abs/2611.35121)
- Google's Vertex AI RAG Engine "LLM Re-Ranker" was built on the sufficient-context research (section 5). — [Google Research blog](https://research.google/blog/deeper-insights-into-retrieval-augmented-generation-the-role-of-sufficient-context/)
- **TS usability:** the Vercel AI SDK has a `rerank()` function, e.g. `cohere.reranking('rerank-v3.5')` from `@ai-sdk/cohere`, with `rerank-v4.0-pro`/`-fast` in later docs. Voyage works through the AI Gateway as `voyage/rerank-2.5`. — [AI SDK reranking docs (ai@7)](https://app.unpkg.com/ai@7.0.173/files/docs/03-ai-sdk-core/31-reranking.mdx); [Vercel AI Gateway reranking](https://vercel.com/docs/ai-gateway/capabilities/reranking)
- LanceDB's model-based rerankers (Cohere, cross-encoder, ColBERT) are **Python-only**. In TypeScript you implement the reranker interface yourself, or call the rerank API after retrieval. — [LanceDB reranking docs](https://docs.lancedb.com/reranking)

### Inferences
- **Cost per query at this scale:** reranking 50 candidates of about 400 tokens with a 20-token query is about 21k billable tokens. That is about $0.0004 with rerank-3-lite, about $0.001 with rerank-3, and about $0.0005 with zerank-2. Cohere Rerank 4 Pro is $0.0025 per search, and long chunks may count as several documents under the 500-token rule. Even at 1,000 queries/day, Voyage-lite costs about $0.40/day, and the 200M free tokens cover roughly 9,000+ rerank-3 queries.
- **Recommended pick: Voyage rerank-3-lite** to start; switch to rerank-3 if the golden set shows a gain. The 32K context lets you rerank parent sections and table chunks without truncation. Keep the Voyage key and bill shared with embeddings. **Alternative: zerank-2** if threshold-based abstention is central, since calibrated scores make one global threshold more meaningful across queries. Validate that on your own golden set; it's a vendor claim.
- Use an LLM reranker only if the golden set shows reasoning-heavy failures that a cross-encoder misses. Its refusal and filter rates are a problem for contracts and medical/HR policies.
- Score thresholds are not portable across vendors or versions. Calibrate on your own answerable and unanswerable queries (section 6).

### Gaps
- No independent, same-harness latency benchmark of Voyage rerank-3, Cohere Rerank 4 and zerank-2 under realistic concurrency.
- No independent quality comparison of rerank-3 vs Cohere Rerank 4 (all margins are Voyage's).
- Mixedbread mxbai-rerank-large-v2 and BGE reranker: no current price, latency or license data gathered (they appear only as baselines in Voyage's eval).
- Cohere's official per-search prices were not visible on cohere.com/pricing.

## 3. Hybrid search (BM25 + vector), fusion method, and Anthropic's Contextual Retrieval

### Takeaway
Add BM25 alongside vectors. It is cheap insurance for exact terms (clause numbers, invoice IDs), and Anthropic measured it reducing failures beyond contextual embeddings alone. Use **RRF as the zero-tuning default**. Once you have about 40+ labeled queries, a tuned convex (weighted) combination can beat RRF and generalizes better than a tuned RRF. Contextual Retrieval stacks up: contextual embeddings (-35% failures), + contextual BM25 (-49%), + rerank (-67%). For long PDFs, though, the per-chunk LLM cost grows roughly with doc_length² / chunk_size, so use a cheap model with caching or cheaper context headers.

### Cited Findings
- **Anthropic Contextual Retrieval** (2024-09-19): top-20 retrieval failure rate (1 − recall@20) was 5.7% baseline, **3.7% with contextual embeddings (−35%)**, **2.9% with contextual embeddings + contextual BM25 (−49%)**, and **1.9% when reranked (−67%)**. Gemini (Text 004) and Voyage embeddings were the most effective. Reranking took the top 150 down to the top 20, using Cohere's reranker; passing 20 chunks beat 5 or 10. One-time cost about **$1.02 per 1M document tokens** with Claude 3 Haiku plus prompt caching, assuming 800-token chunks, 8k-token docs, 50-token instructions and about 100 tokens of generated context per chunk. Results were combined with "rank fusion techniques" (method not named). If the knowledge base is under 200k tokens (about 500 pages), skip RAG and put it all in the prompt with caching. — [Anthropic: Contextual Retrieval](https://www.anthropic.com/news/contextual-retrieval) (2024; Haiku 3-era prices, the cost figure is possibly outdated)
- **Fusion research:** "An Analysis of Fusion Functions for Hybrid Retrieval" (Bruch et al.) found that a tuned RRF generalizes poorly out of domain, while a convex combination holds up better. Tuning the convex α is "extremely sample-efficient" (a handful of labeled queries), and α stays interpretable. — [arXiv 2210.11934](https://arxiv.org/pdf/2210.11934.pdf)
- **Elastic's experiments:** RRF is "fully unsupervised and not even requiring score calibration". Weighted sum gave better average NDCG@10 than RRF but less consistent results. They could outperform RRF with **about 40 annotated queries**. — [Elastic Search Labs: hybrid retrieval](https://www.elastic.co/search-labs/blog/improving-information-retrieval-elastic-stack-hybrid) (vendor)
- Weighted sums are sensitive to the different scales and distributions of BM25 and cosine scores; RRF works on ranks and is robust to that. — [BioASQ 14B system paper, arXiv 2609.04999](https://arxiv.org/pdf/2609.04999)
- Vendor reranker evidence that BM25 candidates benefit most from reranking: +20.33% nDCG@10 after rerank-3 on BM25 first stage. — [Voyage rerank-3 blog](https://blog.voyageai.com/2026/09/30/rerank-3/)
- **LanceDB (TS):** create an FTS index with `table.createIndex("text", { config: lancedb.Index.fts() })`, then chain `.fullTextSearch(q).nearestTo(vec).rerank(await lancedb.rerankers.RRFReranker.create(k))`. RRF is the default hybrid reranker and needs no model call. — [LanceDB hybrid search](https://lancedb.com/docs/search/hybrid-search); [LanceDB RRF](https://docs.lancedb.com/reranking/rrf)
- **Postgres BM25 options:** `pg_textsearch` (Tiger Data) reached **v1.0 GA in early 2026** under the PostgreSQL license and composes with pgvector for hybrid search. ParadeDB `pg_search` (Tantivy-based) is **AGPL** and supports BM25 + pgvector fused via RRF. VectorChord-bm25 is another option. Performance comparisons are vendor-authored. — [PostgreSQL news: pg_textsearch 1.0](https://www.postgresql.org/about/news/pg_textsearch-v10-3264); [Tiger Data announcement](https://www.tigerdata.com/blog/introducing-pg_textsearch-true-bm25-ranking-hybrid-retrieval-postgres); [awesome-search: ParadeDB](https://frutik.github.io/awesome-search/Tools/ParadeDB)
- Cheapest Gemini model for a contextualization job: `gemini-2.5-flash-lite` costs **$0.10/M input, $0.40/M output, $0.01/M cached input plus $1.00/hr per 1M tokens of cache storage**, with batch at $0.05/$0.20. `gemini-3.1-flash-lite` costs $0.25/$1.50 (cached $0.025). — [Google AI Studio pricing](https://aistudio.google.com/docs/pricing)

### Inferences
- **The default fusion should be RRF with k=60** (the conventional constant from the original RRF paper; LanceDB lets you pass k). Retrieve about 50 candidates from each of BM25 and vectors, fuse, rerank the top 50 to 100, and keep the top 5 to 10. Revisit weighted fusion only after the golden set reaches about 40+ queries.
- **Exact-term path:** add a deterministic lookup alongside BM25. Regex-extract identifiers from the query ("clause 14.2", "section 3(b)", invoice/PO numbers, amounts, dates) and run a direct filter or substring match over the chunk text and metadata, then add those hits to the candidate set before reranking. Also check how your BM25 tokenizer handles "14.2", "INV-2024-0042" and Hindi script (in Postgres use `ts_debug`; in LanceDB check the FTS tokenizer settings). Mis-tokenized IDs silently defeat BM25.
- **Postgres's built-in `ts_rank` is not BM25.** Use pg_textsearch (permissive license) or ParadeDB (AGPL; check whether the license matters for the deployment). LanceDB gives you FTS + RRF in TS with no extension work, which suits a demo.
- **Contextual Retrieval cost for long PDFs** (my math from verified Gemini prices). For a 60k-token PDF in 800-token chunks (75 chunks), giving the whole document as context means 75 × 60k = 4.5M cached-read tokens per document. With gemini-2.5-flash-lite that is about $0.045 cached reads + $0.006 cache write + about $0.006 uncached chunk/instruction tokens + about $0.003 output + cache storage (60k tokens × $1/hr/M ≈ $0.06/hr while alive), so **about $0.06 to $0.08 per document**. Without caching it is about $0.46 per document. That is affordable at demo volume (about 25 to 30 documents/day within $2) but grows with document length squared. Cheaper variants: (a) give a section or ±N-page window plus a one-time document summary instead of the whole PDF; (b) prepend free "context headers" (document title, section heading path, page number, table caption) to every chunk before embedding and BM25 indexing; (c) use voyage-context-4 ($0.12/M) for contextual *embeddings* with no LLM call. Option (c) does not give contextual BM25 text.
- **For single-document chat, consider skipping RAG.** Most individual contracts and policies are under Anthropic's 200k-token threshold. Full-document-in-context on Flash-Lite costs about $0.006 per query uncached for a 60k-token doc. With explicit caching it is about $0.0006 per query in cached reads, plus about $0.06/hr of cache storage while the chat session is alive. Keep RAG for multi-document corpora and very long manuals. Whether long-context answers on Flash-Lite are as accurate as RAG on these docs is untested here; measure it on the golden set.

### Gaps
- No controlled public study found that isolates exact-identifier queries (clause numbers, invoice IDs) for BM25 vs dense vs hybrid. The evidence is indirect: the Anthropic combined result and vendor rerank gains.
- No measured Contextual Retrieval gains for 2026 embedding models (Voyage 4, Gemini Embedding 2) or for voyage-context-4 vs LLM-generated context.
- Hindi tokenization quality in LanceDB FTS and pg_textsearch was not researched.

## 4. Query-side techniques at small scale (rewriting, HyDE, multi-query, small-to-big, metadata filters)

### Takeaway
Evidence for HyDE and multi-query helping end-to-end RAG is thin and depends on the query type. Each adds an LLM call and latency, so treat them as optional and gate them. **Conversational query rewriting** (turning a follow-up like "what about the termination fee?" into a standalone query) is the one query-side step a chat app clearly needs. Metadata filters (per-user/per-document scoping) and small-to-big retrieval are structural choices, not hype.

### Cited Findings
- No rigorous 2025 ablation shows HyDE or multi-query consistently improving end-to-end RAG answer quality. One unreplicated benchmark found the best rewrite depends on query type: decomposition wins on multi-hop, HyDE on fact lookup, and multi-query sits in the middle on every type. — [DEV benchmark write-up](https://dev.to/gabrielanhaia/hyde-multi-query-decomposition-which-query-rewrite-actually-moves-recall-1m08) (single author)
- Research framing: query rewriting as a *complementary* source, gated by a router that fires only when the baseline's top-1 retrieval score is low. It was compared against HyDE and Query2Doc on HotpotQA and other datasets. — [ACL Anthology entry (Xiaoqin Yi)](https://aclanthology.org/people/xiaoqin-yi/) (year not confirmed)
- HyDE's original headline gains were on *zero-shot* dense retrieval (Contriever, TREC DL19), i.e. weak retrievers without relevance training, and on retrieval rather than full RAG. — [particula.tech summary](https://particula.tech/blog/hyde-rag-query-rewriting)
- TREC 2025 RAG systems used HyDE as an optional stage inside hybrid pipelines, without an isolated ablation. — [UTokyo TREC 2025 paper](https://trec.nist.gov/pubs/trec34/papers/UTokyo.rag.pdf)
- Anthropic found that passing more chunks (top 20 vs 5 or 10) improved results, which supports retrieving generously and then reranking. — [Anthropic: Contextual Retrieval](https://www.anthropic.com/news/contextual-retrieval)

### Inferences
- **Worth it (in priority order):**
  1. **Metadata filters**: user_id/workspace_id (security), plus doc_id when the user is "in" a document, doc type, and date. These are cheap and cut false positives.
  2. **Conversational rewrite**: one cheap LLM call (Flash-Lite class) that produces a standalone query, keeps exact identifiers verbatim, and optionally extracts filters (doc names, clause numbers) as JSON.
  3. **Small-to-big / parent retrieval**: search over small chunks (or table rows plus captions), then pass the parent section or the whole table to the generator. This preserves table headers and clause context and pairs well with 32K-context rerankers.
  4. **Table handling**: keep each table as one unit with its caption and header row repeated, rather than splitting rows across chunks.
- **Mostly optional or hype at this scale:** HyDE (modern embedders like Voyage 4 and Gemini Embedding 2 are trained for asymmetric query-to-document retrieval, and a hallucinated passage can inject wrong numbers or terms), multi-query fan-out (2 to 5x retrieval and LLM cost for small, uncertain gains), and RAG-Fusion. If used at all, gate them like the router paper: only when the top reranker score is low, and only for natural-language questions, never for exact-ID queries.
- Decomposition is the one rewrite with a plausible payoff for comparison questions ("compare the liability caps in contract A and B"). Add it later if the golden set shows multi-hop failures.

### Gaps
- No controlled 2025-2026 study found on conversational query rewriting for document chat specifically, or on small-to-big vs fixed chunking with modern long-context embedders.
- No quantitative evidence gathered on table-specific chunking strategies.

## 5. Answerability / abstention and verifiable citations

### Takeaway
Use layered abstention:
1. **Retrieval gate.** If the top reranker score falls below a threshold calibrated on your own unanswerable questions, decline.
2. **Sufficiency check.** An LLM judges whether the retrieved context is *sufficient* (Google's ICLR 2025 work: an autorater reaches ≥93% accuracy; combining it with confidence improves accuracy-when-answering by 2 to 10%).
3. **Citation verification.** Require quote-level citations and check that each quote exists verbatim in the cited chunk; if none verify, decline.

Google's finding that insufficient context makes models hallucinate *more* (Gemma: 10.2% → 66.1% wrong) is the core reason not to trust the generator alone.

### Cited Findings
- **"Sufficient Context: A New Lens on RAG Systems"** (Joren et al., Google, ICLR 2025). Context is "sufficient" if it "contains all the necessary information to provide a definitive answer". It is "insufficient" if it is incomplete, inconclusive or contradictory. RAG improves overall performance but "paradoxically reduces the model's ability to abstain". Standard datasets contain many insufficient-context instances (55.4% in their analysis). — [arXiv 2411.06037](https://arxiv.org/abs/2411.06037)
- Autorater: a prompted **Gemini 1.5 Pro (no fine-tuning) classifies sufficiency with ≥93% accuracy** against 115 expert-labeled examples. FLAMe (fine-tuned PaLM 24B) is slightly worse but cheaper. Gemma's incorrect-answer rate rose from **10.2% with no context to 66.1% with insufficient context**. **Selective generation**: a logistic-regression model combines self-rated confidence (P(True), P(Correct)) with the binary sufficiency label to predict hallucination, then abstains past a coverage/accuracy threshold. This gave up to 10% better accuracy on answered questions (2 to 10% across Gemini, GPT and Gemma). Metrics: **selective accuracy** (correct among answered) and **coverage** (fraction answered). — [Google Research blog, 2025-05-14](https://research.google/blog/deeper-insights-into-retrieval-augmented-generation-the-role-of-sufficient-context/); [arXiv 2411.06037](https://arxiv.org/abs/2411.06037)
- **Reranker scores as a gate:** zerank-2 outputs calibrated 0-1 scores and a confidence statistic designed for use as a binary relevance classifier. Voyage documents no score range or threshold guidance. — [ZeroEntropy](https://www.zeroentropy.dev/articles/smarter-context-compression-for-llm-pipelines-zerank-2-as-a-calibrated-classifier/); [Voyage reranker docs](https://docs.voyageai.com/docs/reranker)
- **Claude Citations API** (stable; supported on all active Claude models):
  - `cited_text` is extracted by the API, so "citations are guaranteed to contain valid pointers to the provided documents".
  - `cited_text` "does not count toward output tokens" (nor toward input tokens when passed back).
  - Anthropic says it is "significantly more likely to cite the most relevant quotes" than prompt-based citing.
  - Granularity: plain text is chunked into sentences (char indices); PDFs into sentences with 1-indexed page numbers (scanned image-only PDFs can't be cited); **custom content documents use your RAG chunks as-is (block indices)**.
  - Works with prompt caching and batch. **Incompatible with structured outputs** (400 error).
  - The API does not guarantee that every claim gets a citation.
  - [Claude Citations docs](https://platform.claude.com/docs/en/build-with-claude/citations)

### Inferences
- **Concrete gate design (TS):**
  1. After reranking, if `top1 < T_low`, return "I couldn't find this in your documents" without calling the generator. This saves money and is the safest failure.
  2. If `T_low ≤ top1 < T_high`, run a cheap sufficiency judge (Flash-Lite class, Google's prompt definition, output `{sufficient: bool, missing: string}`).
  3. Generate with an instruction to answer only from the context and to output `INSUFFICIENT` otherwise, plus per-claim quotes.
  4. Verify each quote: normalize whitespace, Unicode (NFKC), quotes and hyphens, then check it is an exact substring of the cited chunk. Drop unverified claims; if nothing verifies, decline.
  5. For numbers and IDs in the answer, check that the same token string appears in a cited quote.
- **Calibrate T_low/T_high on the golden set** by sweeping thresholds and plotting selective accuracy vs coverage. Given "a wrong answer is worse than no answer", pick the operating point by a target selective accuracy (e.g. ≥95%), not by F1.
- **If the generator is Claude**, the Citations API with each reranked chunk as a custom-content block gives verbatim, machine-checkable citations for free in output tokens. The trade-off is no structured outputs in the same call. **If the generator is Gemini or another model**, do the substring verification yourself; no equivalent built-in guarantee was verified here.
- Consider a "partial answer" mode: answer only the claims that verified and explicitly list what was not found. This keeps coverage without risking wrong claims.

### Gaps
- No published threshold values for Voyage rerank-3 or Cohere Rerank 4 scores. These must be calibrated locally.
- Gemini's grounding/citation features for user-supplied documents were not researched in this session.
- No independent measurement found of how well cheap 2026 models (Flash-Lite class) perform as sufficiency autoraters compared with Google's 93% figure for Gemini 1.5 Pro.

## 6. Evaluation: golden set, metrics, TS-friendly tools, LLM-as-judge

### Takeaway
Build a 50 to 150 question golden set from your own documents, with about 20 to 30% deliberately *unanswerable* questions. Score retrieval with recall@k / MRR (a few lines of TS), and score answers with correctness, faithfulness and abstention metrics (selective accuracy and coverage). For tools: **autoevals** (Braintrust, native TS, RAGAS-style metrics) or **promptfoo** (Node CLI, built-in RAG assertions) for offline runs, and **Langfuse** if it is already used for tracing (managed LLM-judge evaluators, TS code evaluators). Ragas and DeepEval are Python-first. Expect wide confidence intervals: 200 questions still left the top embedding models statistically tied.

### Cited Findings
- **promptfoo:** a Node-based CLI with YAML config (`prompts`, `providers`, `tests` with `vars` and `assert`). RAG assertions: `factuality`, `answer-relevance` (LLM-graded; `similar` is the embedding-based alternative), `context-recall`, `context-relevance`, `context-faithfulness` (listed as "context-adherence" in the overview), `llm-rubric`, and deterministic `contains` / `contains-all`. `contextTransform` pulls the context from a provider's response. The retrieval-eval example on the page uses a Python provider (`retrieve.py`); no JS/TS retrieval example is shown. — [promptfoo RAG guide](https://www.promptfoo.dev/docs/guides/evaluate-rag/)
- **autoevals (Braintrust):** a TypeScript library with LLM-based scorers called as async functions with `{output, expected, input}`, including `Faithfulness` and RAGAS-section scorers `ContextRecall` and `ContextPrecision`. Default judge model is gpt-5-mini. Can be routed to other providers via `OPENAI_BASE_URL` or the Braintrust gateway. — [autoevals TS reference](https://www.braintrust.dev/docs/reference/autoevals/typescript-api); [autoevals TS docs (latest)](https://www.braintrust.dev/docs/sdks/typescript/related/autoevals/latest)
- **Langfuse:**
  - LLM-as-judge evaluators are configured in the UI and executed by Langfuse, and need an LLM connection.
  - Datasets and experiments run from the SDK.
  - Catalog includes Ragas-built judges (e.g. Hallucination, Context-Relevance).
  - **Code evaluators support TypeScript** (changelog 2026-05-28).
  - Real-time judges need JS/TS SDK ≥5.4.0; trace-level judges are legacy (observation-level recommended).
  - [Langfuse LLM-as-a-judge docs](https://langfuse.com/docs/evaluation/evaluation-methods/llm-as-a-judge); [code evaluators changelog](https://langfuse.com/changelog/2026-05-28-code-evaluators)
- **Golden-set size vs statistical power:** AIMultiple's 200-question, 4-domain test produced 95% CIs of about ±0.035 nDCG@10, and its top six embedding models were not significantly different. — [AIMultiple](https://aimultiple.com/embedding-models)
- About 40 annotated queries were enough to tune weighted hybrid fusion past RRF (Elastic), and the convex α tunes on "a handful" of labeled queries. — [Elastic](https://www.elastic.co/search-labs/blog/improving-information-retrieval-elastic-stack-hybrid); [arXiv 2210.11934](https://arxiv.org/pdf/2210.11934.pdf)
- Metrics for abstention: selective accuracy and coverage. — [Google Research blog](https://research.google/blog/deeper-insights-into-retrieval-augmented-generation-the-role-of-sufficient-context/)
- A 2025 paper proposes a rarity-aware set-based retrieval metric plus cost-latency-quality trade-off analysis for practical RAG evaluation (only the snippet was seen). — [arXiv 2511.09545](https://arxiv.org/pdf/2511.09545)

### Inferences
- **Golden set recipe** (about 100 items to start; label the gold chunk or page IDs, not just answers):
  - About 25% exact-term lookups ("What does clause 14.2 say?", "amount on invoice INV-…").
  - About 20% table/number questions.
  - About 20% paraphrased semantic questions.
  - About 10% multi-document or comparison questions.
  - **About 25% unanswerable but plausible** (asks about a clause or fee that is not in the documents).
  - About 5 to 10 Hindi or mixed-language questions if Hindi documents are supported.
  - Write questions *without* copying document wording, to avoid flattering lexical overlap. LLM-generated candidate questions are fine if a human checks each one.
- **Metrics to track per change:**
  - Retrieval: recall@5/10/20 and MRR on gold chunks, before and after rerank. Compute these in plain TS; no library is needed.
  - Answers: correctness (LLM judge with a reference answer), faithfulness (the claims are supported by the cited context), citation validity rate (verbatim-quote check pass rate, deterministic).
  - Abstention: selective accuracy, coverage, and **false-answer rate on unanswerables** (the key product metric). Also cost and latency per query.
- **LLM-as-judge practice:**
  - Use a different model family from the generator where the budget allows.
  - Use binary or 3-point rubrics with a short rationale, not 1-10 scales.
  - Spot-check about 30 judge verdicts by hand to estimate judge agreement before trusting trends.
  - Keep deterministic checks (verbatim quotes, exact IDs, numbers) outside the judge.
  - Run the full suite only on changes. At about 100 questions × (1 generation + 2 to 3 judge calls) on Flash-Lite-class models, a run costs cents.
- **Tool choice for TS:** autoevals for scorer functions inside a plain `vitest`/`tsx` script (most control, no YAML). promptfoo if you want a CLI matrix comparing embedders, rerankers and prompts side by side. Langfuse if production traces should feed the dataset (user thumbs-down → new golden item). Ragas and DeepEval would mean a Python sidecar; skip them for a TS-only stack.
- **Interpretation:** with 100 questions, only large differences (about 5+ points recall@10) are trustworthy. Use paired comparisons on the same questions, and don't chase 1 to 2 point "wins" from vendor benchmarks.
- **End-to-end pipeline these notes support** (budget-safe):
  1. Parse the PDF, keeping tables whole, and attach context headers.
  2. Embed with voyage-4-lite/voyage-4 at 1024 dims, and build a BM25 index (LanceDB FTS, or pg_textsearch in Postgres).
  3. Retrieve with filters → top 50 vector + top 50 BM25 + exact-ID matches → RRF (k=60).
  4. Rerank with Voyage rerank-3-lite (or zerank-2) and keep the top 8 parent sections.
  5. Apply the threshold gate, then the sufficiency check.
  6. Generate with quote-level citations, verify quotes verbatim, and decline if nothing verifies.
  7. Evaluate on the golden set with autoevals/promptfoo, tracking selective accuracy and coverage.

### Gaps
- Ragas and DeepEval TS support was not verified in this session (believed to be Python-first).
- promptfoo's own pricing and license (believed open-source MIT) and its JS-provider retrieval example were not verified on the fetched page.
- No published evidence found on how many golden questions are needed to calibrate abstention thresholds reliably. The ±0.035 CI at n=200 is the only concrete power reference.
