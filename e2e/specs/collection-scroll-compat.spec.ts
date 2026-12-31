import { test, expect } from "@playwright/test";
import { installOperationsFixtures } from "../fixtures/admin-operations.mjs";

const gateway = process.env.COLLECTION_SCROLL_BASE || "http://127.0.0.1:8200/llmgw";

// Short single-page records can exceed a phone viewport. A natural-height inner table must
// pass wheel input to its scrolling page rather than trap it at a zero range.
const shortKeySuffixes = [
  "alpha", "bravo", "charlie", "delta", "echo", "foxtrot",
  "golf", "hotel", "india", "juliet", "kilo", "omega",
];
for (const width of [390, 320]) for (const theme of ["light", "dark"]) {
  test(`${width} ${theme} 少量密钥末项可从卡片区域滚动到达`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 568 });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await installOperationsFixtures(page);
    await page.route(/\/gw\/service-keys(?:\?.*)?$/, route => route.fulfill({ json: {
      success: true, data: shortKeySuffixes.map((suffix, index) => ({
        id: `scroll-key-${suffix}`, name: `scroll-readability-${suffix}-integration`,
        keyPrefix: `gwk_fixture_${suffix}`, enabled: true, sourceSystem: "external",
        clientCode: `scroll-${suffix}`, environment: "test", purpose: "external-platform",
        appCallerCodes: [`scroll-${suffix}.read::chat`], ingressProtocols: ["openai-compatible"],
        scopes: ["route:read"], allowedCidrs: [], rotationState: "active",
        expiresAt: "2099-01-01T00:00:00Z", teamId: "team",
        createdAt: new Date(Date.UTC(2026, 10, 15, 8, 30) - index * 60_000).toISOString(),
        createdByUsername: "fixture-owner",
      })),
    } }));
    await page.addInitScript(value => localStorage.setItem("llmgw.theme", value), theme);
    await page.goto(gateway + "/login");
    await page.locator("#llmgw-username").fill("demo");
    await page.locator("#llmgw-password").fill("demo");
    await page.locator("button[type=submit]").click();
    const navigation = page.getByRole("button", { name: "打开导航", exact: true });
    await expect(navigation).toBeVisible({ timeout: 15000 });
    await navigation.click();
    await page.getByRole("link", { name: "接入密钥", exact: true }).click();
    const rows = page.locator('[data-a3="key-mobile-card"]');
    await expect(rows).toHaveCount(shortKeySuffixes.length);
    const last = rows.last();
    const name = await last.locator(".lg-mcard-title").innerText();
    const target = last;
    const tabbarBox = await page.locator('[data-a3="mobile-tabbar"]').boundingBox();
    const visibleBottom = tabbarBox ? tabbarBox.y : page.viewportSize()!.height;
    const initial = await target.boundingBox();
    expect(initial).not.toBeNull();
    expect(initial!.y + initial!.height).toBeGreaterThan(visibleBottom);
    // Use the visible part of the actual list region; never scrollIntoView,
    // focus, locator auto-scroll or a different blank area to rescue this path.
    const first = await rows.first().boundingBox();
    expect(first).not.toBeNull();
    const pointer = { x: first!.x + first!.width / 2,
      y: Math.min(first!.y + 24, visibleBottom - 20) };
    await page.mouse.move(pointer.x, pointer.y);
    const hit = await page.evaluate(point => Boolean(document.elementFromPoint(point.x, point.y)?.closest('[data-a3="key-mobile-card"]')), pointer);
    expect(hit).toBe(true);
    let reached = false;
    for (let attempt = 0; attempt < 12; attempt++) {
      await page.mouse.wheel(0, 360);
      await page.waitForTimeout(100);
      const box = await target.boundingBox();
      if (box && box.y >= 48 && box.y + box.height <= visibleBottom) { reached = true; break; }
    }
    expect(reached, "ordinary wheel input over short rows must reach the last key row").toBe(true);
    expect(await target.evaluate(node => {
      const rect = node.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return hit !== null && node.contains(hit);
    }), "the reached key entry must be unobscured").toBe(true);
    await target.click();
    const pane = page.locator('[data-a3="key-drawer"]');
    await expect(pane.getByRole("heading", { name, exact: true })).toBeVisible();
    await expect(pane.getByText("route:read", { exact: true }).first()).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("short-keys-permissions.png") });
    await page.keyboard.press("Escape");
    await expect(pane).toBeHidden();
    await expect(last).toBeFocused();
    const returned = await target.boundingBox();
    expect(returned).not.toBeNull();
    expect(returned!.y).toBeGreaterThanOrEqual(0);
    expect(returned!.y + returned!.height).toBeLessThanOrEqual(visibleBottom);
    expect(await target.evaluate(node => {
      const rect = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    }), "return focus must be visibly actionable without another user scroll").toBe(true);
    // Another short-collection consumer keeps the same keyboard return rule.
    await page.getByRole("button", { name: "打开导航", exact: true }).click();
    await page.getByRole("link", { name: "上游", exact: true }).click();
    const providerRow = page.locator('[data-a3="provider-mobile-card"]').first();
    const providerCell = providerRow.locator(".lg-mcard-head");
    const modelEntry = await providerCell.boundingBox();
    expect(modelEntry).not.toBeNull();
    expect(modelEntry!.height, "the primary provider entry needs a real touch area, not a thin metadata line").toBeGreaterThanOrEqual(36);
    expect(await providerRow.getAttribute("aria-label")).toContain("验收供应方");
    await providerCell.click({ position: { x: modelEntry!.width / 2, y: modelEntry!.height - 4 } });
    await expect(providerRow).toHaveAttribute("aria-expanded", "true");
    const providerPane = page.locator('[data-a3="provider-drawer"]');
    await expect(providerPane.getByRole("heading", { name: "验收供应方", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(providerPane).toBeHidden();
    await expect(providerRow).toBeFocused();
    await expect(providerRow).toHaveAttribute("aria-expanded", "false");
    await providerCell.click();
    await expect(providerPane).toBeVisible();
    // Adversarial focus stimulus: a subsequent task claims focus in the same
    // event turn as the pane closes. Deferred restoration must respect it.
    await page.evaluate(() => {
      (document.querySelector('[data-a3="provider-drawer"] [data-a3="drawer-close"]') as HTMLButtonElement).click();
      const dialog = document.createElement("dialog");
      dialog.id = "fixture-subsequent-focus";
      dialog.setAttribute("aria-label", "后续任务（合成边界测试）");
      const button = document.createElement("button");
      button.textContent = "合成后续确认";
      dialog.append(button); document.body.append(dialog);
      dialog.showModal(); button.focus();
    });
    await expect(page.getByRole("button", { name: "合成后续确认", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await page.evaluate(() => document.querySelector("#fixture-subsequent-focus")?.remove());
    expect(errors).toEqual([]);
  });
}

for (const theme of ["light", "dark"]) test(`390 ${theme} 菜单导航后新任务无遮挡`, async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await installOperationsFixtures(page);
  await page.addInitScript(value => localStorage.setItem("llmgw.theme", value), theme);
  await page.goto(gateway + "/login");
  await page.locator("#llmgw-username").fill("demo");
  await page.locator("#llmgw-password").fill("demo");
  await page.locator("button[type=submit]").click();
  const menu = page.locator(".lg-user-menu");
  const accountButton = menu.locator(":scope > summary");
  await expect(accountButton).toBeVisible({ timeout: 15000 });
  await accountButton.click();
  await expect(menu).toHaveAttribute("open", "");
  await menu.getByRole("link", { name: "账号与安全", exact: true }).click();
  await expect(page).toHaveURL(/\/account$/);
  await expect(menu).not.toHaveAttribute("open", "");
  const heading = page.getByRole("heading", { name: "账号与安全", exact: true });
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
  expect(errors).toEqual([]);
});
