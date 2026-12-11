// Writes evals/corpus/travel-expense-policy.docx, the DOCX policy in the golden-set corpus.
// The company and every figure are invented for the eval. Run: node evals/scripts/make-policy-docx.ts
// The golden items quote this text, so any wording change here means re-checking evals/golden.jsonl.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  AlignmentType,
  BorderStyle,
  Document,
  HeadingLevel,
  LevelFormat,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from "docx";

const OUT = fileURLToPath(new URL("../corpus/travel-expense-policy.docx", import.meta.url));

const p = (text: string) => new Paragraph({ children: [new TextRun(text)], spacing: { after: 120 } });
const h1 = (text: string) =>
  new Paragraph({ text, heading: HeadingLevel.HEADING_1, spacing: { before: 240, after: 120 } });
const item = (text: string) => new Paragraph({ text, numbering: { reference: "not-paid", level: 0 } });

const ALLOWANCES = [
  ["Grade", "City type", "Hotel limit per night", "Daily allowance", "Local conveyance per day", "Annual travel cap"],
  ["Grade A", "Metro", "₹9,500", "₹2,500", "₹1,500", "₹6 lakh"],
  ["Grade A", "Non-metro", "₹7,000", "₹2,000", "₹1,200", "₹6 lakh"],
  ["Grade B", "Metro", "₹6,000", "₹1,800", "₹1,000", "₹3.5 lakh"],
  ["Grade B", "Non-metro", "₹4,500", "₹1,500", "₹800", "₹3.5 lakh"],
  ["Grade C", "Metro", "₹4,000", "₹1,200", "₹700", "₹1.5 lakh"],
  ["Grade C", "Non-metro", "₹3,000", "₹1,000", "₹500", "₹1.5 lakh"],
];

const line = { style: BorderStyle.SINGLE, size: 4, color: "999999" };
const allowanceTable = new Table({
  width: { size: 100, type: WidthType.PERCENTAGE },
  borders: { top: line, bottom: line, left: line, right: line, insideHorizontal: line, insideVertical: line },
  rows: ALLOWANCES.map(
    (cells, r) =>
      new TableRow({
        tableHeader: r === 0,
        children: cells.map(
          (c) => new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: c, bold: r === 0 })] })] }),
        ),
      }),
  ),
});

