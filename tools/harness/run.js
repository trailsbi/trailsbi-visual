// Runs the built visual (.tmp/drop/visual.js, from `pbiviz package`) in a sandboxed iframe
// like Power BI's, with a stand-in host, and feeds it TrailsBI data tables.
//   node tools/harness/run.js <data.csv> [<other data.csv>] [--shots <folder>] [--size 1400x860]
// Needs Playwright (npm i -D playwright) and a Chromium it can launch.
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..", "..");
const args = process.argv.slice(2);
const shotsAt = args.indexOf("--shots");
const shots = shotsAt >= 0 ? args.splice(shotsAt, 2)[1] : null;
if (!args.length) { console.error("usage: run.js <data.csv> [<other data.csv>] [--shots <folder>]"); process.exit(2); }
const sizeAt = args.indexOf("--size");
const [W, H] = (sizeAt >= 0 ? args.splice(sizeAt, 2)[1] : "1400x860").split("x").map(Number);
if (shots) fs.mkdirSync(shots, { recursive: true });

function readCsv(file) {            // the one-column CSV ("000001|...") that tools/to_table.py writes
  const text = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.slice(1).filter(r => r.length === 1 && r[0]).map(r => r[0]);
}
const pieceData = c => c.replace(/^\d{6}\|/, "");
const piece = (k, data) => String(k).padStart(6, "0") + "|" + data;

const js = fs.readFileSync(path.join(ROOT, ".tmp/drop/visual.js"), "utf8");
const css = fs.readFileSync(path.join(ROOT, ".tmp/drop/visual.css"), "utf8");
const guid = JSON.parse(fs.readFileSync(path.join(ROOT, "pbiviz.json"), "utf8")).visual.guid;

// Inside the sandbox: a host stand-in, and a message pump the test drives.
const bootstrap = `
window.__log = [];
const send = m => parent.postMessage(m, "*");
console.error = (...a) => send({ kind: "console", text: a.map(String).join(" ") });
window.addEventListener("error", e => send({ kind: "console", text: "uncaught: " + e.message }));
let visual = null;
const el = document.createElement("div"); document.body.appendChild(el);
const host = {
  eventService: { renderingStarted() {}, renderingFinished() { send({ kind: "rendered" }); }, renderingFailed(o, r) { send({ kind: "failed", reason: r }); } },
  launchUrl(u) { send({ kind: "launch", url: u }); },
  createSelectionManager() { return { showContextMenu(id, pos) { send({ kind: "contextmenu", x: pos.x, y: pos.y }); return Promise.resolve(); } }; },
};
window.addEventListener("message", e => {
  const m = e.data;
  if (m.cmd === "update") {
    if (!visual) visual = window.powerbi.visuals.plugins["${guid}"].create({ element: el, host });
    const dataView = m.rows ? { metadata: { objects: m.objects || {} }, table: { columns: [{ roles: { chunk: true } }], rows: m.rows.map(c => [c]) } } : undefined;
    visual.update({ dataViews: dataView ? [dataView] : [], viewport: { width: innerWidth, height: innerHeight }, type: 2 });
    const card = visual.getFormattingModel().cards[0];
    const slices = card ? card.groups[0].slices.map(s => [s.displayName, s.control.properties.value]) : [];
    send({ kind: "listeners", n: visual.listeners.length, slices });
  }
});
send({ kind: "ready" });
`;

