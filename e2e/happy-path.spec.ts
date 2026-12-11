import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const FIXTURE = fileURLToPath(new URL("./fixtures/contract.pdf", import.meta.url));
const QUESTION = "What is the notice period for termination?";

/** Uploads the fixture under the name "Contract.pdf" (so the document's title is "Contract") and waits until it is ready. */
async function uploadContract(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: "Upload a document" }).click();
  await page.setInputFiles("input[type=file]", {
    name: "Contract.pdf",
    mimeType: "application/pdf",
    buffer: readFileSync(FIXTURE),
  });
  await expect(page.getByText("Ready")).toBeVisible({ timeout: 60_000 });
}

async function ask(page: Page, question: string): Promise<void> {
  await page.getByRole("textbox").fill(question);
  await page.keyboard.press("Enter");
}

test("upload → ask → cited answer → open source → delete", async ({ page }) => {
  await uploadContract(page);
  await ask(page, QUESTION);
  await expect(page.getByRole("button", { name: "[1]" })).toBeVisible();
  await page.getByRole("button", { name: "[1]" }).click();
  await expect(page.getByTestId("source-panel")).toContainText("Contract");
  await expect(page.getByTestId("source-panel")).toContainText("sixty days");

  await page.getByRole("button", { name: /More actions/ }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("button", { name: "Delete document" }).click();
  await expect(page.getByText("This answer used a document you deleted")).toBeVisible();
});

test("a second browser cannot see the first browser's documents", async ({ browser }) => {
  const first = await browser.newContext();
  const second = await browser.newContext();
  try {
    const a = await first.newPage();
    await uploadContract(a);
    await expect(a.getByText("Contract", { exact: true }).first()).toBeVisible();

    const b = await second.newPage();
    await b.goto("/");
    await expect(b.getByRole("button", { name: "Upload a document" })).toBeVisible();
    await expect(b.getByText("Contract", { exact: true })).toHaveCount(0);
    const list = await b.request.get("/api/documents");
    expect(((await list.json()) as { documents: unknown[] }).documents).toEqual([]);
  } finally {
    await first.close();
    await second.close();
  }
});

test("the first claim appears before the answer finishes", async ({ page }) => {
  await uploadContract(page);

  // Reads the SSE response through the same /api rewrite the UI uses and records which read each event arrived in.
  // A proxy that buffers delivers the whole answer in one read, so the claim and "done" would share it.
  const reads = await page.evaluate(async (question) => {
    const created = await fetch("/api/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const { id } = (await created.json()) as { id: string };
    const res = await fetch(`/api/conversations/${id}/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question }),
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const seen: { read: number; at: number; types: string[] }[] = [];
    const start = performance.now();
    for (let read = 0; ; read++) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      const types = [...text.matchAll(/"type":"(\w+)"/g)].map((m) => m[1]!);
      seen.push({ read, at: Math.round(performance.now() - start), types });
    }
    return seen;
  }, QUESTION);

  const firstClaim = reads.find((r) => r.types.includes("claim"));
  const done = reads.find((r) => r.types.includes("done"));
  expect(firstClaim, "a claim event arrived").toBeDefined();
  expect(done, "a done event arrived").toBeDefined();
  expect(firstClaim!.read, `claim and done arrived in separate reads: ${JSON.stringify(reads)}`).toBeLessThan(
    done!.read,
  );
});
