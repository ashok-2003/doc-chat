export type Block =
  | { type: "heading"; level: number; text: string; page: number | null }
  | { type: "paragraph"; text: string; page: number | null }
  | {
      type: "table";
      caption: string | null;
      header: string[] | null;
      rows: string[][];
      pageStart: number | null;
      pageEnd: number | null;
    };

/** `lines` are the raw text lines of the page, used only for header/footer detection. */
export type Page = { pageNo: number; blocks: Block[]; lines: string[] };

export type Chunk = {
  ordinal: number;
  kind: "text" | "table";
  content: string;
  headingPath: string[];
  caption: string | null;
  pageStart: number | null;
  pageEnd: number | null;
};
