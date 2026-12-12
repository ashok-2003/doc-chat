// Deploy smoke test: proves a running stack works end to end, whichever stack it is. Run it with BASE_URL set, which
// also skips the local-only global setup (docs/deploy.md):
//   BASE_URL=https://<web domain> pnpm e2e smoke
// It uploads a one-page PDF (one page read by the real model), asks one question, expects a cited answer, deletes
// the document, and removes anything it left behind even when a step fails.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const FIXTURE = fileURLToPath(new URL("./fixtures/contract-1page.pdf", import.meta.url));

test("smoke: load, upload one page, ask, see [1], delete", async ({ page }) => {
  try {
    const response = await page.goto("/");
    expect(response?.ok(), "the home page loads").toBe(true);
    await expect(page.getByRole("button", { name: "Upload a document" })).toBeVisible();

    await page.getByRole("button", { name: "Upload a document" }).click();
    await page.setInputFiles("input[type=file]", {
      name: "Contract.pdf",
      mimeType: "application/pdf",
      buffer: readFileSync(FIXTURE),
    });
    await expect(page.getByText("Ready")).toBeVisible({ timeout: 120_000 });

    await page.getByRole("textbox").fill("What is the notice period for termination?");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "[1]" })).toBeVisible({ timeout: 60_000 });

    await page.getByRole("button", { name: /More actions/ }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await page.getByRole("button", { name: "Delete document" }).click();
    await expect(page.getByText("This answer used a document you deleted")).toBeVisible();
  } finally {
    // The visitor's own documents only (the cookie is this browser's). Normally empty by now.
    const list = await page.request.get("/api/documents");
    if (list.ok()) {
      const { documents } = (await list.json()) as { documents: { id: string }[] };
      for (const { id } of documents) await page.request.delete(`/api/documents/${id}`);
    }
  }
  const after = await page.request.get("/api/documents");
  expect(((await after.json()) as { documents: unknown[] }).documents).toEqual([]);
});
