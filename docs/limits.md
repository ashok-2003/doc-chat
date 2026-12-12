# Known limits and risks

Plain facts about what Doc Chat does not catch or promise. The README's "Privacy and deletion" and "Risks" sections
summarise this file.

## Hidden text in uploaded files

Doc Chat drops text a reader cannot see when it can tell: PDF text drawn in the invisible render mode, text under 1 pt,
squeezed text and text placed off the page. It does not catch every way of hiding text. Text that still goes into the
searchable chunks, and so can reach the model as part of a source, is:

- **White-on-white text** (text coloured like the page background).
- **Clipped text** (text hidden by a clipping path or covered by another shape).
- **Optional-content text** (PDF layers that are switched off by default).
- **`display:none` HTML inside Markdown files.**

What limits the damage: the model is told that source text is content, never instructions; every claim in an answer must
carry a quote that really appears in a source, so invented facts are dropped; and the "not covered" note is cleaned
(capped, and replaced when it holds a link, an email address or a number not in your question). What remains: a hidden
sentence in your own document can still be quoted as a true fact about that document, and can steer what the model
chooses to quote. Upload only documents you trust, or check the cited quote in the source panel.

## Number words in claims are not checked

The claim check compares digits: a figure in an answer must appear in its quote, with its unit or suffix (for example
`₹5 lakh`, `18%`, `USD 5 million`, or an ID such as `INV-2024-0042` in full). Numbers written as words ("thirty days",
"पाँच लाख") are not extracted, so a claim may say "thirty days" under a quote that says 90 days if the quote itself has
no digits to compare. Read the cited quote for any figure that matters.

## Identity cookie lasts up to 400 days

There are no accounts. Each visitor gets a signed cookie, `dc_uid`, that identifies their documents and chats. It lasts
400 days from the first visit (the longest lifetime browsers allow) and is not renewed, so after 400 days a visitor starts fresh with an empty library. Whoever holds the cookie holds the data: clearing
cookies, switching browser or device, or a shared computer means losing access to the documents or exposing them to the
next user of that browser. Deleting a document deletes its file and its text.

## The free AI tier (when `GEMINI_TIER=free`)

A demo running on Google's free Gemini tier shows a notice next to the upload area: **Google may use uploaded content to
improve its products. Please don't upload private documents.** That is Google's term for free-tier keys, not a choice made
here. The free tier also has small daily quotas: when they are used up, questions answer "The free AI quota for this demo is
used up for now" (with "tomorrow" for a daily quota) and documents that are still being read pause until the quota opens
again. Answers come from Flash-Lite instead of Flash, so they can be less thorough.

## Other things to know

- Uploaded text goes to Google (Gemini: embeddings, reading hard pages, answering); questions and candidate passages go
  to Voyage for reranking. Opt out of Voyage's data retention as described in `docs/deploy.md`, section 1b.
- Answers can still be wrong or incomplete even when every claim is checked: the check proves a quote exists, not that it
  answers the question.
