/**
 * Screenshots for the README, from the fictional scenario only (never real sessions).
 * DOCS=1 pnpm vitest run tests/visual/docs.visual.test.ts writes them to docs/.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { describe, it } from "vitest";
import { findAll, mount, toHtml } from "../rune/harness.js";
import { analysedScenario, overviewRpc } from "../rune/overview.js";
import { headlessShell } from "./chromium.js";

const executablePath = headlessShell();
const docs = join(import.meta.dirname, "..", "..", "docs");
const shots = [
  { name: "panel-dark", theme: "dark", width: 440, press: [] },
  { name: "panel-analysis", theme: "dark", width: 440, press: ["page-analysis", "open-context"] },
  { name: "panel-requests", theme: "dark", width: 440, press: ["request-step:m1:1800000000200"] },
  { name: "panel-models", theme: "dark", width: 440, press: ["open-models"] },
  { name: "panel-export", theme: "dark", width: 440, press: ["observabilite-export"] },
  { name: "panel-light", theme: "light", width: 440, press: [] },
  { name: "panel-inspector", theme: "dark", width: 440, press: ["rec-c2"] },
  { name: "panel-zoom", theme: "dark", width: 440, press: ["zoom-in"] },
  {
    name: "detail-dialog",
    theme: "dark",
    width: 640,
    press: ["rec-c2", "insp-open"],
    dialog: true,
  },
] as const;

describe.skipIf(!executablePath || !process.env.DOCS)("README screenshots", () => {
  it("renders the fictional session", async () => {
    const browser = await chromium.launch({ executablePath });
    mkdirSync(docs, { recursive: true });
    for (const shot of shots) {
      const { store, journals } = analysedScenario();
      const m = mount({
        theme: shot.theme,
        now: 5_000_000,
        rpc: overviewRpc(store, journals),
      });
      m.panel({ width: shot.width });
      await m.flush();
      for (const key of shot.press) {
        const node =
          findAll(m.panel({ width: shot.width }), (n) => n.props.key === key)[0] ??
          findAll(m.dialog(), (n) => n.props.key === key)[0];
        (node.props.onPress as () => void)();
        m.panel({ width: shot.width });
        await m.flush();
      }
      const root = "dialog" in shot ? m.dialog() : m.panel({ width: shot.width });
      const page = await browser.newPage({
        viewport: { width: shot.width, height: 900 },
        deviceScaleFactor: 2,
      });
      await page.setContent(toHtml(root, shot.theme, shot.width));
      writeFileSync(
        join(docs, `${shot.name}.png`),
        await page.locator("#root").screenshot({ animations: "disabled" }),
      );
      await page.close();
    }
    await browser.close();
  });
});
