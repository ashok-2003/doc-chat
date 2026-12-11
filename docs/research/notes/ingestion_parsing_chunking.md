# Ingestion for a TS "chat with your documents" app: parsing (PDF/table/scanned/DOCX/MD) and chunking (as of 2026-12-10)

Scope: parsing long, table-heavy and scanned PDFs plus DOCX/TXT/MD into clean structured text, then chunking with tables kept whole and page/section metadata kept for citations. Product constraints used for judgments: TypeScript (Node/Express + Next.js) on a container host; 25 MB / 300 pages per file, 10 docs per user; exact page/section citations; "a wrong answer is worse than no answer"; ~$2/day AI spend; must build the product (libraries/APIs OK, no ready-made doc-chat product).

Method notes: GitHub stars/licenses/last-push and npm latest versions were pulled live from the GitHub REST API and npm registry on 2026-12-10 (cited as the repo / npm page). Prices are list prices read on 2026-12-10 unless another date is given; most vendor pricing pages carry no effective date. Two fetched pages (MinerU README, Unstructured docs) contained embedded instructions aimed at AI agents; they were ignored.

## Q1. Per-parser capabilities: tables, scanned pages, layout/headers, page/bbox metadata, runtime, license, price, privacy

### Takeaway
No single TS-native library does tables + OCR + layout well. TS-native options (pdf.js/unpdf/pdf-parse, LiteParse, Kreuzberg/Xberg, mammoth) cover text layers, page numbers, DOCX and, in LiteParse's case, per-page routing. Good table/scan quality comes from hosted APIs (Mistral OCR, Gemini, LlamaParse, Datalab, Reducto, Azure, Unstructured) or Python-only engines (Docling, Marker, MinerU, PaddleOCR-VL, olmOCR) that need a sidecar container. For a $2/day budget the cheapest credible "hard page" options are Gemini Flash-class models (paid tier) and Mistral OCR ($2-4 per 1,000 pages). Docling (MIT) is the strongest self-hostable sidecar if the team accepts a ~4.4 GB CPU image.

### Cited Findings