const children = [
  new Paragraph({ text: "Tarang Softworks Pvt. Ltd.", heading: HeadingLevel.TITLE }),
  new Paragraph({ text: "Travel and Expense Policy", heading: HeadingLevel.HEADING_1 }),
  p("Policy number HR-POL-07 · Version 3.2 · Effective 1 April 2026 · Owner: Chief People Officer"),
  p("Tarang Softworks is a fictional company. This policy was written as a sample document for an evaluation set."),

  h1("1. Purpose and scope"),
  p(
    "1.1 This policy sets the rules for business travel, allowances and expense claims for all employees of Tarang Softworks Pvt. Ltd. (the Company) in India.",
  ),
  p(
    "1.2 It applies to permanent employees, fixed-term employees and interns. Consultants follow the travel terms in their own contracts.",
  ),
  p("1.3 Travel to training programmes approved by the Learning team is business travel under this policy."),

  h1("2. Definitions"),
  p(
    "2.1 Metro city means Mumbai, Delhi NCR, Bengaluru, Chennai, Kolkata, Hyderabad and Pune. Every other city is a non-metro city.",
  ),
  p(
    "2.2 Grade A covers Directors and above. Grade B covers Managers and Senior Managers. Grade C covers all other employees, including interns.",
  ),
  p(
    "2.3 Daily allowance is a fixed amount per day for meals and small incidental expenses. No bills are needed for the daily allowance.",
  ),

  h1("3. Approval and booking"),
  p("3.1 Every business trip needs written approval from the reporting manager before any booking is made."),
  p("3.2 A trip with an estimated cost above ₹1,00,000 also needs approval from the Head of Finance."),
  p("3.3 International travel needs approval from the Chief Executive Officer, whatever the cost."),
  p(
    "3.4 Air and rail tickets are booked through the travel desk at least 7 days before travel. A booking made less than 7 days before travel must record the reason in the travel request.",
  ),
  p("3.5 Personal travel may be combined with a business trip only if it adds no cost to the Company."),

  h1("4. Mode of travel"),
  p(
    "4.1 Grade A employees travel by air in economy class. Business class is allowed only for flights longer than 6 hours.",
  ),
  p(
    "4.2 Grade B employees travel by air in economy class for journeys over 500 km, and otherwise by train in AC 2-tier.",
  ),
  p(
    "4.3 Grade C employees travel by train in AC 3-tier. They may fly economy only for journeys over 1,000 km or with approval from the Head of Finance.",
  ),
  p("4.4 Taxis between the airport or railway station and the hotel are reimbursed at actual cost for all grades."),
  p(
    "4.5 An employee who uses their own car for business travel is paid ₹12 per km. The rate for a two-wheeler is ₹5 per km.",
  ),

  h1("5. Allowances"),
  p(
    "5.1 Table 1 sets the hotel limit, daily allowance, local conveyance and annual travel cap for each grade. Hotel limits are per night and include taxes.",
  ),
  new Paragraph({
    children: [new TextRun({ text: "Table 1. Allowances by grade and city type", bold: true })],
    spacing: { after: 80 },
  }),
  allowanceTable,
  p(""),
  p(
    "5.2 If a hotel bill is above the limit, the employee pays the difference unless the Head of Finance approves the excess in writing.",
  ),
  p("5.3 An employee who stays with friends or relatives instead of a hotel is paid a flat ₹1,000 per night."),
  p("5.4 For a day trip shorter than 8 hours, half the daily allowance is paid."),
  p("5.5 When the client or the event provides both lunch and dinner, the daily allowance for that day is cut by 50%."),
  p(
    "5.6 For international travel the daily allowance is USD 75 per day, or USD 100 per day in the United States, the United Kingdom and Singapore. Hotels abroad are booked by the travel desk.",
  ),

  h1("6. Travel advances"),
  p("6.1 An employee may ask for an advance of up to 80% of the estimated cost of the trip."),
  p("6.2 An advance above ₹50,000 needs approval from the Head of Finance."),
  p(
    "6.3 Advances are settled within 7 days of returning from the trip. An advance still unsettled after 30 days is recovered from salary.",
  ),

  h1("7. Expense claims"),
  p("7.1 Claims are submitted in the expense portal within 15 days of returning from the trip."),
  p("7.2 Original bills are attached for every expense above ₹500, except the daily allowance."),
  p("7.3 Claims submitted more than 60 days after the trip are not reimbursed."),
  p(
    "7.4 Approved claims are paid with the next salary. Approved claims above ₹25,000 are paid within 10 working days.",
  ),
  p("7.5 If a bill is lost, a signed self-declaration is accepted for up to ₹2,000 per trip."),

  h1("8. Relocation"),
  p(
    "8.1 An employee transferred to another city at the Company's request receives a one-time relocation allowance of ₹1.5 lakh for Grade A, ₹1 lakh for Grade B and ₹50,000 for Grade C.",
  ),
  p(
    "8.2 The Company also pays for up to 15 nights of hotel stay in the new city, within the hotel limit for the employee's grade.",
  ),
  p("8.3 If the employee resigns within 12 months of the transfer, the relocation allowance is recovered in full."),

  h1("9. Expenses that are not reimbursed"),
  p("9.1 The Company does not pay for the following:"),
  item("Alcohol and tobacco."),
  item("Minibar charges and in-room movies."),
  item("Traffic fines and parking fines."),
  item("Laundry on trips shorter than 4 nights."),
  item("Seat upgrades, and excess baggage for personal items."),
  item("Loss of personal belongings."),
  item("Spa, gym and other personal services."),

  h1("10. Violations"),
  p("10.1 A claim found to be false is rejected and may lead to disciplinary action under the Code of Conduct."),
  p("10.2 An employee who submits three late claims in one financial year is reported to their skip-level manager."),

  h1("11. Review and contact"),
  p("11.1 Finance and HR review this policy every year. The next review is due on 31 March 2027."),
  p("11.2 Questions about this policy go to the travel desk on extension 4410."),
];

const doc = new Document({
  creator: "Doc Chat evals",
  title: "Travel and Expense Policy (sample)",
  styles: { default: { document: { run: { font: "Calibri", size: 22 } } } },
  numbering: {
    config: [
      {
        reference: "not-paid",
        levels: [{ level: 0, format: LevelFormat.DECIMAL, text: "%1.", alignment: AlignmentType.START }],
      },
    ],
  },
  sections: [{ children }],
});

writeFileSync(OUT, await Packer.toBuffer(doc));
console.log(`wrote ${OUT}`);
