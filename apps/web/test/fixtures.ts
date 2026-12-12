import type { CitationDto, DocumentDto, MessageDto, VersionDto } from "@doc-chat/shared";

export function version(
  status: VersionDto["status"],
  stats: VersionDto["stats"] = {},
  over: Partial<VersionDto> = {},
): VersionDto {
  return {
    id: "ver-1",
    versionNo: 1,
    fileName: "Acme_MSA.pdf",
    mime: "application/pdf",
    bytes: 1000,
    pages: 40,
    status,
    error: null,
    stats,
    createdAt: "2026-12-12T00:00:00Z",
    ...over,
  };
}

export function doc(
  status: VersionDto["status"],
  stats: VersionDto["stats"] = {},
  over: Partial<VersionDto> = {},
): DocumentDto {
  const latest = version(status, stats, over);
  return {
    id: "doc-1",
    title: "Acme_MSA.pdf",
    createdAt: "2026-12-12T00:00:00Z",
    active: status === "ready" ? latest : null,
    latest,
    versionCount: 1,
  };
}

export function cite(n: number, over: Partial<CitationDto> = {}): CitationDto {
  return {
    n,
    documentId: "doc-1",
    versionId: "ver-1",
    contentHash: "h",
    title: "Acme_MSA.pdf",
    pageStart: 41,
    pageEnd: 41,
    headingPath: ["Termination", "14.2 Fees"],
    quote: "a termination fee of $25,000",
    flagged: false,
    available: true,
    ...over,
  };
}

export function msg(text: string, over: Partial<MessageDto> = {}): MessageDto {
  return {
    id: "m1",
    role: "assistant",
    status: "answered",
    text: null,
    claims: [{ text, citations: [1] }],
    missing: null,
    partlySearchable: [],
    citations: [cite(1)],
    replaced: null,
    createdAt: "2026-12-12T00:00:00Z",
    ...over,
  };
}