**A. TS-native, text layer only (pdf.js family)**
- pdfjs-dist latest 6.5.438 (published 2026-11-01), Apache-2.0; mozilla/pdf.js 54.3k stars, pushed 2026-12-10 — [npm pdfjs-dist](https://www.npmjs.com/package/pdfjs-dist); [GitHub mozilla/pdf.js](https://github.com/mozilla/pdf.js)
- unpdf latest 3.0.0 (2026-12-07), MIT, 1.3k stars; pdf-parse latest 2.4.5 (2025-10-20), Apache-2.0 — [npm unpdf](https://www.npmjs.com/package/unpdf); [GitHub unjs/unpdf](https://github.com/unjs/unpdf); [npm pdf-parse](https://www.npmjs.com/package/pdf-parse)
- All three wrap Mozilla pdf.js. unpdf targets Node, browsers and serverless/edge runtimes. In Node, unpdf needs `pdfjs-dist` plus a `definePDFJSModule` call. The serverless build has no worker, so parsing runs on the event loop; one source advises racing untrusted PDFs against a timeout. pdfjs-dist memory use is reported as unpredictable on large PDFs — [PkgPulse guide (2026)](https://www.pkgpulse.com/guides/unpdf-vs-pdf-parse-vs-pdfjs-dist-pdf-2026); [chudi.dev](https://chudi.dev/blog/serverless-pdf-processing-unpdf-vs-pdfparse)
- Scanned PDFs return empty text under unpdf. OCR is needed for image-only documents — [chudi.dev](https://chudi.dev/blog/serverless-pdf-processing-unpdf-vs-pdfparse)
- Conflict: blogs call pdf-parse "unmaintained" ([PkgPulse](https://www.pkgpulse.com/guides/unpdf-vs-pdf-parse-vs-pdfjs-dist-pdf-2026)), but npm shows a 2.x line published as recently as 2025-10-20 ([npm pdf-parse](https://www.npmjs.com/package/pdf-parse)). The "unmaintained" claim likely predates v2.

**B. LlamaIndex LiteParse (TS-usable, local, open source; verified it exists)**
- Apache-2.0. Rust core on the PDFium C library, with bindings for Node/TS (`@llamaindex/liteparse`), Python, Rust and browser WASM (`@llamaindex/liteparse-wasm`), plus a `lit` CLI — [GitHub run-llama/liteparse README](https://github.com/run-llama/liteparse)
- 13.7k stars, pushed 2026-12-10. npm `@llamaindex/liteparse` latest 2.23.3 (2026-12-09) — [GitHub](https://github.com/run-llama/liteparse); [npm](https://www.npmjs.com/package/@llamaindex/liteparse)
- Tables: Markdown output rebuilds tables with rule-based heuristics. `--extract-blocks` returns table cells as objects with their own bboxes. OCR: Tesseract is built in and on by default. OCRia-nano is opt-in on CPU, and external HTTP OCR servers (EasyOCR, PaddleOCR) are supported — [README](https://github.com/run-llama/liteparse)
- Citation metadata: text items and word boxes carry bboxes (top-left origin, 72-DPI space) and page numbers. Outputs are Markdown, JSON and text. Office files are converted to PDF through LibreOffice, which is an extra dependency — [README](https://github.com/run-llama/liteparse)
- LlamaIndex's own README says LlamaParse (cloud) gives significantly better results on dense tables, multi-column layouts, charts, handwriting and scans. It calls LiteParse's Markdown reconstruction heuristic — [README](https://github.com/run-llama/liteparse)
- Self-reported benchmarks as of 2026-09-09: ParseBench 0.364, opendataloader-bench 0.886, olmOCR-bench 39.6%. With PaddleOCR: 0.389 / 0.901 / 42.2% — [README](https://github.com/run-llama/liteparse)

**C. LlamaParse (hosted API; REST plus TS examples)**
- v2 tiers in credits per page: Fast 1, Cost-effective 3, Agentic 10, Agentic Plus 25. Pay-as-you-go is $1.50 per 1,000 credits ($1.25 on Pro). Add-ons: high-effort confidence scores +5 credits per page. Parsed files are cached for 48 h, so re-parsing in that window is free. Retained files cost 100 credits per GB per day; ephemeral files (with an expiration) carry no storage charge. The page has no date; read 2026-12-10 — [LlamaParse pricing docs](https://developers.llamaindex.ai/llamaparse/general/pricing/)
- Free credits: a third-party 2026 article says pay-as-you-go includes 10,000 free credits per month. The official pricing page read here does not state it — [Activepieces (2026, third party)](https://www.activepieces.com/blog/llamaparse-pricing-plans-credits-costs-2026)
- A TypeScript parse example exists in the docs — [LlamaParse TS example](https://developers.llamaindex.ai/llamaparse/parse/examples/parse_pdf_typescript/)

**D. Mistral OCR / Document AI (hosted API, official TS SDK)**
- Current list prices: OCR 4.1 (`ocr-4-1`) $4 per 1,000 pages; OCR 3 (`ocr-3-25-12`) $2 per 1,000 pages. Regional inference adds 10%. Batch/annotation prices were not visible on the page. Read 2026-12-10 — [Mistral pricing](https://docs.mistral.ai/inference/pricing)
- At launch (Dec 2025), OCR 3 was $2 per 1,000 pages, $1 per 1,000 with the Batch API, and annotations $3 per 1,000 — [Mistral OCR 3 announcement](https://mistral.ai/news/mistral-ocr-3); [MarkTechPost 2025-12-19](https://www.marktechpost.com/2025/12/19/mistral-ai-releases-ocr-3-a-smaller-optical-character-recognition-ocr-model-for-structured-document-ai-at-scale/)
- Tables: `table_format` takes `null` (inline Markdown, the default), `markdown` or `html`, the last two returning tables separately. `extract_header` and `extract_footer` move headers and footers into their own per-page fields; table format and header/footer extraction need OCR 2512 or newer. Each page has an `index`. Images carry bboxes. `include_blocks` (OCR 4+) adds paragraph-level bboxes. Inputs include PDF, DOCX, PPTX and images. The TS SDK is `@mistralai/mistralai` — [Mistral basic OCR docs](https://docs.mistral.ai/capabilities/document_ai/basic_ocr/)
- `@mistralai/mistralai` latest 4.1.0 (2026-12-02), Apache-2.0 — [npm](https://www.npmjs.com/package/@mistralai/mistralai)
- Privacy: Mistral's help center says the OCR API is excluded from its training programs on both Experiment and Scale plans, and says OCR benefits from Zero Data Retention by default — [Mistral help center](https://help.mistral.ai/en/articles/323757-do-you-use-my-user-data-to-train-your-artificial-intelligence-models). Mistral's ZDR docs describe ZDR as a separate, approval-based control — [Mistral ZDR docs](https://docs.mistral.ai/admin/monitor-comply/zero-data-retention). A third party says retention is "not stated" without ZDR — [aipolicydesk](https://www.aipolicydesk.com/blog/document-extraction-ocr-api-data-retention-comparison-2026). These conflict.

**E. Gemini native PDF understanding (hosted, `@google/genai` TS SDK)**
- Limits are 1,000 pages per PDF and 50 MB per file. Pages are rendered to roughly 2 MP images (288 DPI). Tokens per page: Gemini 3/4 about 280 (low), 560 (medium, default) or 1,120 (high); Gemini 2.5 a flat 258. Embedded PDF text is extracted alongside the page images at no extra token charge. Files API uploads are kept 48 h. The docs say models can transcribe documents to HTML while preserving layout. The page has no date; its REST examples use `Api-Revision: 2026-05-20` — [Gemini document processing docs](https://aistudio.google.com/docs/document-processing)
- Paid prices per 1M tokens (input/output): Gemini 2.5 Flash-Lite $0.10/$0.40; Gemini 3 Flash Preview $0.50/$3.00; Gemini 4 Hydrogen $1.50/$7.50. Batch is 50% off. **Free-tier content is used to improve Google products; paid-tier content is not.** Read 2026-12-10 — [Gemini API pricing](https://aistudio.google.com/docs/pricing)
- `@google/genai` latest 3.9.0 (2026-12-10) — [npm](https://www.npmjs.com/package/@google/genai)
- Google Document AI Layout Parser (which includes initial chunking) is $10 per 1,000 pages, and re-chunking is $0.02 per 1,000 pages. This comes from a search-engine summary of the official pricing page, not a direct read — [Document AI pricing](https://cloud.google.com/document-ai/pricing)

**F. Docling and docling-serve (IBM; Python; self-hostable REST)**
- docling: MIT, 71.8k stars, pushed 2026-12-10, Python 3.10+. Handles DOCX, PPTX, XLSX, HTML and more. Offers advanced PDF understanding (layout, reading order, tables), OCR for scans and the GraniteDocling VLM — [GitHub docling](https://github.com/docling-project/docling)
- docling-serve: MIT, 2.0k stars. Endpoint `POST /v1/convert/source` (stable v1 API), with docs at `/docs` and a UI at `/ui`. Images: `docling-serve-cpu` 4.4 GB; base image 8.7 GB (amd64) or 4.4 GB (arm64); CUDA 13 images. A "slim" image without model weights is "coming soon". The README uses `v1.42.0` as an example tag — [GitHub docling-serve](https://github.com/docling-project/docling-serve)
- Third-party docs say presigned download URLs need docling-serve v1.22.0+ — [docling-java client docs](https://docling-project.github.io/docling-java/0.6.0/docling-serve/serve-client/)
- Chunking: HybridChunker repeats the table header in every chunk when a table spans chunks (`repeat_table_header`, default True). It is tokenizer-aware, splits oversized chunks and merges undersized peers that share headings (see Q4) — [Docling chunking docs](https://docling-project.github.io/docling/concepts/chunking/)

**G. Marker (Datalab; Python) and the Datalab hosted API**
- Code is Apache-2.0 (GitHub API shows Apache-2.0; 41.2k stars; pushed 2026-12-08). Weights use a modified OpenRAIL-M license, free for research, personal use and startups under $5M in funding/revenue; other commercial use needs a paid license — [GitHub datalab-to/marker](https://github.com/datalab-to/marker)
- Datalab's Chandra README gives the weights threshold as <$2M, which is inconsistent with Marker's $5M — [GitHub datalab-to/chandra](https://github.com/datalab-to/chandra)
- Tables come out as HTML `<table>` or as JSON blocks with bboxes. Digital tables are rebuilt from the text layer on CPU; scanned or low-confidence tables fall back to a VLM. `--use_llm` merges tables across pages. Headers and footers are removed by default. JSON carries a polygon per block plus `section_hierarchy`. `--paginate_output` adds page numbers. Inputs: PDF, images, PPTX, DOCX, XLSX, HTML, EPUB. OCR: `fast` uses ONNX OCR on CPU; `balanced`/`vllm` use the Surya VLM and need a GPU (or llama.cpp) — [Marker README](https://github.com/datalab-to/marker)
- Datalab hosted Convert: Fast $1, Balanced $3, Accurate $7.50 per 1,000 pages; Lite $0.375 per 1,000. Sharing data for training takes 25% off; EU processing adds 25%. One-time credit of $10 (work email) or $5 (personal email), plus the same again on adding a card. No effective date on the page; read 2026-12-10 — [Datalab pricing](https://www.datalab.to/pricing)
- Marker's README instead cites about 5,000 free pages per month, opt-in zero data retention and SOC 2 Type 2 — [Marker README](https://github.com/datalab-to/marker). The free-tier statements conflict between the two pages.

**H. MinerU (OpenDataLab; Python)**
- The license is the "MinerU Open Source License": Apache 2.0 plus extra terms. A separate commercial license is required above 100M MAU or $20M monthly revenue. **Online services built on MinerU must prominently state that MinerU is used** — [MinerU LICENSE.md](https://github.com/opendatalab/MinerU/blob/master/LICENSE.md)
- The repo has 85.0k stars. Older listings show AGPL-3.0 (for example, the opendataloader-bench table), which is now stale — [GitHub MinerU](https://github.com/opendatalab/MinerU); [opendataloader-bench](https://github.com/opendataloader-project/opendataloader-bench)
- The README highlights v4.4 (4.3 improved table structure and cell text). It supports DOCX and many Office formats but does not parse plain-text files. Basic tier (ONNX) needs about 2 GB RAM on CPU; the `full` extra needs a ≥8 GB NVIDIA GPU. Free demos run on Hugging Face and ModelScope — [MinerU README](https://github.com/opendatalab/MinerU)

**I. Unstructured (open source plus hosted API)**
- Open source: Apache-2.0, 15.8k stars, pushed 2026-12-09, Python — [GitHub Unstructured-IO/unstructured](https://github.com/Unstructured-IO/unstructured)
- Hosted per page: Balanced $0.010 (default); Best $0.015; legacy Fast $0.002 (text only); legacy Hi-Res $0.020 (tables, layout, coordinates); legacy VLM $0.030. Personal plan: one-time $150 credit. Zero data retention is only for Dedicated Instance and in-VPC deployments. No date on the page; read 2026-12-10 — [Unstructured pricing](https://unstructured.io/api-key-hosted)
- Earlier history: Hi-Res was $10 per 1,000 pages at the 2024 per-page launch (pre-2025, outdated) — [Unstructured blog](https://unstructured.io/blog/introducing-unstructured-serverless-api)
- Chunking: a `Table` element is never combined with other elements; oversized tables are text-split into `TableChunk`s. Default `max_characters` is 500. `orig_elements` keeps per-element `page_number` and coordinates — [Unstructured chunking docs](https://docs.unstructured.io/open-source/core-functionality/chunking)

**J. Microsoft MarkItDown (Python)**
- MIT, 200.7k stars, pushed 2026-12-03 — [GitHub microsoft/markitdown](https://github.com/microsoft/markitdown)
- The PDF converter has no OCR, so scanned PDFs yield nothing — [MarkItDown PDF docs (Mintlify)](https://www.mintlify.com/microsoft/markitdown/formats/pdf)
- opendataloader-bench scores: table TEDS 0.273, heading MHS 0.000 — [opendataloader-bench](https://github.com/opendataloader-project/opendataloader-bench)

**K. Reducto (hosted)**
- Parse: r-1 $10 per 1,000 pages; r-1 mini $1 per 1,000 pages. Deep Extract and Deep Split are $40 per 1,000. Batch is 20% off. Standard plan includes $150 of free usage. A Zero Data Retention agreement is listed only for Growth and Enterprise. No date on the page; read 2026-12-10 — [Reducto pricing](https://reducto.ai/pricing)
- New per-product pricing took effect 2026-09-01 — [Reducto pricing migration](https://docs.reducto.ai/reference/pricing-migration)

**L. Chunkr (Lumina AI)**
- Open source under AGPL-3.0; 4.2k stars; pushed 2026-09-09 — [GitHub lumina-ai-inc/chunkr](https://github.com/lumina-ai-inc/chunkr)
- A third-party directory says Chunkr is joining Extend and the hosted API shuts down on 2026-11-15. Not verified on a primary source — [everydev listing](https://www.everydev.ai/tools/chunkr)

**M. Azure Document Intelligence Layout (hosted; JS SDK exists)**
- v4.0 (2024-11-30 GA) Layout outputs Markdown (`outputContentFormat=markdown`), with tables as HTML to keep merged cells and multi-row headers. Tables include row/column spans, a `columnHeader` flag per cell and `boundingRegions` with page numbers. Paragraph roles include `pageHeader`, `pageFooter`, `pageNumber`, `title` and `sectionHeading`. OCR is built in. Limits: up to 2,000 pages, 500 MB on S0. DOCX is supported (3,000 characters = 1 page unit). SDKs include C#, Python, Java and JavaScript — [MS Learn layout docs (updated 2026-10-19)](https://learn.microsoft.com/en-us/azure/ai-services/document-intelligence/prebuilt/layout)
- For tables that span pages, the same doc's guidance is to post-process into a single table yourself — [MS Learn layout docs](https://learn.microsoft.com/en-us/azure/ai-services/document-intelligence/prebuilt/layout)
- Price: the free tier covers 0-500 pages per month — [Azure pricing page](https://azure.microsoft.com/en-us/pricing/details/document-intelligence/). A forum answer, not an official price, says ~$10 per 1,000 pages for prebuilt-layout and ~$1.50 per 1,000 for Read OCR — [MS Learn Q&A](https://learn.microsoft.com/en-us/answers/a/12439288)

**N. AWS Textract**
- AnalyzeDocument Tables is billed per 1,000 pages. Layout is free when combined with Forms, Tables or Queries. The official page's examples were inconsistent in the search snippets, and a 2026 third party says Tables costs ~$15 per 1,000 pages — [AWS Textract pricing](https://aws.amazon.com/textract/pricing/); [Activepieces (third party)](https://www.activepieces.com/blog/aws-textract-pricing-2026-cost-per-1000-pages)

**O. DOCX: mammoth.js (TS-native)**
- BSD-2-Clause; 6.4k stars; npm `mammoth` 1.13.1 (2026-12-05). Converts DOCX to HTML. Tables are supported (table formatting such as borders is ignored; text formatting in cells is kept). Headings map via style map (`Heading 1` becomes `h1` by default). Markdown output is deprecated: convert the HTML to Markdown with another library. **It does no sanitisation**, so untrusted input needs care. `extractRawText` is also available — [GitHub mammoth.js](https://github.com/mwilliamson/mammoth.js); [npm](https://www.npmjs.com/package/mammoth)
- The README does not say whether merged cells map to colspan/rowspan.

**P. Notable 2025-2026 newcomers**
- **opendataloader-pdf** (Hancom-backed project): Apache-2.0 (v2+; earlier MPL-2.0), 30.4k stars. npm `@opendataloader/pdf` 2.6.0 (2026-12-10) wraps a Java CLI, so it needs Java 11+ in the container — [GitHub](https://github.com/opendataloader-project/opendataloader-pdf); [npm](https://www.npmjs.com/package/@opendataloader/pdf)
  - Local mode is rule-based, with no GPU and no OCR, and handles simple bordered tables only. Hybrid mode sends complex pages to a local `docling-fast` backend (Python), which adds OCR for scans and borderless tables.
  - JSON gives every element a bbox and a 1-indexed page number. Reading order uses XY-Cut++. Headers and footers are filtered.
  - By default it filters hidden text (transparent or zero-size fonts, off-page content), which defends against prompt injection hidden in uploaded PDFs.
  - Source for the above: [README](https://github.com/opendataloader-project/opendataloader-pdf)
- **Kreuzberg → renamed Xberg**: Rust core with native Node bindings (`@kreuzberg/node` 4.10.2, 2026-07-12, MIT; NAPI-RS) and a WASM build. It supports Tesseract OCR and returns tables in Markdown. The repo is now xberg-io/xberg (9.7k stars, MIT) — [GitHub xberg-io/xberg](https://github.com/xberg-io/xberg); [docs.rs kreuzberg](https://docs.rs/crate/kreuzberg/latest/source/README.md); [npm @kreuzberg/node](https://www.npmjs.com/package/@kreuzberg/node)
- **PaddleOCR-VL** (0.9B VLM, Oct 2025, latest PaddleOCR-VL-1.8 on 2026-12-07) is #1 on OmniDocBench (see Q2). The PaddleOCR repo is Apache-2.0 with 94.2k stars — [OmniDocBench README](https://github.com/opendatalab/OmniDocBench); [GitHub PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR); [PaddleOCR-VL paper](https://arxiv.org/pdf/2510.14528)
- **Chandra / Chandra 2** (Datalab OCR VLM): code Apache-2.0, weights modified OpenRAIL-M; 12.8k stars — [GitHub datalab-to/chandra](https://github.com/datalab-to/chandra)
- **olmOCR** (Ai2): Apache-2.0, 19.9k stars, last pushed 2026-03-25 — [GitHub allenai/olmocr](https://github.com/allenai/olmocr)
- **Zerox** (TS-native vision-LLM PDF→Markdown): MIT, 12.2k stars. Last push and last npm release were both 2025-05-20, so it looks stale. It needs graphicsmagick and ghostscript — [GitHub getomni-ai/zerox](https://github.com/getomni-ai/zerox); [npm zerox](https://www.npmjs.com/package/zerox)

### Inferences
- **Runtime classification:**
  - TS-native in-process: pdf.js/unpdf/pdf-parse, LiteParse (native Rust binding; LibreOffice only for Office files), Kreuzberg/Xberg (native NAPI), mammoth, Zerox (stale).
  - Hosted API callable from TS: Mistral OCR, Gemini, LlamaParse, Datalab, Reducto, Unstructured, Azure, Textract, Document AI.
  - Python-only, so a sidecar container is needed: Docling/docling-serve, Marker, MinerU, MarkItDown, Unstructured OSS, PaddleOCR-VL, olmOCR, Chandra.
  - Java-sidecar-in-same-container: opendataloader-pdf local mode. Its hybrid mode also needs the Python docling backend.
- **Budget math** at list prices for one 300-page file (my arithmetic):
  - Gemini 2.5 Flash-Lite, every page: about $0.01 input (258 tok × 300 × $0.10/M) plus about $0.07-0.10 output (assuming ~600-800 output tokens/page × $0.40/M), so ≈ $0.10.
  - Gemini 3 Flash at default medium resolution: ≈ $0.05 input plus ≈ $0.60 output, so ≈ $0.65.
  - Mistral OCR 3: $0.60; Mistral OCR 4.1: $1.20.
  - Datalab Balanced: $0.90.
  - LlamaParse Cost-effective: $1.35; LlamaParse Agentic: $4.50.
  - Reducto r-1, Unstructured Balanced, Azure Layout, Document AI Layout Parser: ≈ $3 each.
  - With a $2/day cap, sending every page of every upload to any $10/1,000-page service is not viable (one 300-page upload ≈ $3). Routing only hard pages to a paid model (Q3) is the only way to afford premium parsing.
- **Privacy:** for a demo where users upload private documents, the Gemini free tier is unsuitable because content is used to improve products. Use the paid tier. Mistral's help center claims OCR ZDR by default (conflicting sources). LlamaParse caches files for 48 h. Gemini Files API keeps uploads 48 h. Datalab trains on data only if you opt in for the 25% discount. Unstructured offers ZDR only on dedicated/VPC deployments.
- **Licensing:** MinerU's attribution obligation applies to a public web demo. Marker/Chandra weights are free only under a revenue/funding threshold. Chunkr is AGPL. Docling (MIT), PaddleOCR (Apache-2.0), LiteParse (Apache-2.0) and opendataloader-pdf (Apache-2.0) are the cleanest licenses.
- **Container cost:** Docling's CPU image (4.4 GB) and CPU OCR/table models will make cold starts and RAM a real cost on Railway/Render/Fly-type hosts. A GPU is not needed for Docling's default pipeline, but Marker balanced/vllm, MinerU full, PaddleOCR-VL and olmOCR effectively need GPUs, which are out of scope for a $2/day demo.
- **DOCX:** mammoth (HTML keeps tables) plus an HTML→Markdown step is the TS-native path. DOCX has no page numbers, so citations should use the heading path (section) instead of page. Azure counts DOCX "pages" as 3,000-character units, confirming DOCX has no native page concept for parsers. TXT/MD need no parser; derive the section path from Markdown headings.

### Gaps
- No primary source found for: Mistral OCR max file size/page limits; Gemini's ability to return per-page markers or bboxes in free-form transcription (it can be prompted page by page, but this is not documented as a feature); exact current AWS Textract Tables price; exact Azure Layout price (the official page renders "$-" to fetchers).
- Whether docling-serve exposes chunking endpoints (e.g., `/v1/chunk/hybrid`) or API-key auth is not stated in the README read; check the docling-serve usage docs.
- Whether mammoth maps merged DOCX cells to colspan/rowspan is not documented.
- LlamaParse's monthly free credits and Datalab's free tier conflict between sources.
- The Chunkr hosted shutdown and Extend acquisition come from a directory listing only.
- PaddleOCR-VL model-weight license not confirmed (repo is Apache-2.0).

## Q2. Public benchmarks comparing table extraction / OCR quality (with dates)

### Takeaway
Benchmarks disagree in ranking and most are vendor-built. Consistent signals across them:
- VLM-based parsers and frontier VLMs beat rule/heuristic parsers on tables.
- Mistral OCR trails specialized parsers on table TEDS on OmniDocBench.
- Marker and MarkItDown are weak on tables in two independent-ish benchmarks.
- Among open-source CPU-friendly pipelines, Docling scores well on tables in opendataloader-bench.

Treat every number below as directional.

### Cited Findings
- **OmniDocBench** (OpenDataLab, the MinerU team's group). Benchmark v1.5 → v1.6 on 2026-04-10, → v1.7 on 2026-04-30. The leaderboard table is captioned "v1.6_full"; latest entry 2026-12-07. Overall / Table TEDS / TEDS-S — [OmniDocBench README](https://github.com/opendatalab/OmniDocBench):

  | Model | Overall | Table TEDS | TEDS-S |
  |---|---|---|---|
  | PaddleOCR-VL-1.8 | 97.43 | 96.63 | 98.33 |
  | MinerU2.5-Pro | 95.75 | 93.42 | 95.92 |
  | Qianfan-OCR | 93.90 | 90.53 | 93.31 |
  | MinerU-2.5 | 93.04 | 87.88 | 91.47 |
  | Gemini 3 Pro | 92.91 | 89.15 | 92.96 |
  | Gemini 3 Flash | 92.62 | 89.29 | 93.51 |
  | dots.ocr | 90.77 | 87.18 | 90.58 |
  | DeepSeek-OCR 2 | 90.25 | 83.89 | 87.75 |
  | GPT-5.2 | 86.59 | 82.95 | 87.93 |
  | MinerU-Pipeline | 86.47 | 81.88 | 88.68 |
  | Mistral OCR | 85.66 | 76.78 | 80.93 |
  | Marker | 78.44 | 65.77 | 73.24 |

  Docling has no end-to-end score there.
- The MinerU2.5-Pro paper (Apr 2026) reports 95.69 on OmniDocBench v1.6 with the 1.2B architecture unchanged; these are authors' own results — [arXiv 2604.04771](https://arxiv.org/pdf/2604.04771)
- Critiques of OmniDocBench:
  - PureDocBench (May 2026) argues it contains annotation errors and that leaderboard credibility erodes over time — [arXiv 2605.07492](https://arxiv.org/html/2605.07492)
  - LlamaIndex (Aug 2026) says several models cluster above 94%, so the benchmark no longer separates the leaders — [LlamaIndex blog](https://www.llamaindex.ai/blog/llm-ocr)
- **olmOCR-Bench** (Ai2): 1,403 PDFs, 7,010 unit tests, English only. Results in the olmOCR 2 paper (Oct 2025): Chandra OCR 0.1.0 83.1 (self-reported, not reproduced by Ai2); olmOCR v0.4.0 82.4; Mistral OCR API 72.0 ± 1.1 (Mar 2025 model) — [olmOCR 2 paper, arXiv 2510.19817](https://arxiv.org/html/2510.19817v1); [Codesota summary](https://codesota.com/ocr/benchmark/olmocr-bench)
- Codesota lists Mistral OCR 3 at "78", estimated from a 74% win rate, not measured. Per-category: dots.ocr tables 88.3 vs Chandra 88 (unverified aggregator) — [Codesota](https://codesota.com/ocr/benchmark/olmocr-bench)
- Marker README (self-reported, undated):
  - olmOCR-bench: Marker vllm 83.7, balanced 76.0, fast 66.6, no-OCR 43.6, Docling 50.3.
  - OmniParseBench (Datalab's own): vllm 85.9, balanced 80.5, fast 78.6, Docling 67.5; hosted "accurate" 94.1.
  - Source: [Marker README](https://github.com/datalab-to/marker)
- **ParseBench** (created by LlamaIndex, which discloses it makes LlamaParse). Paper v1 (Apr 2026): LlamaParse Agentic 84.9% overall, Cost Effective 71.9%. VLMs excel at content-level understanding; specialized parsers excel at structure/layout extraction — [arXiv 2604.08538](https://arxiv.org/abs/2604.08538)
- ParseBench 2 (LlamaIndex post dated 2026-11-24; 4,317 page-level tests from 2,645 docs). Overall / Tables / Text — [ParseBench README](https://github.com/run-llama/ParseBench); [LlamaIndex post](https://www.llamaindex.ai/agents/the-most-accurate-ai-document-parser-in-2026):

  | Parser | Overall | Tables | Text |
  |---|---|---|---|
  | LlamaParse Agentic Plus | 91.69 | 94.88 | 90.92 |
  | LlamaParse Agentic | 88.48 | 91.65 | 90.16 |
  | Reducto r-1 | 87.82 | 91.08 | 88.88 |
  | Claude Opus 5.5 (vision model) | 87.55 | 94.23 | 92.95 |
  | LlamaParse Cost Effective | 86.63 | 89.01 | 88.35 |
  | Gemini 4 argon (low) | 85.74 | 92.88 | 89.87 |
  | OCRia-1 (open weight) | 85.59 | 86.31 | 88.04 |
  | Datalab Accurate | 84.53 | 90.41 | 91.32 |
  | Extend Parse 2 | 84.44 | 84.22 | 80.27 |

  Minor conflict: the LlamaIndex post cites Agentic Plus tables at 94.72, the README 94.88. Docling, Marker, MinerU, Mistral OCR and Unstructured have no published ParseBench 2 scores in the README top 10.
- **opendataloader-bench**: vendor-run by the opendataloader project, undated, 200 PDFs, TEDS computed on the 42 docs that contain tables. Overall / Table TEDS / speed in s/page — [opendataloader-bench](https://github.com/opendataloader-project/opendataloader-bench):

  | Engine | Overall | Table TEDS | s/page |
  |---|---|---|---|
  | opendataloader hybrid | 0.907 | 0.928 | 0.463 |
  | nutrient | 0.885 | 0.708 | — |
  | Docling | 0.882 | 0.887 | 0.762 |
  | Marker | 0.861 | 0.808 | 53.9 |
  | Unstructured hi_res | 0.841 | 0.588 | — |
  | MinerU | 0.831 | 0.873 | 5.96 |
  | opendataloader local | 0.831 | 0.489 | 0.015 |
  | pymupdf4llm | 0.732 | 0.401 | — |
  | MarkItDown | 0.589 | 0.273 | — |
  | LiteParse | 0.576 | 0.000 | 1.06 |

  Its license column is stale for Marker (now Apache-2.0 code) and MinerU (now MinerU Open Source License).
- Conflict: LiteParse self-reports 0.886 on opendataloader-bench as of 2026-09-09 ([LiteParse README](https://github.com/run-llama/liteparse)), versus 0.576 overall and 0.000 tables on the bench leaderboard ([opendataloader-bench](https://github.com/opendataloader-project/opendataloader-bench)). The leaderboard probably reflects an older LiteParse version.
- ParseBench note on faithfulness: even the best methods reach about 90% content faithfulness, i.e. dropped or invented content on roughly one page in ten — [LlamaIndex blog, 2026-08-03](https://www.llamaindex.ai/blog/llm-ocr)

### Inferences
- **Gemini 3 Flash** has OmniDocBench table TEDS 89.29, close to Gemini 3 Pro and well above Mistral OCR's 76.78. At ~560 tokens/page it is a strong price/quality pick for the hard-page path. Frontier VLMs (Claude Opus 5.5, Gemini 4) are near the top of ParseBench 2 tables, but cost more per page.
- **Mistral OCR** is cheap but its table score on OmniDocBench is mid-pack. Its OCR-3/4 table improvements are not reflected in an independent table benchmark found here.
- **Open-source CPU sidecar:** Docling has the best table score of the CPU-friendly pipelines on opendataloader-bench (0.887 TEDS). Marker is good only in GPU/VLM modes and is very slow on CPU (53.9 s/page reported).
- **Verdict:** no benchmark maps directly to "chat with your documents" answer correctness. The team should build a small in-house eval: 10-20 of their own table-heavy and scanned pages with hand-checked numbers.

### Gaps
- No independent (non-vendor) benchmark found that compares Gemini Flash, Mistral OCR 3/4, LlamaParse, Docling and Azure on the same table set in late 2026.
- OmniDocBench does not state which version (v1.6 vs v1.7) the current scores use.
- No benchmark numbers found for Kreuzberg/Xberg, mammoth or unpdf (expected, since they are text-layer tools).
- Codesota and the olmOCR-bench per-category numbers are aggregator-reported.

## Q3. Hybrid approach: text layer for plain pages, vision model only for table/scanned/complex pages; cheap page detection in JS/TS; VLM risks and mitigations

### Takeaway
There is direct prior art and a TS library for the router. LiteParse's `isComplex()` returns per-page `needsOcr` reasons (scanned, no-text, garbled, …) and layout reasons (`table-likely`, `multi-column`). Marker and opendataloader-pdf use the same "cheap path first, VLM only for hard/low-confidence pages" design. VLM extraction's main risk is silent, plausible errors (substituted digits, truncated tables). Known mitigations:
- Ground the VLM in the text layer (olmOCR "document anchoring").
- Tie values to bboxes/citations.
- Use field-level checks and confidence routing.

Cross-checking VLM numbers against the PDF text layer is a reasonable, cheap extra guard. It is my inference, not found as a packaged feature.

### Cited Findings
- LiteParse complexity API (TS) — [LiteParse complexity guide](https://developers.llamaindex.ai/liteparse/guides/complexity/):
  - `new LiteParse({ ocrEnabled: false }).isComplex(pathOrBytes)` returns per page `pageNumber`, `needsOcr`, `reasons`, plus raw signals (text coverage, garbled status, `layout`).
  - Reasons that set `needsOcr`: `scanned`, `no-text`, `sparse-text`, `embedded-images`, `garbled`, `vector-text`, `annotation-text`.
  - Layout reasons that never set `needsOcr`: `multi-column`, `table-likely`, `dense-graphics`.
  - The docs suggest routing the needs-OCR pages to a heavier pipeline (e.g., LlamaParse).
- LlamaIndex claims a "very fast (~3.5 ms/page)" decision router (vendor benchmark, via search snippet) — [LiteParse updates, Sep 2026](https://www.llamaindex.ai/blog/liteparse-updates-september-2026)
- Marker's design rebuilds digital tables from the text layer on CPU and falls back to the VLM only for scanned or low-confidence tables (balanced/vllm modes) — [Marker README](https://github.com/datalab-to/marker)
- opendataloader-pdf hybrid mode does fast local Java processing and sends complex pages to an AI backend (docling-fast) — [opendataloader-pdf README](https://github.com/opendataloader-project/opendataloader-pdf)
- More prior art, by title only (not read): LlamaIndex "Parse Gateway: smart page-level document parser routing" — [LlamaIndex blog](https://www.llamaindex.ai/blog/parse-gateway-smart-page-level-document-parser-routing); "Loop engineering with adaptive PDF parsing: start cheap, pay for a heavier parser only when the page needs it" — [Towards Data Science](https://towardsdatascience.com/loop-engineering-with-adaptive-pdf-parsing-start-cheap-pay-for-a-heavier-parser-only-when-the-page-needs-it/)
- Gemini can be billed only for selected pages: "Sliced requests (`processing` options) bill only the selected pages". Embedded PDF text is sent alongside page images at no extra token charge — [Gemini document processing docs](https://aistudio.google.com/docs/document-processing)
- Mistral OCR returns per-page objects with `index`, so routing pages and mapping results back to page numbers is direct — [Mistral basic OCR docs](https://docs.mistral.ai/capabilities/document_ai/basic_ocr/)
- olmOCR "document anchoring": extract text blocks plus coordinates from the PDF (pypdf) and inject them into the VLM prompt with the page image. The authors report "significantly fewer hallucinations". The benefit is absent for scans without a text layer. Paper Feb 2025 — [olmOCR paper, arXiv 2502.18443](https://arxiv.org/pdf/2502.18443)
- VLM OCR failure modes — [LlamaIndex blog, 2026-08-03](https://www.llamaindex.ai/blog/llm-ocr):
  - Plausible invention instead of visible garbling.
  - Silent substitution of unusual values (dates coerced, account numbers drifting to familiar patterns); invoice totals, codes and serials are most exposed.
  - Long tables truncated while staying well-formed (example: a 40-row statement returned as 38 rows with no gap marker).
  - Repetition loops, and non-determinism across runs.
- Mitigations from the same post ([LlamaIndex blog](https://www.llamaindex.ai/blog/llm-ocr)):
  - Field-level evaluation.
  - Per-field confidence routing with a tuned threshold. Token logprobs are not a substitute: they measure linguistic likelihood, not pixel match.
  - Bounding boxes/citations for every value.
  - Segment-then-route layered architecture.
  - Testing on documents the pipeline gets confidently wrong.
- Research benchmarks on numeric/OCR hallucination: FinCriticalED (financial documents, fact-level, argues character metrics hide critical numeric errors) — [arXiv 2511.14998](https://arxiv.org/pdf/2511.14998v1); KIE-HVQA (NeurIPS 2025, OCR hallucination on degraded documents) — [arXiv 2506.20168](https://arxiv.org/abs/2506.20168v2)
- opendataloader-pdf filters hidden or invisible text layers by default as an AI-safety measure. This is relevant because a text-layer-first pipeline will otherwise ingest hidden prompt-injection text — [opendataloader-pdf README](https://github.com/opendataloader-project/opendataloader-pdf)

### Inferences
- **Suggested TS pipeline** (my design, built from the sourced pieces):
  1. Run LiteParse `isComplex()` (or a hand-rolled pdf.js check, below) on every page.
  2. Plain pages: take text straight from the text layer (LiteParse or unpdf) with page numbers.
  3. Pages flagged `needsOcr` or `table-likely`: send only those pages to a vision API. Gemini 3 Flash or 2.5 Flash-Lite on the paid tier, with "transcribe to Markdown/HTML, tables as HTML, do not normalize numbers"; or Mistral OCR with `table_format: "html"` and `extract_header`/`extract_footer`.
  4. Keep the page index for each returned page.
- **Hand-rolled pdf.js detector** (if not using LiteParse): per page, count characters from `page.getTextContent()`, compute text-item area coverage, and check whether `page.getOperatorList()` contains image-paint ops (e.g., `OPS.paintImageXObject`) covering most of the page. Few characters plus a big image means scanned. For tables, cheap heuristics include many short text items aligned in repeated x-columns, many numeric tokens, or ruling lines (`constructPath` ops). This is standard pdf.js API usage, but I did not find a packaged JS library for it other than LiteParse.
- **Numeric cross-check** (for "wrong answer is worse than no answer"): for routed pages that have a text layer, extract all numeric tokens from the pdf.js text layer and require every number in the VLM's table output to appear in that page's text-layer multiset. On mismatch, either fall back to the text-layer rendering of that table (flattened rows) or mark the chunk "low-confidence" so the answerer must quote it with a caveat.
- **Scanned-page checks** (no text layer to compare): use row-count and column-count consistency checks. Optionally run a second cheap OCR (Tesseract via LiteParse) and compare numeric tokens. Always keep the page image reference so the UI can show the source page next to the citation.
- **Prompt rules:** tell the VLM not to "fix" or normalize numbers, to output `[illegible]` rather than guess, and to emit one Markdown/HTML block per table. Set temperature to 0. These follow from the failure modes above; no source quantifies their effect.
- **Cost at the $2/day cap:** with routing, a typical 300-page report where ~10-20% of pages are tables or scans would send 30-60 pages to Gemini 3 Flash, about $0.07-0.13 per document at list price (arithmetic from Q1 prices). This makes premium parsing affordable within the cap; whole-document VLM parsing is not.

### Gaps
- No published accuracy numbers for LiteParse's `isComplex` routing (precision/recall of `table-likely` or `scanned`). Its thresholds are not documented.
- No source found that packages "verify VLM numbers against the text layer" as a feature. The cross-check above is an untested design.
- No quantified hallucination rate found specifically for Gemini Flash or Mistral OCR on tables.

## Q4. Chunking: structure-aware, table-aware, contextual retrieval, late chunking; TS libraries; recommended sizes and overlap

### Takeaway
For this app the evidence favors:
- Structure-aware chunks that follow the Markdown heading hierarchy, each carrying `{docId, pageStart, pageEnd, headingPath}`.
- Tables as atomic chunks, split by rows with the header row repeated only when too large.
- A short contextual prefix (document title + heading path, optionally an LLM-written 50-100-token context).
- Moderate chunk sizes (~200-500 tokens for factoid Q&A, larger or page-level for analytical questions) with little or no overlap.

No TS library implements table-aware chunking with header repeat out of the box. Docling's Python HybridChunker does, so in TS it is ~100 lines of custom code on top of a Markdown splitter. LlamaIndex.TS is deprecated and should not be adopted.

### Cited Findings
- **TS libraries:**
  - **LangChain.js** `@langchain/textsplitters` 1.0.2 (2026-09-27), MIT. Offers `RecursiveCharacterTextSplitter.fromLanguage("markdown")` and `MarkdownTextSplitter`; requires Node 22+ — [npm](https://www.npmjs.com/package/@langchain/textsplitters); [LangChain JS splitters docs](https://docs.langchain.com/oss/javascript/integrations/splitters); [recursive splitter docs](https://js.langchain.com/docs/how_to/recursive_text_splitter). No JS `MarkdownHeaderTextSplitter` (header-path metadata) was confirmed; Python has one — [Python header splitter docs](https://python.langchain.com/docs/how_to/markdown_header_metadata_splitter)
  - **Mastra** `@mastra/rag` 2.8.3 (2026-12-02), Apache-2.0 (npm). `MDocument.chunk()` strategies: recursive, character, token, markdown, semantic-markdown, html, json, latex, sentence. Default `maxSize` 4000 (characters), overlap 200. An `extract` option produces summary/keywords metadata. The docs do not cover tables — [Mastra chunk reference](https://mastra.ai/reference/rag/chunk); [npm @mastra/rag](https://www.npmjs.com/package/@mastra/rag)
  - **LlamaIndex.TS** is deprecated: "This project is deprecated and no longer maintained". The repo was archived (last push 2026-03-11). It had `MarkdownNodeParser` (default chunkSize 1024 / overlap 200 per a third-party API page) — [GitHub LlamaIndexTS README](https://github.com/run-llama/LlamaIndexTS); [LlamaIndex TS node-parser docs](https://developers.llamaindex.ai/typescript/framework/modules/data/ingestion_pipeline/transformations/node-parser/); [Mintlify API page](https://www.mintlify.com/run-llama/LlamaIndexTS/api/core/node-parser)
  - **Chonkie JS:** the old `chonkie` npm package was last published 2025-06-24 (0.3.0). The current repo is feyninc/chonkiejs (369 stars, MIT; `@chonkiejs/core` 0.0.12, 2026-10-03), split into core, token (HF tokenizers via transformers.js) and cloud packages. Its docs say it is still working toward parity with Python — [GitHub feyninc/chonkiejs](https://github.com/feyninc/chonkiejs); [npm @chonkiejs/core](https://www.npmjs.com/package/@chonkiejs/core); [Chonkie TS docs](https://docs.chonkie.ai/typescript-sdk/getting-started/introduction)
- **Table-aware chunking, reference behavior:**
  - Docling HybridChunker: tokenizer-aware; splits oversized chunks and merges undersized peers that share headings/captions. `repeat_table_header=True` (default) repeats the header at the start of each chunk when a table spans several chunks. `omit_header_on_overflow` is optional.
  - Docling LineBasedTokenChunker keeps lines whole and can prepend a repeated prefix such as table headers.
  - `contextualize(chunk)` returns a metadata-enriched string for embedding.
  - Source: [Docling chunking docs](https://docling-project.github.io/docling/concepts/chunking/)
- Unstructured: a `Table` is "always isolated and never combined with another element". Oversized tables are text-split into `TableChunk`s; header repeat is not documented. `by_title` starts a new chunk at each Title and keeps multi-page sections together by default. Default `max_characters` is 500 and overlap is 0. Original elements keep `page_number` and coordinates — [Unstructured chunking docs](https://docs.unstructured.io/open-source/core-functionality/chunking)
- **Contextual retrieval** (Anthropic, published 2024-09-19, so pre-2025 and possibly outdated in model and price specifics) — [Anthropic contextual retrieval post](https://www.anthropic.com/news/contextual-retrieval):
  - Prepend a 50-100-token, LLM-written context to each chunk before embedding and BM25.
  - Top-20 retrieval failure rate fell from 5.7% to 3.7% with contextual embeddings (−35%), to 2.9% with contextual BM25 added (−49%), and to 1.9% with reranking added (−67%).
  - Cost: $1.02 per 1M document tokens with prompt caching, assuming 800-token chunks and 8k-token documents.
  - Retrieve 150 candidates and rerank to the top 20; 20 chunks beat 5 or 10.
  - If the whole knowledge base is under ~200k tokens (~500 pages), skip RAG and put it in the prompt.
- **Late chunking** (Jina, arXiv Sep 2024, pre-2025): embed the whole document with a long-context, mean-pooling embedding model, then pool token embeddings per chunk. It needs no extra training and beats naive chunking on the paper's retrieval benchmarks — [arXiv 2409.04701](https://arxiv.org/abs/2409.04701). Example (jina-embeddings-v2-small): SciFact 64.2 → 66.1, NFCorpus 23.5 → 30.0, FiQA 33.3 → 33.8, TRECCOVID 63.4 → 64.7 — [Jina blog part II](https://jina.ai/news/what-late-chunking-really-is-and-what-its-not-part-ii/)
- **Chunk size and overlap evidence:**
  - Chroma technical report (2024-07-03, pre-2025):
    - Recursive splitter at 200 tokens, no overlap: strong all-round (recall 88.1, IoU 6.9).
    - 400 tokens, no overlap: recall 89.5, lower precision.
    - 800 tokens / 400 overlap (old OpenAI Assistants default): worst precision/IoU (1.5).
    - Overlap lowers IoU, but helped recall with a small MiniLM embedder.
    - Caveat: small dataset (472 queries).
    - Source: [Chroma research](https://www.trychroma.com/research/evaluating-chunking)
  - NVIDIA blog: page-level chunking had the highest average accuracy (0.648) and lowest variance (0.107) across their datasets. Token-based chunking ranged 0.603-0.645. FinanceBench was best at 1,024 tokens, Earnings at 512 — [NVIDIA blog](https://developer.nvidia.com/blog/finding-the-best-chunking-strategy-for-accurate-ai-responses/). A summary of the same study: factoid queries favored 256-512-token chunks, analytical queries 1,024 tokens or page-level — [Splunk summary](https://www.splunk.com/en_us/blog/artificial-intelligence/chunking-techniques.html)
  - A Jan 2026 study on Natural Questions found overlap adds cost without measurable gains; it recommends no overlap and sentence-based chunking — [arXiv 2601.14123](https://arxiv.org/html/2601.14123)
  - A May 2025 study (Fraunhofer) found the optimal fixed chunk size depends on the dataset and the embedding model — [arXiv 2505.21700](https://arxiv.org/pdf/2505.21700v2)

### Inferences
- **Recommended chunker** (custom TS on top of the parser's Markdown):
  1. Split by heading hierarchy, keeping a `headingPath` array.
  2. Within sections, run a recursive/sentence split to ~300-500 tokens with 0-10% overlap (Chroma, the Jan 2026 study and NVIDIA together point to 256-512 for factoid lookups and to minimal overlap).
  3. Keep every table as its own chunk.
  4. If a table exceeds ~800-1,000 tokens, split by rows and repeat the header row plus the table caption/title in each piece, copying Docling's `repeat_table_header` behavior.
  5. Store `pageStart`/`pageEnd`, and for tables the page index from the parser. For DOCX/MD use `headingPath` as the citation anchor.
- **Tables spanning pages:** merge them before chunking when consecutive pages end and start with tables that have the same column count and header. Marker's `--use_llm` merge and Azure's "post-process into a single table" guidance show this is a known need. A merged table chunk should cite "pp. X-Y".
- **Contextual prefix, cheap version:** prepend `Document: <title> > <headingPath>` (plus the table caption for tables) to the embedded text. This is free, deterministic and cannot hallucinate. The LLM-written context of Anthropic's recipe is affordable only for small documents.
  - Anthropic's cost estimate assumed 8k-token documents.
  - A 300-page document (~150k tokens) contextualized per chunk would re-read ~150k cached tokens for each of hundreds of chunks, i.e. tens of millions of cached tokens per document. That likely breaks a $2/day cap even at cache-read prices (my arithmetic, not sourced).
  - A middle path: generate one short summary per section (not per chunk) and prepend it to every chunk in that section.
- **Hybrid retrieval:** Anthropic's 49% figure comes from adding BM25 alongside embeddings, which is cheap to implement (Postgres full-text or an in-process BM25). For number-heavy questions (table lookups), lexical matching on exact figures and labels is especially useful. This is a judgment call, though the evidence above supports it.
- **Late chunking:** it requires token-level access to a long-context embedding model, which most hosted embedding APIs do not expose. It is likely not worth it for this stack; contextual prefixes give a similar benefit with any embedding API.
- **Library choice:** use `@langchain/textsplitters` (MarkdownTextSplitter or the recursive splitter) or `@mastra/rag` MDocument (markdown strategy) for prose splitting, plus a small custom table splitter and metadata attacher. Avoid LlamaIndex.TS (deprecated). Chonkie JS is young (0.0.x).

### Gaps
- Could not load the Chonkie TS chunkers overview (timed out), so whether `@chonkiejs/core` has a table or Markdown-aware chunker is unverified.
- Mastra's docs do not say how `markdown`/`semantic-markdown` strategies treat tables, or whether header-path metadata is attached.
- Docling chunk metadata for page numbers/bboxes (provenance) was not confirmed on the chunking page read.
- The NVIDIA chunking blog's publication date was not confirmed in this session.
- No 2025-2026 study found that specifically measures table-aware chunking (header repeat vs not) on QA accuracy.
- Whether any hosted embedding API used by the team supports late chunking (e.g., a `late_chunking` flag) was not checked.
