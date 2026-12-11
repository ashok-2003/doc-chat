# Build doc chat on Postgres, not LanceDB

Build the app in three thin layers of libraries and model APIs, and skip every framework or managed service that runs the ingest, retrieve and cite loop for you. **Ingestion:** a TypeScript worker reads the PDF text layer with pdf.js (via `unpdf`). LlamaIndex's open-source LiteParse `isComplex()` router then sends only scanned or table-heavy pages to Gemini 3 Flash on the paid tier. That costs about **$0.07-0.13 for a 300-page report**, against about $3 to send every page through a $10-per-1,000-page parsing API. DOCX goes through mammoth, and a small custom chunker keeps tables whole and labels every chunk with its page range and heading path. **Storage:** Postgres with pgvector, built-in full-text search and forced row-level security (RLS) is the only candidate that meets all three hard requirements: isolation enforced below the app, atomic replacement of old versions, and deletion you can prove. LanceDB isolates users only with an app-level `where` clause, and by default deleted rows stay readable in old table versions for **7 days**, until you run cleanup. memory-lancedb-pro, from the earlier ProdClaw project, is an agent-memory plugin; its decay scoring and LLM rewriting would hurt document question answering. **Retrieval:** embed with voyage-4-lite or voyage-4. Fuse vector hits, keyword hits and an exact-identifier lookup with reciprocal rank fusion (RRF) in one SQL statement, then rerank with Voyage rerank-3-lite. Before an answer reaches the user it passes three gates: a reranker-score threshold, a cheap sufficiency judge and a verbatim quote check. **Google:** Genkit, `@google/genai`, the Gemini models and EmbeddingGemma are fair building blocks. Gemini File Search and Vertex AI RAG Engine run the very loop the brief asks you to build, and they lack table-aware chunking and hybrid search, so use File Search only as an evaluation baseline. At late-2026 list prices a question costs well under a cent. Uploads, especially fully scanned ones, are what can exhaust the $2/day budget.

## Packaged RAG does exactly the part the brief wants built

The useful line through the candidate list separates building blocks, which leave the hard parts to you, from systems that do the core loop themselves. Every live TypeScript framework is a building block, and none saves much of the real work:

