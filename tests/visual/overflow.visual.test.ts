/**
 * Layout containment: every node of the laid-out panel stays inside its parent, at the narrow
 * and usual widths and in the states that add controls (inspector, zoom, sub-agent, dialog).
 */

import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { replay, scenario } from "../fixtures/scenario.js";
import { findAll, mount, type Node, toHtml } from "../rune/harness.js";
import { analysedScenario, journaledStore, overviewRpc } from "../rune/overview.js";
import { headlessShell } from "./chromium.js";

const executablePath = headlessShell();
let browser: Awaited<ReturnType<typeof chromium.launch>>;
beforeAll(async () => {
  if (executablePath) browser = await chromium.launch({ executablePath });
});
afterAll(async () => browser?.close());

const zoom = Array(6).fill("zoom-in");
const states: Array<{ w: number; press: string[]; dialog?: boolean; finished?: boolean }> = [];
for (const w of [260, 300, 340, 440])
  states.push(
    { w, press: [] },
    { w, press: ["rec-c2"] },
    { w, press: zoom },
    { w, press: ["page-models"] },
    { w, press: ["page-analysis"] },
    {
      w,
      press: ["page-analysis", "open-context", "context-detail", "open-tools", "open-export"],
    },
    { w, press: ["page-analysis", "open-requests", "request-m2", "open-compare"] },
    { w, press: ["page-analysis", "open-compare", "compare-ses_other"] },
    { w, press: ["rec-text:m2:0"] },
    { w, press: ["rec-sub:ses_child", "band-2"] },
    { w, press: [], finished: false },
    { w: w + 200, press: ["rec-c2", "insp-open"], dialog: true },
  );

describe.skipIf(!executablePath)("Rune panel containment", () => {
  for (const st of states)
    it(`${st.w} px ${st.dialog ? "dialog" : st.press.join(",") || "default"}${st.finished === false ? " running" : ""}`, async () => {
      const { store, journals } = st.finished === false ? journaledStore() : analysedScenario();
      if (st.finished === false) replay(store, scenario({ finished: false }));
      const m = mount({
        now: 5_000_000,
        rpc: overviewRpc(store, journals),
      });
      m.panel({ width: st.w });
      await m.flush();
      const find = (root: Node | undefined, key: string) =>
        findAll(root, (n) => n.props.key === key)[0];
      for (const key of st.press) {
        const n = find(m.panel({ width: st.w }), key) ?? find(m.dialog(), key);
        (n.props.onPress as () => void)();
        m.panel({ width: st.w });
        await m.flush();
      }
      const page = await browser.newPage({ viewport: { width: st.w, height: 900 } });
      await page.setContent(
        toHtml(st.dialog ? m.dialog() : m.panel({ width: st.w }), "dark", st.w),
      );
      const outside = await page.evaluate(() => {
        const out: string[] = [];
        for (const el of Array.from(document.querySelectorAll("#root *"))) {
          const b = el.getBoundingClientRect();
          const p = (el.parentElement as Element).getBoundingClientRect();
          if (!b.width) continue;
          if (b.right > p.right + 0.5 || b.left < p.left - 0.5)
            out.push(
              `${(el.textContent || el.tagName).slice(0, 40)} ${Math.round(b.left)}–${Math.round(b.right)} in ${Math.round(p.left)}–${Math.round(p.right)}`,
            );
        }
        return [...new Set(out)];
      });
      await page.close();
      expect(outside).toEqual([]);
    });
});
