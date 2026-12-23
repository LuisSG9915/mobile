import { expect, type Page, test } from "@playwright/test";
import { getToken, makeJpeg, register, uniqueEmail } from "./helpers";

const synced = (done: number, total: number) => `${done} de ${total} respaldados`;

function visibleText(page: Page, text: string) {
  return page.getByText(text, { exact: true }).filter({ visible: true }).first();
}

async function clickTab(page: Page, name: string): Promise<void> {
  const byLabel = page.getByLabel(name, { exact: true }).first();
  try {
    await byLabel.waitFor({ state: "visible", timeout: 10_000 });
    await byLabel.click();
    return;
  } catch {
    await page.getByText(name, { exact: true }).filter({ visible: true }).last().click();
  }
}

test.describe("viewer-preview", () => {
  test("abrir una foto remota no descarga el original", async ({ page }) => {
    const email = uniqueEmail();
    await register(page, email);
    await clickTab(page, "Respaldo");

    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page
        .getByText("Subir fotos y videos", { exact: true })
        .filter({ visible: true })
        .last()
        .click(),
    ]);
    await chooser.setFiles({
      name: "viewer.jpg",
      mimeType: "image/jpeg",
      buffer: makeJpeg(Date.now()),
    });

    await expect(visibleText(page, synced(1, 1))).toBeVisible({ timeout: 90_000 });

    await clickTab(page, "Fotos");
    await page
      .getByLabel("foto", { exact: true })
      .first()
      .waitFor({ state: "visible", timeout: 30_000 });

    let originals = 0;
    await page.route(/\/originals\//, (route) => {
      originals += 1;
      void route.continue();
    });

    await page.getByLabel("foto", { exact: true }).first().click();
    await page.waitForURL(/\/media\//, { timeout: 30_000 });
    await page.waitForTimeout(4000);

    expect(originals).toBe(0);
  });
});
