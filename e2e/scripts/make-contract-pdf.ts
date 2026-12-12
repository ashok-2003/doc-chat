// Writes e2e/fixtures/contract.pdf, the document the end-to-end test uploads. The parties and terms are invented.
// Run: pnpm --filter @doc-chat/e2e fixture. The test asks about the notice period in section 9, so any wording change
// to the key terms or to section 9 means re-running the e2e test.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PDFDocument, StandardFonts, rgb, type PDFFont } from "@cantoo/pdf-lib";

const OUT = fileURLToPath(new URL("../fixtures/contract.pdf", import.meta.url));
const SMOKE_OUT = fileURLToPath(new URL("../fixtures/contract-1page.pdf", import.meta.url));

const SECTIONS: { heading: string; paragraphs: string[] }[] = [
  {
    heading: "Key terms",
    paragraphs: [
      "The notice period for termination is sixty days, in writing, from either party.",
      "The fees, the delivery dates and the other terms are set out in the sections below.",
    ],
  },
  {
    heading: "1. Parties and purpose",
    paragraphs: [
      "This Services Agreement is made between Harbor Lane Studio (the Supplier) and Fernwick Trading Company (the Customer).",
      "The Supplier will design and maintain the Customer's online ordering website, and the Customer will pay the fees set out in section 4.",
    ],
  },
  {
    heading: "2. Services",
    paragraphs: [
      "The Supplier will provide the design, hosting and monthly maintenance of the website described in Schedule A.",
      "Changes outside Schedule A are quoted separately and start only when the Customer approves the quote in writing.",
    ],
  },
  {
    heading: "3. Delivery",
    paragraphs: [
      "The Supplier will deliver the first version of the website within forty-five days of the start date.",
      "The Customer will review each delivery within ten working days and report any faults in writing.",
    ],
  },
  {
    heading: "4. Fees and payment",
    paragraphs: [
      "The Customer will pay a set-up fee of 4,000 euros and a monthly fee of 350 euros for hosting and maintenance.",
      "Invoices are payable within thirty days of the invoice date. Late payments carry interest at two percent per month.",
    ],
  },
  {
    heading: "5. Intellectual property",
    paragraphs: [
      "The Customer owns the content it supplies. The Supplier owns the tools and code it brings to the project and grants the Customer a licence to use them for as long as this Agreement lasts.",
    ],
  },
  {
    heading: "6. Confidentiality",
    paragraphs: [
      "Each party will keep the other party's non-public business information confidential and use it only to carry out this Agreement.",
      "This duty continues for three years after the Agreement ends.",
    ],
  },
  {
    heading: "7. Liability",
    paragraphs: [
      "Neither party is liable for indirect or consequential loss. The Supplier's total liability in any year is limited to the fees paid in that year.",
    ],
  },
  {
    heading: "8. Data protection",
    paragraphs: [
      "The Supplier will process customer data only on the Customer's instructions and will tell the Customer within seventy-two hours of learning of a data breach.",
    ],
  },
  {
    heading: "9. Termination",
    paragraphs: [
      "Either party may terminate this Agreement by giving the other party sixty days written notice of termination.",
      "Either party may end this Agreement at once if the other party commits a serious breach and does not fix it within fourteen days of being told.",
    ],
  },
  {
    heading: "10. General",
    paragraphs: [
      "This Agreement is governed by the laws of the Netherlands. Changes to it must be in writing and signed by both parties.",
    ],
  },
];

const PAGE = { width: 595, height: 842, margin: 64 };
const BODY = { size: 12, leading: 32 };
const HEADING = { size: 14, leading: 24 };

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (line && font.widthOfTextAtSize(next, size) > width) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

async function render(title: string, sections: typeof SECTIONS, out: string): Promise<void> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  const body = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const textWidth = PAGE.width - 2 * PAGE.margin;

  let page = pdf.addPage([PAGE.width, PAGE.height]);
  let y = PAGE.height - PAGE.margin;
  const draw = (text: string, font: PDFFont, size: number, leading: number) => {
    if (y - leading < PAGE.margin) {
      page = pdf.addPage([PAGE.width, PAGE.height]);
      y = PAGE.height - PAGE.margin;
    }
    y -= leading;
    page.drawText(text, { x: PAGE.margin, y, size, font, color: rgb(0, 0, 0) });
  };

  draw(title, bold, 22, 34);
  draw("Services Agreement", body, 12, 26);
  for (const section of sections) {
    // Keep a heading with the first lines of its text: never leave it alone at the bottom of a page.
    if (y - (HEADING.leading + 3 * BODY.leading) < PAGE.margin) y = 0;
    y -= 8;
    draw(section.heading, bold, HEADING.size, HEADING.leading);
    for (const paragraph of section.paragraphs) {
      for (const line of wrap(paragraph, body, BODY.size, textWidth)) draw(line, body, BODY.size, BODY.leading);
      y -= 6;
    }
  }

  writeFileSync(out, await pdf.save());
  console.log(`wrote ${out} (${pdf.getPageCount()} pages)`);
}

await render("Contract", SECTIONS, OUT);
// The hosted smoke test (e2e/smoke.spec.ts) uploads this one-page extract, so a run reads one page with the real model.
await render(
  "Contract",
  SECTIONS.filter((section) => section.heading === "Key terms" || section.heading === "9. Termination"),
  SMOKE_OUT,
);