- **Genkit** "doesn't provide built-in chunking libraries", and its PDF example pairs `pdf-parse` with a generic sentence chunker ([Genkit RAG docs](https://genkit.dev/docs/rag/)).
- **The Vercel AI SDK's** RAG guide splits text on periods and returns the top 4 chunks above a 0.5 cosine threshold ([AI SDK RAG guide](https://ai-sdk.dev/cookbook/guides/rag-chatbot)).
- **None of them** parses tables, routes scanned pages to OCR, retires old document versions, hard-deletes, or checks citations.
- **LlamaIndex.TS**, once the most RAG-specific TypeScript option, is deprecated, and its repository was **archived on 30 April 2026** ([LlamaIndexTS](https://github.com/run-llama/LlamaIndexTS)).

So the glue should stay thin. On the Next.js side, use the **Vercel AI SDK** for streaming chat. It also offers `embedMany` and `rerank()`, though the rerank page lists only Cohere, Bedrock and Together; Voyage is reachable through the AI Gateway ([AI SDK reranking](https://ai-sdk.dev/docs/ai-sdk-core/reranking); [AI Gateway reranking](https://vercel.com/docs/ai-gateway/capabilities/reranking)). In Express, call the vendor SDKs directly. For prose splitting, `@langchain/textsplitters` or Mastra's `MDocument` are optional ([npm @langchain/textsplitters](https://www.npmjs.com/package/@langchain/textsplitters); [Mastra chunk reference](https://mastra.ai/reference/rag/chunk)).

Genkit is the sensible Google-aligned alternative. It has LanceDB and Cloud SQL pgvector plugins, a Vertex semantic reranker and RAGAS-style evaluators. The cost is roughly monthly releases, some of which made breaking changes in minor versions ([Genkit releases](https://github.com/firebase/genkit/releases); [Genkit evaluation](https://genkit.dev/docs/evaluation/)).

| Layer | Build on | Main alternative | Avoid |
|---|---|---|---|
| PDF parsing | `unpdf`/`pdfjs-dist` text layer, LiteParse `isComplex()` router, Gemini 3 Flash (paid tier) for scanned and table pages | Mistral OCR 3 for hard pages; Docling-serve sidecar if nothing may leave your infrastructure | Sending every page to $10/1k-page APIs; Marker/MinerU licence terms; MarkItDown; Zerox |
| DOCX, TXT, MD | mammoth → sanitized HTML → Markdown; heading path as the citation anchor | — | mammoth's deprecated Markdown output |
| Chunking | Own heading-aware, table-whole chunker that repeats table headers and stores `{pageStart, pageEnd, headingPath}` | Per-section summaries as extra context | LlamaIndex.TS; File Search's whitespace chunking |
| Storage | Postgres: pgvector `halfvec(1024)`, `tsvector`, FORCE RLS, one-transaction version swap | pg_textsearch or ParadeDB where the host offers BM25 | LanceDB or memory-lancedb-pro as the store; a second vector database |
| Embeddings | voyage-4-lite or voyage-4, 1024 dims | Gemini Embedding 2 (Hindi, single Google bill); EmbeddingGemma locally | gemini-embedding-001 (2,048-token cap); OpenAI 3-small |
| Hybrid search and rerank | RRF (k=60) over vector, keyword and exact-ID hits in one SQL statement; Voyage rerank-3-lite | zerank-2 for calibrated scores | Cohere's per-search pricing; HyDE; multi-query |
| Abstention and citations | Rerank-score gate → Flash-Lite sufficiency judge → verbatim quote check | Claude Citations API if Claude writes the answers | Trusting the generator to refuse |
| Evaluation | 100-question golden set (25% unanswerable), scored in TypeScript with autoevals or promptfoo; File Search as a baseline | Langfuse datasets and judges; Genkit evaluators | Ragas, DeepEval (Python-first) |

Google's offerings sort cleanly against the brief's rule:

| Google offering | Verdict | Reason |
|---|---|---|
| `@google/genai`, Gemini models, Gemini embeddings | Build on | Model APIs; Gemini 3 Flash is the best-value vision parser for hard pages |
| Genkit (JS) | Optional building block | Wiring, plugins, eval UI; no chunker; minor-version churn |
| EmbeddingGemma | Fallback building block | Open weights; runs in Node via Transformers.js ([Hugging Face](https://huggingface.co/blog/embeddinggemma)) |
| ADK for TypeScript | Not needed | Agent framework with no RAG pipeline of its own ([Google Developers Blog](https://developers.googleblog.com/introducing-agent-development-kit-for-typescript-build-ai-agents-with-the-power-of-a-code-first-approach/)) |
| LangExtract | Skip | Python-only structured extraction, not retrieval ([google/langextract](https://github.com/google/langextract)) |
| Document AI Layout Parser | Too costly per page | About $10 per 1,000 pages, per a search summary of the pricing page ([Document AI pricing](https://cloud.google.com/document-ai/pricing)) |
| Gemini File Search | Gray zone; evaluation baseline only | It imports, chunks, embeds, retrieves and cites for you |
| Vertex AI RAG Engine | Gray zone and wrong fit | Same as File Search, plus a GCP project, Python/REST-first SDKs and a standing Spanner bill |
| agent-starter-pack `agentic_rag`, adk-samples RAG agent | Off-limits | Ready-made RAG project templates ([Agent Starter Pack](https://googlecloudplatform.github.io/agent-starter-pack/agents/overview)) |

**File Search** is cheap: storage and query-time embeddings are free ([Gemini pricing](https://aistudio.google.com/docs/pricing)). But it fails this product on the merits as well as on the rule:

- It retrieves by "semantic search, not keyword matching" and embeds text with gemini-embedding-001.
- Its only custom chunking is whitespace-based (`max_tokens_per_chunk`, `max_overlap_tokens`).
- Its citations carry a `page_number` but no section field ([File Search docs](https://aistudio.google.com/docs/file-search)).
- Deletion goes one document at a time with `force=true`. Forum users report 503 errors when force-deleting large stores and say there is no bulk delete ([Documents API](https://ai.google.dev/api/file-search/documents); [Google AI forum](https://discuss.ai.google.dev/t/issues-with-deleting-file-search-stores-and-indexed-documents/114895)).

**Vertex AI RAG Engine** adds a managed Spanner vector database billed by processing units, and its overview mentions only Python and REST SDKs ([RAG Engine overview](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/rag-engine/rag-overview); [RAG Engine billing](https://docs.cloud.google.com/gemini-enterprise-agent-platform/build/rag-engine/rag-engine-billing)).

The complete open-source products are off-limits as a base: RAGFlow, AnythingLLM, Kotaemon, R2R, LightRAG, Dify and Morphik (Morphik's BSL licence makes it not even plain open source). Each still has one idea worth copying:

- **AnythingLLM** parses uploads in a separate Node "collector" service, and ships LanceDB as its default vector database ([anything-llm](https://github.com/Mintplex-Labs/anything-llm)).
- **Kotaemon** opens the PDF at the highlighted source passage and warns on weak retrieval ([kotaemon](https://github.com/Cinnamon/kotaemon)).
- **Dify** matches small child chunks but sends the whole parent section to the LLM ([Dify chunking](https://docs.dify.ai/en/use-dify/knowledge/create-knowledge/chunking-and-cleaning-text.md)).
- **LightRAG** shows the cost of documents sharing derived artifacts: deleting a document rebuilds the affected graph entities ([LightRAG](https://github.com/HKUDS/LightRAG)).

## Ingestion pays for a vision model only on hard pages

No single TypeScript library handles tables, OCR and layout well. The TypeScript-native tools (`pdfjs-dist`, `unpdf` 3.0.0 and `pdf-parse`, all wrapping Mozilla pdf.js) read the text layer with page numbers but **return nothing for scanned pages** ([npm unpdf](https://www.npmjs.com/package/unpdf); [chudi.dev](https://chudi.dev/blog/serverless-pdf-processing-unpdf-vs-pdfparse)). Good table and scan quality comes from hosted vision models, or from Python engines that need a sidecar container.

The benchmarks are vendor-built and disagree on rankings, but they agree on direction:

- **OmniDocBench:** **Gemini 3 Flash scores 89.29 table TEDS, against 76.78 for Mistral OCR and 65.77 for Marker.** The open PaddleOCR-VL-1.8 leads at 96.63 but in practice needs a GPU ([OmniDocBench](https://github.com/opendatalab/OmniDocBench)).
- **opendataloader-bench** (the opendataloader project's own benchmark): Docling has the best table score among CPU-friendly pipelines, 0.887 TEDS ([opendataloader-bench](https://github.com/opendataloader-project/opendataloader-bench)).
- **Faithfulness:** even the best parsers reach only about **90% content faithfulness, meaning content dropped or invented on roughly one page in ten** ([LlamaIndex, Aug 2026](https://www.llamaindex.ai/blog/llm-ocr)).

That last number is the strongest argument in this report: wrong answers start at parsing far more than at embedding choice.

The router is the piece that makes good parsing affordable. LiteParse is Apache-2.0, with a Rust core and the Node binding `@llamaindex/liteparse`. Its `isComplex()` returns, per page, a `needsOcr` flag with reasons such as `scanned`, `no-text` and `garbled`, plus layout reasons such as `table-likely` and `multi-column` ([LiteParse complexity guide](https://developers.llamaindex.ai/liteparse/guides/complexity/)).

Plain pages go straight from the text layer. Flagged pages go one at a time to Gemini 3 Flash, with an instruction to transcribe tables as HTML. Gemini accepts PDFs of up to 1,000 pages and 50 MB, bills only the selected pages in sliced requests, and sends the embedded PDF text alongside each page image at no extra token cost ([Gemini document processing](https://aistudio.google.com/docs/document-processing)).

At list prices, Gemini 3 Flash costs about $0.65 to parse every page of a 300-page file. Routing a typical 10-20% of pages cuts that to **about $0.07-0.13 per document**. Reducto r-1, Unstructured, Azure Layout or Document AI on every page would cost about $3 (arithmetic from [Gemini pricing](https://aistudio.google.com/docs/pricing), [Reducto pricing](https://reducto.ai/pricing) and [Unstructured pricing](https://unstructured.io/api-key-hosted)). The paid tier is not optional: **free-tier Gemini content is used to improve Google products** ([Gemini pricing](https://aistudio.google.com/docs/pricing)).

Three caveats apply:

- LiteParse publishes no precision or recall numbers for its routing.
- Gemini 3 Flash is still listed as a preview model.
- LiteParse's own table extraction scored 0.000 TEDS on opendataloader-bench, probably an older version ([opendataloader-bench](https://github.com/opendataloader-project/opendataloader-bench)), and its README concedes that LlamaParse does significantly better on dense tables and scans ([LiteParse README](https://github.com/run-llama/liteparse)). Use LiteParse to route pages and read text, not to extract tables.

Vision models fail quietly. LlamaIndex documents three failure modes:

- plausible invention;
- silent substitution of unusual values;
- long tables truncated while staying well-formed, such as a 40-row statement returned as 38 rows with no gap marker ([LlamaIndex blog](https://www.llamaindex.ai/blog/llm-ocr)).

olmOCR's "document anchoring", which feeds text-layer blocks and their coordinates to the model with the page image, produced "significantly fewer hallucinations" ([olmOCR paper](https://arxiv.org/pdf/2502.18443)). Gemini already receives the embedded text, which gives a similar effect. For a product where a wrong answer is worse than none, add two cheap guards. Both are my design and untested:

- **Pages with a text layer:** every number in the model's table output must appear in that page's text-layer numbers. On a mismatch, fall back to flattened text-layer rows or mark the chunk low-confidence.
- **Scanned pages:** check that row and column counts are consistent, and keep a reference to the page image so the UI can show the source next to the citation.

Run the model at temperature 0, tell it never to normalize numbers, and have it write `[illegible]` instead of guessing.

| Parser option | Runs as | Table and scan quality | Cost per 300-page PDF (list) | Watch out for |
|---|---|---|---|---|
| `unpdf` / `pdfjs-dist` | In-process TypeScript | Text layer only; scans come back empty | $0 | Blocks the event loop; time out untrusted PDFs ([PkgPulse](https://www.pkgpulse.com/guides/unpdf-vs-pdf-parse-vs-pdfjs-dist-pdf-2026)) |
| LiteParse | In-process (Rust core, Node binding) | Tesseract OCR on by default; heuristic tables | $0 | Route with it; don't extract tables with it |
| Gemini 3 Flash, paid tier | Hosted, `@google/genai` | 89.29 table TEDS (OmniDocBench) | ≈$0.65 all pages; ≈$0.07-0.13 routed | Preview model; silent number errors |
| Mistral OCR 3 | Hosted, `@mistralai/mistralai` | 76.78 table TEDS for the older Mistral OCR entry | $0.60 | Retention statements conflict |
| Docling-serve | Python sidecar, 4.4 GB CPU image | 0.887 table TEDS (opendataloader-bench) | $0 in API fees; RAM and cold starts | Lower OCR scores in competitor benchmarks |
| LlamaParse Cost-effective | Hosted | 89.01 tables on ParseBench 2, LlamaIndex's own benchmark ([ParseBench](https://github.com/run-llama/ParseBench)) | ≈$1.35 | Parsed files cached 48 h |
| Reducto, Azure Layout, Unstructured, Document AI | Hosted | Strong | ≈$3 each (some prices from secondary sources) | Unaffordable on every page |

**Mistral OCR 3** is the closest substitute for Gemini on hard pages. It costs $2 per 1,000 pages. It returns per-page objects with an `index`, tables as separate HTML when `table_format: "html"` is set, separate header and footer fields, and block-level bounding boxes on OCR 4+, and it has an official TypeScript SDK ([Mistral pricing](https://docs.mistral.ai/inference/pricing); [Mistral OCR docs](https://docs.mistral.ai/capabilities/document_ai/basic_ocr/)). Its OmniDocBench table score trails, though, and Mistral's statements on data retention conflict: the help center says OCR gets zero data retention by default, while the zero-data-retention docs describe it as an approval-based control ([Mistral help center](https://help.mistral.ai/en/articles/323757-do-you-use-my-user-data-to-train-your-artificial-intelligence-models); [Mistral ZDR docs](https://docs.mistral.ai/admin/monitor-comply/zero-data-retention)).

**Docling-serve** (MIT) is the pick if no page may leave your infrastructure. It has the best CPU table quality, and its HybridChunker repeats table headers across splits by default. The costs: a 4.4 GB CPU image, a Python service in a TypeScript stack ([docling-serve](https://github.com/docling-project/docling-serve); [Docling chunking](https://docling-project.github.io/docling/concepts/chunking/)), and weaker OCR in competitor-run benchmarks, for example 50.3 on olmOCR-bench per Marker's README ([Marker](https://github.com/datalab-to/marker)).

Skip these:

- **Marker and Chandra:** the model weights are free only below revenue thresholds, and the two READMEs disagree on the threshold ($5M vs $2M) ([Marker](https://github.com/datalab-to/marker); [Chandra](https://github.com/datalab-to/chandra)).
- **MinerU:** its licence requires online services to state prominently that they use MinerU ([MinerU LICENSE](https://github.com/opendatalab/MinerU/blob/master/LICENSE.md)).
- **MarkItDown:** no OCR, and 0.273 table TEDS ([opendataloader-bench](https://github.com/opendataloader-project/opendataloader-bench)).
- **Zerox:** no npm release since May 2025 ([npm zerox](https://www.npmjs.com/package/zerox)).

**DOCX, TXT and MD.** mammoth (BSD-2-Clause) converts DOCX to HTML. It keeps tables and maps Heading styles to `h1`-`h6`. Its Markdown output is deprecated, and it "does no sanitisation" ([mammoth.js](https://github.com/mwilliamson/mammoth.js)), so sanitize the HTML before converting it to Markdown. DOCX has no native pages (Azure even bills DOCX in 3,000-character units ([MS Learn layout docs](https://learn.microsoft.com/en-us/azure/ai-services/document-intelligence/prebuilt/layout))), so cite the heading path instead of a page number. The same applies to TXT and MD, where the Markdown headings supply the path.

**Untrusted files.** Two defenses come from tools that already ship them:

- opendataloader-pdf drops transparent, zero-size and off-page text by default, as a defense against prompt injection hidden in uploads ([opendataloader-pdf](https://github.com/opendataloader-project/opendataloader-pdf)). You can replicate this in TypeScript by discarding pdf.js text items that have zero size or sit outside the page box (my inference).
- Following AnythingLLM's collector pattern, parse in a separate, low-privilege worker fed from a Redis queue, so untrusted bytes never touch the API process.

### Tables stay whole and every chunk carries its own citation

No TypeScript library does table-aware chunking with repeated headers. Docling's Python HybridChunker does (`repeat_table_header` is on by default), and Unstructured never merges a `Table` element with other elements ([Docling chunking](https://docling-project.github.io/docling/concepts/chunking/); [Unstructured chunking](https://docs.unstructured.io/open-source/core-functionality/chunking)). Writing your own is a small, bounded job:

1. Split on the heading hierarchy, recording `headingPath`.
2. Split prose within each section to about 300-500 tokens, with 0-10% overlap.
3. Keep every table as its own chunk.
4. Split only tables longer than about 800-1,000 tokens, by rows, repeating the header row and caption in each piece.

Tables that continue across pages must be merged before chunking; Azure's guidance is likewise to post-process them into one table yourself ([MS Learn layout docs](https://learn.microsoft.com/en-us/azure/ai-services/document-intelligence/prebuilt/layout)). A merged table then cites "pp. X-Y".

The size evidence points small and without overlap:

- **Chroma's 2024 study:** a 200-token recursive split with no overlap reached 88.1 recall, while the old 800/400 default had the worst precision ([Chroma research](https://www.trychroma.com/research/evaluating-chunking)).
- **A January 2026 study:** overlap added cost with no measurable gain ([arXiv 2601.14123](https://arxiv.org/html/2601.14123)).
- **NVIDIA:** page-level chunks had the highest average accuracy, 0.648 ([NVIDIA](https://developer.nvidia.com/blog/finding-the-best-chunking-strategy-for-accurate-ai-responses/)).

Reconcile them with Dify's parent-child pattern: match on small chunks, then hand the generator the parent section or the whole table.

Anthropic's Contextual Retrieval prepends LLM-written context to each chunk. It cut top-20 retrieval failures by **35%** with contextual embeddings, **49%** with contextual BM25 added, and **67%** with reranking added on top ([Anthropic](https://www.anthropic.com/news/contextual-retrieval)). But its cost estimate assumed 8k-token documents, and the cost grows with document length times chunk count. My arithmetic, at Gemini 2.5 Flash-Lite's $0.01 per million cached input tokens ([Gemini pricing](https://aistudio.google.com/docs/pricing)), puts a 150k-token, 300-page file at **roughly $0.30-0.75**. A handful of such uploads would use up the day's budget.

Default instead to a deterministic prefix: document title, heading path, and the caption for tables. It is free and cannot hallucinate. Because the model writes nothing, text injected into a document cannot steer it either. Add LLM-written context only per section rather than per chunk, or use voyage-context-4 ($0.12/M) for contextual embeddings without an LLM call ([Voyage pricing](https://docs.voyageai.com/docs/pricing)).

## Postgres alone enforces isolation, version swaps and deletion

Every serious candidate can combine vector search, keyword search and RRF, so retrieval features do not decide the store. The product's hard requirements do: user isolation enforced below the app, never answering from a replaced version, and deletion you can prove. Postgres meets each with one mechanism. Everything else pushes at least one of them into application code or a background job.

| Requirement | Postgres + pgvector + RLS | LanceDB OSS (embedded, TypeScript) | Qdrant, Weaviate, Turbopuffer |
|---|---|---|---|
| Isolation below the app | **Yes:** FORCE RLS with a least-privilege role | No: a `where` prefilter, or a table per user, both chosen by the app ([LanceDB filtering](https://docs.lancedb.com/search/filtering)) | No: the app picks the tenant key; Qdrant JWTs cannot be scoped to a payload filter ([Qdrant security](https://qdrant.tech/documentation/security/)) |
| Old version never served | One transaction plus MVCC snapshots | Requires a single commit and `readConsistencyInterval: 0` on every reader; old versions stay readable until cleanup | Ordering across two systems, with failure windows |
| Delete means gone | Logical at commit; physical after VACUUM; backups age out | Physical only after compaction plus `optimize({cleanupOlderThan})`, run as a single writer, and blocked by tags | Background vacuum or compaction, with no guaranteed timing |
| Hybrid search | `tsvector` + pgvector + RRF in SQL; true BM25 only on some hosts | Native BM25 FTS + RRF; model rerankers are Python-only | Native BM25 or sparse vectors + RRF |
| Operations | One system, one backup | Single-attach volume, or S3 with conditional PUT, plus a maintenance job | An extra service plus sync logic |

LanceDB is a sound engine on the wrong problem. Its TypeScript SDK (0.42.1, November 2026) has BM25 full-text and hybrid search. But **RRF is the only reranker available in TypeScript**: the provider rerankers "are currently **Python-only**" ([LanceDB reranking](https://docs.lancedb.com/reranking)).

Deletion is soft. A deleted row "does not immediately free the old payload" while retained versions reference it, and `cleanup_older_than` defaults to **7 days**. A tagged version older than the window makes `optimize()` raise an error and **prune nothing** ([LanceDB versioning](https://docs.lancedb.com/tables/versioning)).

Reads have their own traps:

- **Stale replicas:** in OSS mode "the database does not check for updates to tables made by other processes" unless you set `readConsistencyInterval: 0` ([LanceDB consistency](https://docs.lancedb.com/tables/consistency)). A second server replica could keep answering from a version the user has just replaced.
- **Lost writes on object storage:** concurrent writers need the store to enforce `If-None-Match: *`. Some S3-compatible stores accept the header and ignore it, so "concurrent writers can then both report success while silently losing acknowledged data" ([Lance object store guide](https://lance.org/guide/object_store/)).

LanceDB wins only in a single-process deployment with no Postgres, which is not this app.

**memory-lancedb-pro** (MIT) is an OpenClaw plugin that stores agent preferences, decisions and project context, not documents ([README](https://raw.githubusercontent.com/CortexReach/memory-lancedb-pro/master/README.md)). Its retrieval is reasonable: vector score as the base plus a weighted BM25 boost (explicitly "not standard RRF"), then a cross-encoder rerank blended 60/40 with a fallback if the API fails. Around that it layers memory logic that would damage document question answering:

- recency and time decay, which would demote an older document that is still current;
- Weibull importance decay;
- LLM "smart extraction" that merges and rewrites stored text, which breaks verbatim citations.

Its delete is a plain LanceDB soft delete with no version cleanup. The "~80% LoCoMo" figure traces to a LanceDB vendor blog ([LanceDB blog](https://lancedb.com/blog/openclaw-memory-from-zero-to-lancedb-pro/)); the plugin's README makes no such claim. LanceDB's own eval repo records **36/50 = 0.72** in a single run ([locomo-eval](https://github.com/lancedb/locomo-eval)). LoCoMo measures conversational memory, not document question answering. Port three ideas and nothing else: the rerank HTTP client with timeout and fallback, MMR de-duplication, and the embedding-provider abstraction.

**The Postgres design** needs three tables:

- `documents`, holding `user_id` and `active_version_id`;
- `document_versions`;
- `chunks`, holding `user_id`, `document_id`, `version_id`, page range, heading path, content, a generated `tsvector`, and `embedding halfvec(1024)`.

At up to 10 documents of 300 pages per user, that is roughly 3k-12k chunks and 6-24 MB of vectors per user. By my estimate, an exact distance scan through a B-tree on `user_id` takes tens of milliseconds, needs no HNSW index, and cannot lose rows to RLS filtering. pgvector's README recommends exactly this B-tree starting point for filtered search ([pgvector README](https://github.com/pgvector/pgvector)).

Shared HNSW indexes are where multi-tenant RAG breaks. With the default `ef_search` of 40, a tenant holding 10% of the rows gets about 4 candidates ([Render article](https://render.com/articles/multi-tenant-rag-postgresql-pgvector)). **pgvector 1.0.0 (8 December 2026) turns on iterative HNSW scans by default** ([pgvector CHANGELOG](https://github.com/pgvector/pgvector/blob/master/CHANGELOG.md)), which largely fixes this. Managed hosts will lag on 1.0, though, so check `extversion` and `SET hnsw.iterative_scan` on 0.8.x if you ever add HNSW. Set the user with `SET LOCAL` inside each transaction; a session-level setting on a pooled connection "can leak unauthorized data" ([Render article](https://render.com/articles/multi-tenant-rag-postgresql-pgvector)). Because the policy keys on an owner id, today's random per-browser ids move to real accounts later with a single ownership update, and the RLS policies do not change (my inference).

**Version swaps** take one transaction. Ingest the new version's chunks under a new `version_id` while retrieval keeps joining on `active_version_id`. Then, in one transaction, flip the pointer and delete the old chunks. MVCC guarantees each query sees all of the old version or all of the new, never a mix. Write hybrid search as one SQL statement so both arms read the same snapshot.

**Deletion** is real but tiered:

1. **Logically gone at commit**, via a foreign key `ON DELETE CASCADE`.
2. **Physically gone from live storage after VACUUM.** Only `VACUUM FULL` or `REPACK` rewrites the table file ([PostgreSQL docs](https://www.postgresql.org/docs/current/routine-vacuuming.html)).
3. **Gone from backups when the provider's window expires.** On Neon, for example, that ranges from 6 hours to 30 days ([Neon history window](https://neon.com/docs/postgres/backup-restore/history-window)).

Delete the original file from object storage in the same job. Keep Redis for queues and short-lived caches keyed by version, never as a second copy of chunk text. Declare the third-party windows too: the Gemini Files API keeps uploads for 48 hours ([Gemini document processing](https://aistudio.google.com/docs/document-processing)), and LlamaParse caches parsed files for 48 hours ([LlamaParse pricing](https://developers.llamaindex.ai/llamaparse/general/pricing/)). The honest promise is "removed from search immediately; purged within N days", backed by an automated test that a deleted document returns zero rows for every role.

Dedicated engines are worth revisiting only at tens of millions of chunks, and then as a derived index rebuilt from Postgres:

- **Qdrant** has the best feature set: tenant-aware indexes, server-side BM25, and per-tenant scoring statistics since v1.19 ([Qdrant multitenancy](https://qdrant.tech/documentation/guides/multitenancy/)).
- **Weaviate's** tenant-per-shard model gives the cleanest whole-account delete ([Weaviate multi-tenancy](https://docs.weaviate.io/weaviate/manage-collections/multi-tenancy)).
- **Turbopuffer** documents no timing for physical deletion ([turbopuffer write docs](https://turbopuffer.com/docs/write)).
- **Chroma Cloud** went read-only on 7 December and stops serving reads on 22 December 2026 ([Chroma wind-down](https://www.trychroma.com/cloud-wind-down)).

## Retrieval: near-tied embeddings, two-armed recall, one cheap rerank

**Embedding choice matters less than it looks.** The one independent multi-domain test found covered 200 questions over financial reports, CUAD contracts, technotes and PubMed. It scored **Voyage 4 Large 0.851, Gemini Embedding 2 0.830, voyage-4 0.829, voyage-4-lite 0.793 and gemini-embedding-001 0.785 nDCG@10**, with no significant difference across that top group, against **0.657 for OpenAI text-embedding-3-small** ([AIMultiple](https://aimultiple.com/embedding-models)). Operational factors therefore decide.

**voyage-4** ($0.06/M) or **voyage-4-lite** ($0.02/M) at 1024 dims come with **200M free tokens**. The Voyage 4 family shares one embedding space, so you can later re-embed documents with voyage-4-large without touching query embeddings ([Voyage pricing](https://docs.voyageai.com/docs/pricing); [MongoDB update](https://www.mongodb.com/products/updates/the-voyage-4-series-now-available)). It also puts embeddings and reranking on one key and one bill.

Choose **Gemini Embedding 2** instead if Hindi documents become common (69.9 on multilingual MTEB) or a single Google bill matters. It costs $0.20/M, has **no `task_type` field** (prefixes go in the text), and **silently truncates input beyond 8,192 tokens** ([Gemini embeddings](https://aistudio.google.com/docs/embeddings); [Google DeepMind](https://deepmind.google/models/gemini/embedding/)). Avoid gemini-embedding-001: its **2,048-token input cap** clashes with whole-table chunks.

EmbeddingGemma runs in Node through Transformers.js in q8 or q4 (fp16 is unsupported) as a zero-cost fallback, but v1 has only a 2K-token context ([Hugging Face](https://huggingface.co/blog/embeddinggemma)). EmbeddingGemma 2 raises that to 8,192 tokens, but Transformers.js support isn't stated ([Gemma site](https://gemma.ai/models/embeddinggemma/)). Two things were not checked in this research: Voyage's data-retention terms, and its Hindi quality.

**The keyword arm needs a judgment call, because the research notes disagree.** Built-in Postgres `ts_rank_cd` is not BM25 ([Supabase hybrid search](https://supabase.com/docs/guides/ai/hybrid-search)), and true BM25 depends on the host:

- pg_textsearch (PostgreSQL License, v1.0) on Tiger Data, and in preview on AlloyDB and Cloud SQL ([PostgreSQL news](https://www.postgresql.org/about/news/pg_textsearch-v10-3264); [Tiger Data](https://www.tigerdata.com/newsroom/google-cloud-brings-native-bm25-full-text-search-to-alloydb-and-cloud-sql-via-tiger-datas-pg_textsearch));
- ParadeDB `pg_search` as a Railway template ([ParadeDB](https://www.paradedb.com/blog/railway)), reported as AGPL ([awesome-search](https://frutik.github.io/awesome-search/Tools/ParadeDB));
- `lakebase_text` on Neon, which stopped offering pg_search to new projects on 19 March 2026 ([Neon changelog](https://neon.com/docs/changelog/2026-04-03));
- nothing on Render's extension list ([Render extensions](https://render.com/docs/postgresql-extensions)).

A shared BM25 index also lets other users' documents shift one user's scores through corpus-wide IDF statistics, which is why Qdrant had to add per-tenant statistics. `ts_rank_cd` uses no corpus statistics, so it has no such leak.

My position: **start with built-in `tsvector`**. RRF consumes only ranks, and a cross-encoder reranks the fused list anyway, so the weaker keyword ranking costs less than it would on its own. Move to pg_textsearch if the golden set shows keyword misses. No benchmark compares the two on small per-user corpora, so treat this as a call to test. Two practical checks matter more than the ranking function:

- Unquoted words in `websearch_to_tsquery` are ANDed, so a long question can match nothing; build an OR query from its terms.
- Run `ts_debug` on strings like "14.2" and "INV-2024-0042". Mis-tokenized identifiers silently defeat keyword search.

Back this up with a deterministic path: regex-extract clause numbers, invoice IDs, amounts and dates from the question, and match them directly against chunk text.

**Fusion and reranking.** Take about 50 vector hits, 50 keyword hits and the exact-ID matches, and fuse them with **RRF at k=60** in one SQL statement. RRF is "fully unsupervised and not even requiring score calibration". Elastic beat it with a weighted sum only after about **40 annotated queries** ([Elastic](https://www.elastic.co/search-labs/blog/improving-information-retrieval-elastic-stack-hybrid)), and a tuned convex combination generalizes better than a tuned RRF ([Bruch et al.](https://arxiv.org/pdf/2210.11934.pdf)). So switch fusion only once the golden set is that large.

Then rerank with **Voyage rerank-3-lite** ($0.02/M; rerank-3 is $0.05/M, and new users get 200M free tokens). It has a 32K context, so whole tables and parent sections fit without truncation. Voyage reports gains of **+20.33% nDCG@10 over a BM25 first stage and +6.38% over voyage-4-large**, but these are vendor numbers, and its docs give **no score range or threshold guidance** ([Voyage rerank-3](https://blog.voyageai.com/2026/09/30/rerank-3/); [Voyage reranker docs](https://docs.voyageai.com/docs/reranker)).

The alternatives:

- **zerank-2** ($0.025/M) outputs **calibrated 0-1 scores**, which makes it the better fit if threshold abstention is central. Its open weights are non-commercial; commercial use goes through the API ([ZeroEntropy](https://www.zeroentropy.dev/articles/smarter-context-compression-for-llm-pipelines-zerank-2-as-a-calibrated-classifier/); [HF zerank-2](https://huggingface.co/zeroentropy/zerank-2)).
- **Cohere Rerank 4** is priced per search ($2-2.50 per 1,000 searches, per aggregators) and splits documents longer than 500 tokens into extra billable units ([OpenRouter](https://openrouter.ai/models/cohere/rerank-4-pro); [Cohere pricing](https://cohere.com/pricing)).
- **LLM rerankers** matched Voyage rerank-3 and Cohere Rerank 4 Pro at 20-45% of their cost in one single-author study, but Google's content filter blocked 6.8% of queries to its Gemini model in that study ([arXiv 2611.35121](https://arxiv.org/abs/2611.35121)). That is unacceptable for contracts and policies.

Expect reranking to add a few hundred milliseconds: the median for Voyage rerank-2.5 was about 330-470 ms for 50-100 candidates ([arXiv 2511.09545](https://arxiv.org/pdf/2511.09545)).

**Query-side additions are mostly unnecessary.** The one a chat app clearly needs is a conversational rewrite: one cheap call that turns "what about the termination fee?" into a standalone query and keeps identifiers verbatim. Skip HyDE and multi-query. HyDE's headline gains came from weak zero-shot retrievers ([particula.tech](https://particula.tech/blog/hyde-rag-query-rewriting)), the end-to-end evidence is a single unreplicated benchmark ([DEV benchmark](https://dev.to/gabrielanhaia/hyde-multi-query-decomposition-which-query-rewrite-actually-moves-recall-1m08)), and a hallucinated passage can inject wrong numbers into the search.

### The budget goes on uploads, not questions

| Operation | Pick | Cost at list price (my arithmetic from cited prices) |
|---|---|---|
| Parse a mostly digital 300-page PDF (30-60 hard pages) | Gemini 3 Flash on routed pages | ≈$0.07-0.13 |
| Parse a fully scanned 300-page PDF | Gemini 3 Flash on every page | ≈$0.65 (Mistral OCR 3 $0.60; Gemini 2.5 Flash-Lite ≈$0.10) |
| Embed a 300-page PDF (150k-250k tokens) | voyage-4 | ≈$0.01-0.015, free inside the 200M free tokens |
| Optional LLM context per chunk, 300-page PDF | Gemini 2.5 Flash-Lite with caching | ≈$0.30-0.75 |
| Rerank one question (50 × 400-token chunks) | Voyage rerank-3-lite | ≈$0.0004 |
| Sufficiency judge plus answer (8k context, 500 tokens out) | Gemini 2.5 Flash-Lite | ≈$0.002 |
| Same answer on a mid-tier model | Gemini 3.6 Flash | ≈$0.008 until 31 Dec 2026, then double |

At these rates **$2/day covers hundreds to thousands of questions, but only about three fully scanned 300-page uploads**. The binding control is therefore a per-visitor daily page quota plus a global spend cap, not the choice of model. Budget at 2027 prices: Gemini 3.6 and 3.8 Flash move from $0.75/$3.75 to $1.50/$7.50 per million tokens on 1 January 2027 ([Gemini pricing](https://aistudio.google.com/docs/pricing)).

## Declining safely takes three gates and a labeled golden set

Retrieval makes generators worse at saying no. Google's ICLR 2025 "Sufficient Context" work found that RAG "paradoxically reduces the model's ability to abstain". **Gemma's wrong-answer rate rose from 10.2% with no context to 66.1% with insufficient context.** A prompted Gemini 1.5 Pro classified context sufficiency with **≥93% accuracy**, and combining that label with self-rated confidence raised accuracy on the answered questions by **2-10%** ([arXiv 2411.06037](https://arxiv.org/abs/2411.06037); [Google Research](https://research.google/blog/deeper-insights-into-retrieval-augmented-generation-the-role-of-sufficient-context/)).

That argues for three gates, in order of cost:

1. **Reranker threshold.** If the top reranker score falls below a low threshold, decline without calling the generator at all.
2. **Sufficiency judge.** In the band between a low and a high threshold, a Flash-Lite-class judge returns `{sufficient, missing}` as structured output.
3. **Quote check.** The generator must answer only from the context, or emit `INSUFFICIENT`, and must attach a quote to every claim. Each quote is checked as an exact substring of its cited chunk after NFKC, whitespace and punctuation normalization. Unverified claims are dropped, and every number or ID in the answer must appear inside a verified quote.

Calibrate both thresholds on your own unanswerable questions, and pick the operating point by a target selective accuracy such as 95%, not by F1. Thresholds do not carry across vendors or model versions, which is where zerank-2's calibrated scores earn their keep.

If Claude writes the answers, its Citations API does the quote extraction itself. With custom-content documents it cites your RAG chunks as-is, the returned pointers are guaranteed valid, and `cited_text` does not count toward output tokens. Two limits: it cannot be combined with structured outputs, and it does not guarantee that every claim gets a citation ([Claude Citations docs](https://platform.claude.com/docs/en/build-with-claude/citations)). Claude pricing was not part of this research. With Gemini, run the substring check yourself.

Treat retrieved text strictly as quoted data. Give neither the judge nor the generator any tools. A "partial answer" mode keeps coverage up without risking wrong claims: answer the verified claims and say plainly what the documents did not contain.

**Evaluation** has to be built before tuning, because nothing else tells you whether a change helped. Start with about 100 questions from your own documents, labeled with their gold chunk or page:

- roughly 25% exact-term lookups;
- 20% table and number questions;
- 20% paraphrased questions;
- 10% multi-document comparisons;
- **25% plausible but unanswerable questions**.

For each change, track:

- retrieval: recall@5/10/20 and MRR before and after reranking, a few lines of TypeScript;
- answers: correctness, faithfulness and citation validity;
- abstention: selective accuracy, coverage and **false-answer rate on unanswerable questions**, the product's key metric.

Tool choices:

- **autoevals** gives you native TypeScript scorers, including `Faithfulness`, `ContextRecall` and `ContextPrecision` ([autoevals](https://www.braintrust.dev/docs/reference/autoevals/typescript-api)).
- **promptfoo** is a Node CLI with RAG assertions, useful for comparing embedders and rerankers side by side ([promptfoo RAG guide](https://www.promptfoo.dev/docs/guides/evaluate-rag/)).
- **Langfuse** adds managed LLM judges and, since May 2026, TypeScript code evaluators, if you already trace with it ([Langfuse LLM-as-a-judge](https://langfuse.com/docs/evaluation/evaluation-methods/llm-as-a-judge); [Langfuse changelog](https://langfuse.com/changelog/2026-05-28-code-evaluators)).

Ragas and DeepEval would need a Python sidecar. Keep expectations modest: 200 questions still left the top six embedding models with **±0.035 nDCG@10 confidence intervals** and statistically tied ([AIMultiple](https://aimultiple.com/embedding-models)). With 100 questions, trust only large, paired differences.

Two additions round this out. Index the golden-set documents in a Gemini File Search store and run the same questions against it. That is a legitimate baseline that shows whether your pipeline beats Google's managed one. Separately, hand-check 10-20 of your own table-heavy and scanned pages to measure parser accuracy directly, since no benchmark found here maps onto answer correctness.

## Conclusion

The storage decision and the quality decisions turn out to be separate problems. The embedding and reranking options sit inside each other's confidence intervals. The store, by contrast, is decided by deletion, versioning and isolation semantics, and there Postgres wins outright over the more familiar LanceDB. Postgres does not search better. It turns three privacy promises into one transaction and one database-enforced policy, where LanceDB needs a scheduled maintenance job and correct code on every query. The brief's "build it yourself" rule points the same way as the requirements: File Search and RAG Engine are not only off-limits in spirit, they also lack the table-aware chunking, hybrid search and section citations the product needs.

Quality risk sits at the two ends of the pipeline, not in the middle. One parsed page in ten carries dropped or invented content even with the best parsers. Generators handed insufficient context hallucinate far more than generators handed none. Engineering time therefore buys the most in the page router and numeric cross-checks at ingestion, and in the three abstention gates and the unanswerable questions in the golden set at the output. A small set of open questions remains, and only the golden set can answer them:

- how often LiteParse routes pages correctly;
- whether Gemini 3 Flash or Mistral OCR transcribes tables more faithfully on your documents;
- whether `ts_rank_cd` is enough without a BM25 extension;
- where the reranker thresholds should sit.
