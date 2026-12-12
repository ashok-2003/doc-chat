import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const FIXTURE = fileURLToPath(new URL("./fixtures/contract.pdf", import.meta.url));

test.use({ viewport: { width: 360, height: 740 } });

async function noHorizontalScroll(page: Page): Promise<void> {
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(360);
}

test("happy path at 360 px through the sheets, with no horizontal scroll", async ({ page }) => {
  await page.goto("/");
  await noHorizontalScroll(page);
  const composer = page.getByLabel("Your question");
  await expect(composer).toBeVisible();

  // Documents open as a sheet; upload from inside it.
  await page.getByRole("button", { name: "Documents" }).click();
  const sheet = page.getByRole("dialog", { name: "Your documents" });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "Upload a document" }).click();
  await page.setInputFiles("input[type=file]", {
    name: "Contract.pdf",
    mimeType: "application/pdf",
    buffer: readFileSync(FIXTURE),
  });
  await expect(sheet.getByText("Ready")).toBeVisible({ timeout: 60_000 });
  await noHorizontalScroll(page);
  await page.screenshot({ path: "../docs/design/screens/360-documents-sheet.png" });
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();

  // The composer stays visible while answering.
  await composer.fill("What is the notice period for termination?");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "[1]" })).toBeVisible();
  await expect(composer).toBeInViewport();
  await noHorizontalScroll(page);
  await page.screenshot({ path: "../docs/design/screens/360-answer.png" });

  // The source opens as a sheet and closes with Escape.
  await page.getByRole("button", { name: "[1]" }).click();
  await expect(page.getByTestId("source-panel")).toContainText("sixty days");
  await noHorizontalScroll(page);
  await page.screenshot({ path: "../docs/design/screens/360-source-sheet.png" });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("source-panel")).toBeHidden();
  await expect(composer).toBeInViewport();
});
