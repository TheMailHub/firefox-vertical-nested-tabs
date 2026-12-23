// Closing a collapsed parent closes its whole subtree through one gBrowser.removeTabs() call.
// removeTabs() calls removeTab() again for every tab, so the wrapper must let those calls
// through; when it did not, it recursed until the stack overflowed and left tabs behind.
module.exports = async m => {
  let failures = 0;
  const check = (n, ok, d) => { console.log((ok ? "PASS " : "FAIL ") + n + (ok ? "" : " " + JSON.stringify(d))); if (!ok) failures++; };

  const run = body => m.execAsync(`
    const w = window; const gB = w.gBrowser; const V = w.VerticalNestedTabs; const done = arguments[arguments.length - 1];
    const sleep = ms => new Promise(r => w.setTimeout(r, ms));
    const frame = () => new Promise(r => w.requestAnimationFrame(r));
    const byLabel = l => gB.tabs.find(t => t.label === l);
    const labels = () => gB.tabs.map(t => t.label);
    const waitFor = async cond => { for (let i = 0; i < 100 && !cond(); i++) await sleep(50); };
    const errors = () => Services.console.getMessageArray().map(x => x.message || String(x))
      .filter(s => s.includes("too much recursion") || s.includes("vertical-nested-tabs")).map(s => s.slice(0, 300)).slice(-5);
    (async () => { ${body} })().then(done, e => done({ error: String(e) }));
  `);

  // KP -> K1
  //    -> K2 -> KG
  // KZ
  const setup = await run(`
    const keep = gB.tabs.find(t => t.linkedBrowser.currentURI.spec === "about:blank") || gB.tabs[0];
    gB.selectedTab = keep;
    for (const t of gB.tabs.filter(t => t !== keep)) { if (t.pinned) gB.unpinTab(t); gB.removeTab(t, { skipPermitUnload: true }); }
    Services.console.reset();
    const names = ["KP", "K1", "K2", "KG", "KZ"];
    for (const l of names) gB.addTrustedTab("data:text/html,<title>" + l + "</title>" + l, { skipAnimation: true });
    await waitFor(() => names.every(byLabel));
    V.setParent(byLabel("K1"), byLabel("KP")); V.setParent(byLabel("K2"), byLabel("KP")); V.setParent(byLabel("KG"), byLabel("K2"));
    V.setCollapsed(byLabel("KP"), true);
    gB.selectedTab = byLabel("KZ");
    await sleep(300);
    return { collapsed: V.isCollapsed(byLabel("KP")), heights: names.map(l => byLabel(l).getBoundingClientRect().height) };
  `);
  check("setup: KP collapsed, its subtree takes no space on screen",
    setup.collapsed && setup.heights[0] > 0 && setup.heights.slice(1, 4).every(h => h === 0) && setup.heights[4] > 0, setup);

  // 1. The user cancels the close (beforeunload prompt): nothing closes, and a retry still
  //    takes the whole subtree.
  const cancelled = await run(`
    gB.removeTabs = () => {}; // shadows the prototype method
    try { gB.removeTab(byLabel("KP")); } finally { delete gB.removeTabs; }
    return { labels: labels(), pending: V._state.closingSubtree && V._state.closingSubtree.size, calls: V._state.closingCalls };
  `);
  check("cancelled close leaves the subtree and no pending state",
    ["KP", "K1", "K2", "KG"].every(l => cancelled.labels.includes(l)) && !cancelled.pending && cancelled.calls === 0, cancelled);

  // 2. Close it for real.
  const closed = await run(`
    let calls = 0; const orig = gB.removeTabs;
    gB.removeTabs = function (...args) { calls++; return orig.apply(this, args); };
    try { gB.removeTab(byLabel("KP"), { animate: true }); } finally { delete gB.removeTabs; }
    await sleep(400);
    return { calls, labels: labels(), lastClosed: w.SessionStore.getLastClosedTabCount(w), pending: V._state.closingSubtree && V._state.closingSubtree.size, errors: errors() };
  `);
  check("one bulk close", closed.calls === 1, closed);
  check("the whole subtree closed, nothing else", ["KP", "K1", "K2", "KG"].every(l => !closed.labels.includes(l)) && closed.labels.includes("KZ"), closed);
  check("Firefox can reopen all 4 at once", closed.lastClosed === 4, closed);
  check("no pending state, no script errors", !closed.pending && closed.errors.length === 0, closed);

  // 3. Firefox animates a closing vertical tab; it must not jump out of its indent meanwhile.
  const anim = await run(`
    const child = gB.addTrustedTab("data:text/html,<title>KC</title>KC", { skipAnimation: true });
    await waitFor(() => byLabel("KC"));
    V.setParent(child, byLabel("KZ"));
    await sleep(300);
    const indent = () => w.getComputedStyle(child).marginInlineStart;
    const before = indent(); const during = [];
    gB.removeTab(child, { animate: true });
    for (let i = 0; i < 120 && child.isConnected; i++) { during.push(indent()); await frame(); }
    await sleep(200); // older Firefox closes without animation; let the deferred render run
    return { before, during: [...new Set(during)], frames: during.length, gone: !child.isConnected, parentHasChildren: byLabel("KZ").hasAttribute("nested-haschildren"), errors: errors() };
  `);
  check("closing child keeps its indent until it is gone", parseFloat(anim.before) > 0 && anim.during.every(v => v === anim.before) && anim.gone, anim);
  check("its parent no longer shows children", anim.parentHasChildren === false && anim.errors.length === 0, anim);

  console.log(failures ? `${failures} FAILURE(S)` : "ALL PASSED");
  if (failures) process.exitCode = 1;
};