const srcdoc = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%}${css}</style></head><body>
<script>window.powerbi = {};</` + `script><script>${js.replace(/<\/script/gi, "<\\/script")}</` + `script><script>${bootstrap}</` + `script></body></html>`;

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: W, height: H } });
  const events = [];
  await page.exposeFunction("__record", m => events.push(m));
  await page.setContent(`<html><body style="margin:0"><iframe id="v" sandbox="allow-scripts" style="border:0;width:${W}px;height:${H}px"></iframe>
    <script>addEventListener("message", e => window.__record(e.data));</script></body></html>`);
  await page.evaluate(doc => { document.getElementById("v").srcdoc = doc; }, srcdoc);
  const waitFor = async (kind, from = 0, ms = 15000) => {
    const t = Date.now();
    while (Date.now() - t < ms) { const e = events.slice(from).find(x => x.kind === kind); if (e) return e; await page.waitForTimeout(50); }
    throw new Error("timed out waiting for " + kind);
  };
  const frame = () => page.frames().find(f => f !== page.mainFrame());
  const post = msg => page.evaluate(m => document.getElementById("v").contentWindow.postMessage(m, "*"), msg);
  const update = async (rows, objects) => { const n = events.length; await post({ cmd: "update", rows, objects }); await waitFor("rendered", n); await page.waitForTimeout(1500); return events.slice(n); };
  const results = [];
  const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`); };
  const shot = async name => { if (shots) await page.screenshot({ path: path.join(shots, name + ".png") }); };

  await waitFor("ready");
  let out = await update(null);
  check("no fields: shows how to set it up", /Chunk column/.test(await frame().innerText("body")));
  await shot("0-empty");

  const a = readCsv(args[0]);
  out = await update(a);
  const fa = frame();
  const titleA = (await fa.textContent("header h1")).trim();
  check("data A renders the page", !!titleA && (await fa.$("#boot")) === null, titleA);
  const listenersA = out.find(e => e.kind === "listeners").n;
  for (const tab of ["graph", "model", "report", "health", "ai"]) {
    await fa.click(`button[data-tab="${tab}"]`); await page.waitForTimeout(500);
    const visible = await fa.$eval(`#tab-${tab === "graph" ? "graph" : tab}`, s => s.offsetHeight > 100).catch(() => false);
    check(`tab ${tab} shows content`, visible);
    await shot("1-" + tab);
  }
  await fa.click('button[data-tab="graph"]');

  // Cleanup saves a filter file, which a visual cannot: the import switches it off.
  await fa.click('button[data-tab="report"]'); await page.waitForTimeout(400);
  check("Cleanup is hidden in the visual", await fa.$eval("#cleanBtn", b => b.hidden).catch(() => false));
  // A later page might reach Cleanup some other way: even a forced click must not open it.
  {
    const opened = await fa.evaluate(() => {
      const b = document.getElementById("cleanBtn");
      if (!b) return "no #cleanBtn";
      b.hidden = false; b.disabled = false; b.click(); b.hidden = true;
      const bar = document.getElementById("cleanBar");
      return bar && !bar.hidden && bar.offsetHeight > 0 ? "the Cleanup bar opened" : "";
    });
    check("Cleanup stays shut even when its button is forced", !opened, opened);
  }
  // Data A was built with --filter: the chip opens what the filter left out.
  const filterPop = async f => {
    const chip = await f.$("#filterChip:not([hidden])");
    if (!chip) return "no Filter chip";
    await chip.click(); await page.waitForTimeout(300);
    const open = await f.$eval("#filterPop", d => d.open);
    const text = open ? await f.innerText("#filterPop") : "";
    await page.keyboard.press("Escape"); await page.waitForTimeout(200);
    const closed = !(await f.$eval("#filterPop", d => d.open));
    return open && /Detail/.test(text) && closed ? "" : `open ${open}, closed ${closed}, text ${text.slice(0, 60)}`;
  };
  {
    const problem = await filterPop(fa);
    check("the Filter chip opens what the filter left out", !problem, problem);
  }
  await fa.click('button[data-tab="graph"]');

  // Every scrolling area must scroll with the mouse wheel, as it does in the HTML report.
  const scrollAreas = [
    ["graph", "#canvas", "lineage canvas"],
    ["report", "#tab-report .doc", "reports view"],
    ["health", "#tab-health .doc", "health view"],
    ["ai", "#tab-ai .doc", "AI readiness view"],
    ["model", "#tab-model .doc", "model view"],
  ];
  for (const [tab, sel, label] of scrollAreas) {
    await fa.click(`button[data-tab="${tab}"]`); await page.waitForTimeout(400);
    const box = await fa.$eval(sel, el => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, sh: el.scrollHeight, ch: el.clientHeight }; }).catch(() => null);
    if (!box) { check(`${label} scrolls`, false, "not found"); continue; }
    const iframeBox = await page.$eval("#v", f => { const r = f.getBoundingClientRect(); return { x: r.x, y: r.y }; });
    await page.mouse.move(iframeBox.x + box.x, iframeBox.y + box.y);
    await page.mouse.wheel(0, 600); await page.waitForTimeout(300);
    const top = await fa.$eval(sel, el => el.scrollTop);
    check(`${label} scrolls with the wheel`, box.sh <= box.ch + 1 ? box.ch < 2000 : top > 0, `content ${box.sh}px in ${box.ch}px, scrolled ${top}px`);
    await fa.$eval(sel, el => { el.scrollTop = 0; });
  }
  await fa.click('button[data-tab="graph"]');
  // the lineage details panel, with a busy item selected
  await fa.click("#canvas .box >> nth=8").catch(() => {});
  await page.waitForTimeout(500);
  {
    const sel = "#side .pane";
    const box = await fa.$eval(sel, el => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, sh: el.scrollHeight, ch: el.clientHeight, w: r.width }; }).catch(() => null);
    if (!box || box.w < 50) {
      await fa.click("#sideShow").catch(() => {});
      await page.waitForTimeout(400);
    }
    const b2 = await fa.$eval(sel, el => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, sh: el.scrollHeight, ch: el.clientHeight }; }).catch(() => null);
    if (!b2) check("details panel scrolls with the wheel", false, "not found");
    else {
      const iframeBox = await page.$eval("#v", f => { const r = f.getBoundingClientRect(); return { x: r.x, y: r.y }; });
      await page.mouse.move(iframeBox.x + b2.x, iframeBox.y + b2.y);
      await page.mouse.wheel(0, 600); await page.waitForTimeout(300);
      const top = await fa.$eval(sel, el => el.scrollTop);
      check("details panel scrolls with the wheel", b2.sh <= b2.ch || top > 0, `content ${b2.sh}px in ${b2.ch}px, scrolled ${top}px`);
      await shot("1-details");
    }
  }

  out = await update(a);
  check("same data again keeps the page (no rebuild)", out.find(e => e.kind === "listeners").n === listenersA && (await frame().textContent("header h1")).trim() === titleA);

  await frame().click(".logo-link"); await page.waitForTimeout(300);
  check("links open through host.launchUrl", events.some(e => e.kind === "launch" && /trailsbi\.com/.test(e.url)));

  await frame().click('button[data-tab="model"]'); await page.waitForTimeout(300);
  await frame().click('button:has-text("Diagram")'); await page.waitForTimeout(800);
  const exportBtn = await frame().$(".dexp-btn");
  if (exportBtn) {
    await exportBtn.click(); await page.waitForTimeout(200);
    await frame().click('.dexp-pop button[data-exp="png"]'); await page.waitForTimeout(1500);
    const text = await frame().innerText("body");
    check("diagram export explains it is not available here", /not available inside Power BI/.test(text));
    await shot("2-export");
  } else check("diagram export button found", false);
  await frame().click('button[data-tab="graph"]');

  if (args[1]) {
    const b = readCsv(args[1]);
    out = await update(b);
    const titleB = (await frame().textContent("header h1")).trim();
    const listenersB = out.find(e => e.kind === "listeners").n;
    check("new data rebuilds the page", titleB !== titleA, titleB);
    check("old listeners are removed on rebuild", listenersB === listenersA, `${listenersA} -> ${listenersB}`);
    check("nothing from the old page is left behind", !/not available inside Power BI/.test(await frame().innerText("body")));
    check("no filter, no Filter chip", await frame().$eval("#filterChip", c => c.hidden).catch(() => false), "the page has no #filterChip");
    // Without a filter the toolbar is as in 1.3.0: nothing to show on Reports, Health and AI Readiness.
    {
      const shown = [];
      for (const tab of ["report", "health", "ai"]) {
        await frame().click(`button[data-tab="${tab}"]`); await page.waitForTimeout(300);
        if (!(await frame().$eval("#toolbar", t => t.hidden))) shown.push(tab);
      }
      await frame().click('button[data-tab="graph"]');
      check("no filter: no toolbar on Reports, Health and AI Readiness", !shown.length, shown.length ? "shown on " + shown.join(", ") : "");
    }
    await shot("3-second-data");
  }

  // Format visual > Pages: each page can be switched off.
  {
    const allOn = (await update(a)).find(e => e.kind === "listeners").slices;
    check("format pane lists the five pages, all on", allOn.length === 5 && allOn.every(s => s[1] === true), allOn.map(s => s[0]).join(", "));
    const railShown = async () => frame().$$eval(".rail button[data-tab]", bs => bs.filter(b => !b.hidden).map(b => b.dataset.tab));
    await frame().click('button[data-tab="graph"]');
    out = await update(a, { pages: { lineage: false, health: false } });
    const shown = await railShown();
    const current = await frame().$eval(".rail button.on", b => b.dataset.tab);
    check("switched-off pages leave the rail", shown.join() === "model,report,ai", shown.join());
    check("a switched-off open page moves to the first one left", current === "model" && await frame().$eval("#tab-model", s => s.offsetHeight > 100), current);
    const sl = out.find(e => e.kind === "listeners").slices;
    check("format pane shows the switches as set", sl.map(s => s[1]).join() === "false,true,true,false,true", sl.map(s => s[1]).join());
    check("changing pages does not rebuild the page", out.find(e => e.kind === "listeners").n === listenersA && (await frame().textContent("header h1")).trim() === titleA);
    // a link inside the page to a switched-off page explains instead of opening it
    await frame().click('button[data-tab="ai"]'); await page.waitForTimeout(400);
    await frame().evaluate(() => { const b = document.querySelector('.rail button[data-tab="health"]'); b.hidden = false; b.click(); b.hidden = true; });
    await page.waitForTimeout(400);
    check("a link to a switched-off page explains, stays put", (await frame().$eval(".rail button.on", b => b.dataset.tab)) === "ai" && /Health page is turned off/.test(await frame().innerText("body")));
    await shot("4-pages-hidden");
    await update(a, { pages: { model: false, reports: false, health: false, ai: false } });
    check("one page left: the rail is hidden", await frame().$eval(".rail", r => r.hidden) && await frame().$eval("#tab-graph", s => s.offsetHeight > 100));
    {
      const problem = await filterPop(frame());
      check("the Filter chip works with Reports switched off", !problem, problem);
    }
    await shot("4-lineage-only");
    await update(a, { pages: { lineage: false, model: false, reports: false, health: false, ai: false } });
    check("all pages off: says how to turn one back on", /All pages are hidden/.test(await frame().innerText("body")));
    await update(a, {});
    check("turning pages back on brings the page back", (await railShown()).length === 5 && !(await frame().$eval(".rail", r => r.hidden)));
  }

  // Power BI trims trailing spaces when it loads text. Data cut right after a space inside an
  // item's id (as trailsbi before 1.1.1 could) loses that space: the visual must say so.
  {
    const json = a.map(pieceData).join("");
    const m = /"id": "[^"]*? /.exec(json);
    if (!m) check("trimmed data is explained", false, "no id with a space in data A");
    else {
      const cut = m.index + m[0].length;
      await update([piece(1, json.slice(0, cut).replace(/\s+$/, "")), piece(2, json.slice(cut))]);
      check("data trimmed by Power BI is explained, not crashed on",
        /changed while Power BI loaded it/.test(await frame().innerText("body")));
    }
  }

  out = await update(a.filter(c => !c.startsWith("000002|")));
  check("a missing chunk is reported, not crashed on", /Part 2 of the TrailsBI data is missing/.test(await frame().innerText("body")));

  out = await update(a.map(pieceData));
  check("a table from an older trailsbi says to update and embed again", /older trailsbi/.test(await frame().innerText("body")));

  // Power BI does not promise row order: shuffled chunks still make the same page.
  out = await update(a.slice().reverse());
  check("chunks in any order make the page", (await frame().textContent("header h1")).trim() === titleA);

  // Right-click anywhere opens Power BI's context menu, at the pointer.
  {
    const iframeBox = await page.$eval("#v", f => { const r = f.getBoundingClientRect(); return { x: r.x, y: r.y }; });
    const n = events.length;
    await page.mouse.click(iframeBox.x + 400, iframeBox.y + 300, { button: "right" });
    await page.waitForTimeout(300);
    const menu = events.slice(n).find(e => e.kind === "contextmenu");
    check("right-click opens Power BI's context menu at the pointer", !!menu && menu.x === 400 && menu.y === 300, menu ? `${menu.x},${menu.y}` : "none");
  }

  // Code blocks get a copy button on hover.
  {
    const f = frame();
    await f.click('button[data-tab="model"]'); await page.waitForTimeout(400);
    await f.click('button:has-text("Details")').catch(() => {}); await page.waitForTimeout(300);
    await f.evaluate(() => {
      const calc = [...document.querySelectorAll("#tab-model .mrow")].find(r => r.offsetParent && r.querySelector(".mcodebtn"));
      if (calc) calc.querySelector(".mcodebtn").click();
    });
    await page.waitForTimeout(400);
    const pre = await f.$("#tab-model pre.mcode:not([hidden])");
    if (!pre) check("a code block to copy from", false, "no DAX block opened");
    else {
      await pre.hover(); await page.waitForTimeout(300);
      const btn = await f.$(".codecopy:not([hidden])");
      const pr = await pre.boundingBox(), br = btn ? await btn.boundingBox() : null;
      check("hovering code shows a copy button at its top right", !!br && br.x > pr.x + pr.width - 60 && br.y < pr.y + 20);
      await shot("5-copy-hover");
      if (btn) {
        await btn.click(); await page.waitForTimeout(500);
        const state = await f.$eval(".codecopy", b => b.title);
        const text = await f.innerText("body");
        const selected = await f.evaluate(() => String(window.getSelection()).length);
        check("copy button copies, or selects the code and says Ctrl+C", state === "Copied" || (/press Ctrl\+C/.test(text) && selected > 10), state);
        await shot("5-copy-done");
      }
      await f.hover("header h1"); await page.waitForTimeout(400);
      check("the copy button goes when the pointer leaves the code", (await f.$(".codecopy:not([hidden])")) === null);
    }
  }

  // Function help: pointing at a function in code explains it, and its link goes through Power BI.
  {
    const f = frame();
    const fn = await f.$("#tab-model pre.mcode:not([hidden]) span.fn");
    if (!fn) check("a function in code to explain", false, "no function in the open code block");
    else {
      await fn.hover(); await page.waitForTimeout(300);
      const tip = await f.$("#fnhelp:not([hidden])");
      const name = await fn.textContent();
      check("pointing at a function shows its help", !!tip && (await tip.innerText()).toUpperCase().includes(name.toUpperCase()), name);
      await shot("6-function-help");
      if (tip) {
        const n = events.length;
        await f.click("#fnhelp a"); await page.waitForTimeout(300);
        const launch = events.slice(n).find(e => e.kind === "launch");
        check("the help's link opens Microsoft Learn through host.launchUrl", !!launch && /^https:\/\/learn\.microsoft\.com\//.test(launch.url), launch ? launch.url : "none");
      }
      await f.hover("header h1"); await page.waitForTimeout(400);
    }
  }

  // Theme switch: dark and back, without errors.
  {
    const f = frame();
    const before = await f.evaluate(() => getComputedStyle(document.body).backgroundColor);
    await f.click("#themeBtn"); await page.waitForTimeout(300);
    const theme = await f.evaluate(() => document.documentElement.getAttribute("data-theme"));
    const after = await f.evaluate(() => getComputedStyle(document.body).backgroundColor);
    check("the theme switch changes the page's colours", !!theme && before !== after, `${theme}: ${before} -> ${after}`);
    await shot("7-theme");
    await f.click("#themeBtn"); await page.waitForTimeout(200);
  }

  // The project name is text: markup in it shows as written and makes no elements.
  {
    const data = JSON.parse(a.map(pieceData).join(""));
    const name = '<img src=x onerror="parent.postMessage({kind:\'console\',text:\'xss\'},\'*\')"> & "quotes"';
    data.meta.name = name;
    await update([piece(1, JSON.stringify(data))]);
    const f = frame();
    const shown = (await f.textContent("header h1")).trim();
    check("a project name with markup shows as text", shown === name && (await f.$("img")) === null, shown.slice(0, 40));
    await update(a);
  }

  // Calculation groups have their own cards (when the second data set has some).
  if (args[1]) {
    const b = readCsv(args[1]);
    if (b.join("").includes('"calcgroup"')) {
      await update(b);
      const f = frame();
      await f.click('button[data-tab="graph"]'); await page.waitForTimeout(300);
      const groups = await f.$$eval("#svg g.n.t-calcgroup", gs => gs.length);
      const items = await f.$$eval("#svg g.n.t-calcitem", gs => gs.length);
      check("calculation groups and their items have their own cards", groups > 0 && items > 0, `${groups} groups, ${items} items`);
      await update(a);
    }
  }

  // The graph view: the canvas draws, the wheel zooms, a click selects, and Local narrows it.
  {
    const f = frame();
    await f.click('button[data-tab="graph"]'); await page.waitForTimeout(300);
    await f.click("#lnGraph"); await page.waitForTimeout(2500);
    const drawn = await f.evaluate(() => {
      const c = document.getElementById("gcanvas"), x = c.getContext("2d");
      const d = x.getImageData(0, 0, c.width, c.height).data; let ink = 0;
      for (let i = 0; i < d.length; i += 16) if (Math.abs(d[i] - d[0]) + Math.abs(d[i + 1] - d[1]) + Math.abs(d[i + 2] - d[2]) > 60) ink++;
      return { w: c.width, ink };
    });
    check("the graph view draws the lineage as a network", drawn.w > 100 && drawn.ink > 200, JSON.stringify(drawn));
    const z0 = await f.textContent("#zLevel");
    // Wheel over the middle of the canvas: a fixed point falls outside a small visual.
    const box = await page.$eval("#v", v => { const r = v.getBoundingClientRect(); return { x: r.x, y: r.y }; });
    const cv = await f.$eval("#gcanvas", c => { const r = c.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    await page.mouse.move(box.x + cv.x, box.y + cv.y); await page.mouse.wheel(0, -400); await page.waitForTimeout(400);
    check("the wheel zooms the graph", (await f.textContent("#zLevel")) !== z0, z0 + " -> " + (await f.textContent("#zLevel")));
    await f.fill("#q", "a"); await f.press("#q", "Enter"); await page.waitForTimeout(800);
    await f.press("#q", "Escape");
    await f.check("#gLocal"); await page.waitForTimeout(1200);
    await shot("9-graph-local");
    check("Local narrows the graph to the selected item", await f.$eval("#gLocalBox", b => !b.classList.contains("off")));
    await f.uncheck("#gLocal");
    await f.click("#lnMap"); await page.waitForTimeout(300);
  }

  // One report: the workspace view and the Scope menu stay out of the way.
  {
    const f = frame();
    const ws = await f.evaluate(() => ({
      rail: document.querySelector('.rail button[data-tab="ws"]').hidden,
      scope: document.getElementById("scopeBox").hidden,
    }));
    check("one report: no Workspace view or Scope menu", ws.rail && ws.scope, JSON.stringify(ws));
  }

  // A narrow visual: compact header and rail, nothing wider than the visual.
  {
    await page.evaluate(() => { document.getElementById("v").style.width = "480px"; });
    await page.waitForTimeout(600);
    const f = frame();
    const m = await f.evaluate(() => ({
      over: document.documentElement.scrollWidth - innerWidth,
      rail: document.querySelector(".rail").getBoundingClientRect().width,
      title: getComputedStyle(document.querySelector("header h1")).display,
    }));
    check("a narrow visual gets the compact header and rail", m.over <= 0 && m.rail < 60 && m.title === "none", JSON.stringify(m));
    await shot("8-narrow");
    await page.evaluate(w => { document.getElementById("v").style.width = w + "px"; }, W);
    await page.waitForTimeout(300);
  }

  const errors = events.filter(e => e.kind === "console" || e.kind === "failed");
  check("no errors in the console", errors.length === 0, errors.map(e => e.text || e.reason).slice(0, 3).join(" | "));
  await browser.close();
  const failed = results.filter(r => !r).length;
  console.log(failed ? `${failed} check(s) failed` : `all ${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
