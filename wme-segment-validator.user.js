// ==UserScript==
// @name         WME Segment Validator
// @namespace    local.wme.segment.validator
// @author       dinkaftac
// @homepageURL  https://github.com/dinkaftac/wme-segment-validator
// @supportURL   https://github.com/dinkaftac/wme-segment-validator/issues
// @updateURL    https://raw.githubusercontent.com/dinkaftac/wme-segment-validator/main/wme-segment-validator.user.js
// @downloadURL  https://raw.githubusercontent.com/dinkaftac/wme-segment-validator/main/wme-segment-validator.user.js
// @version      0.36.1
// @description  Segment validator: viewport / managed area / driven area / custom polygon (draw or shapefile), save-triggered re-checks, soft highlights under the roads, clickable error list. Official WME SDK only.
// @match        https://www.waze.com/*/editor*
// @match        https://beta.waze.com/*/editor*
// @exclude      https://www.waze.com/user/editor*
// @exclude      https://www.waze.com/editor/sdk/*
// @require      https://unpkg.com/shpjs@latest/dist/shp.min.js
// @run-at       document-end
// @grant        none
// ==/UserScript==

/* global getWmeSdk */
(() => {
  'use strict';

  const ID = 'wme-segment-validator';
  const NAME = 'Segment Validator';
  const VERSION = '0.36.1';
  const LAYER = 'segment-validator-highlights';
  const HALO_LAYER = 'segment-validator-current';   // halo behind the highlight for the focused segment
  const SCOPE_LAYER = 'segment-validator-scope';
  const BORDER_LAYER = 'segment-validator-borders';   // all imported / drawn sections, always visible, labelled
  const MAX_DRAWN = 3000;
  const PAGE = 200;

  // Soft, eye-friendly palette. FeatureStyle takes hex colours plus a separate strokeOpacity.
  // Three severity tiers, like the reference validators: red errors, amber warnings, blue notes.
  // Rules keep their finer 'sev' label; TIER folds it into one of the three tiers used for colour, order, list and filters.
  const PALETTE = { error: '#E00', warning: '#DA0', note: '#30E' };   // same colours as WME Validator (error red, warning yellow, note blue)
  const LOOK_DEFAULTS = {     // how highlights are drawn; all of it can be changed under "Appearance"
    hlStyle: 'filled',        // 'filled' = paint the whole road (lightest), 'outline' = a line along each side, 'none' = only the issue you jump to
    hlPattern: 'solid',       // 'solid' | 'dash' | 'dot'
    lineWidth: 3,             // outline thickness in pixels
    extraWidth: 1,            // extra highlight width / space between the outline lines
    layerOpacity: 1,
    hlAbove: false,           // draw above the roads instead of below
    colError: '#ee0000', colWarning: '#ddaa00', colNote: '#3300ee', colCurrent: '#00bcd4',
  };
  const RANK = { error: 3, warning: 2, note: 1 };
  const SEV_NAME = { error: 'Errors', warning: 'Warnings', note: 'Notes' };
  const TIER = { error: 'error', warning: 'warning', topology: 'warning', info: 'note', note: 'note' };

  // Well-known WME road type ids (verify with the "Copy diagnostics" output).
  const NAMED_TYPES = new Set([1, 2, 6, 7]);          // Street, Primary, Major Hwy, Minor Hwy
  const SPEED_TYPES = new Set([1, 2, 3, 4, 6, 7]);
  const CLASS = { 1: 1, 2: 2, 7: 3, 6: 4, 3: 5 };     // continuity class (higher = bigger road); ramps handled separately
  const WIDTH_FACTOR = { 1: 1, 2: 1.1, 3: 1.5, 4: 0.9, 6: 1.3, 7: 1.2 };

  let sdk;
  const ui = {};
  const PLACE_MP = 'place problem (sits on a place)';   // 'Missing place details' and similar: the SDK says only DATA, so a problem sitting on a place is taken as one
  const offs = [];                                    // unregister functions returned by Events.on (if any)
  const state = {
    enabled: true,
    autoMove: true,           // debounced re-scan on map move / zoom / data load
    highlightOnly: false,
    collapsed: {},
    autoSave: true,           // validate edited segments after a successful save
    accumulate: true,
    scope: 'viewport',        // 'viewport' | 'area'
    loadMP: false, mpSig: '', mpHidden: [PLACE_MP], mpSeen: {},
    areaKey: 'viewport',      // 'viewport' | 'managed:<i|all>' | 'drive:<i|all>' | 'custom:<i|all>'
    sweeping: false, sweepCancel: false, sweepPaused: false,
    sweepZoom: 14, bgEnabled: false, open: {}, areasReady: false,
    limitToViewport: true,
    scanWhole: false,         // Scan Now sweeps the whole selected area
    autoNext: false,          // after a sweep, move to the next section
    autoNextSweep: false,     // ...and sweep it too
    showGap: true,            // show Road Assistant's "area is missing many segments" notice
    alsoView: true,           // area scope: ALSO check what is on screen (panning, editing outside the area)
    viewExt: null,            // map extent of the last scan, used to keep on-screen results listed in area scope
    showSections: false,      // draw the borders + names of every imported / drawn section
    showEditable: false,      // outline the editable area exactly as the script reads it
    placesOn: false, uiTab: 'roads', pHideChecked: false, pSev: 'all', pRuleF: 'all', pMark: 'all', pSort: 'sev', pQ: '', pCustom: [], staleYears: 3, pRules: {}, pstore: new Map(), pview: [], pCur: null, placeTags: {},
    skipDone: false,          // sweep only sections not yet swept this session
    exportSwept: true,        // polygon export: include which sections are already swept
    deferGoogle: false,       // leave closed-place checks to Google POI Checker when it is running
    managedAreaId: 'all',
    managedAreas: [],         // [{ id, name, geometry }]
    driveAreas: null,         // null = not loaded yet, otherwise [{ geometry, name, bbox }]
    driveSource: '',
    polygons: [],             // [{ geometry, name, bbox }] drawn or imported
    rules: {},
    abbrevPattern: '\\b(St|Rd|Ave|Blvd|Dr|Ln|Hwy|Jln)\\.(?=\\s|$)',
    ...LOOK_DEFAULTS,
    nearMissM: 5,             // loose-end distance in metres (panel setting)
    store: new Map(),         // segmentId -> { id, geometry, mid, rt, hits: [ruleId] }
    visited: new Set(),
    view: [],
    filterSevs: [],           // selected severities; empty = all
    filterRules: [],          // selected rules; empty = all (several = any of them)
    sortBy: 'severity',
    hideVisited: false,
    editFocus: true,          // the check after an edit covers only the roads edited and those affected, not every listed issue
    verbose: false,
    editBox: true,
    listLimit: PAGE,
    zoomTo: 17,
    selectOnJump: false,
    currentId: null,
    center: null,
    underRoads: null,         // result of placing the layer below the native segments layer
    theme: 'auto',            // 'auto' (follow WME / device) | 'time' | 'day' | 'dark'
    darkFrom: 19, darkTo: 7,  // hours used when theme = 'time'
  };

  // ------------------------------------------------------------------ log
  const LOG_MAX = 1500;
  const NOISE = /gRPC-TS|Street to [Rr]iver|Last river width|%cBootstrap/;   // other scripts' chatter: keep it out of our log
  const logBuf = [];
  const origConsole = {};
  const fmt = a => {
    if (a instanceof Error) return a.stack || String(a);
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a); } catch (e) { return String(a); }
  };
  function pushLog(level, src, args) {
    if (src === '[console]' && NOISE.test(args.map(fmt).join(' ').slice(0, 200))) return;
    logBuf.push(`[${new Date().toISOString().slice(11, 23)}] ${level.toUpperCase()} ${src} ${args.map(fmt).join(' ')}`);
    if (logBuf.length > LOG_MAX) logBuf.shift();
    if (!logTimer) logTimer = setTimeout(paintLog, 500);
  }
  let logTimer = 0;
  function paintLog() {                             // rewriting the box on every line made a chatty console slow WME down
    logTimer = 0;
    const box = ui.log && ui.log.closest('details');
    if (!box || !box.open) return;
    ui.log.value = logBuf.join('\n'); ui.log.scrollTop = ui.log.scrollHeight;
  }
  const log = {};
  for (const lvl of ['info', 'warn', 'error']) {
    log[lvl] = (...a) => { pushLog(lvl, '[validator]', a); (origConsole[lvl] || console[lvl]).call(console, NAME, ...a); };
  }
  const cap = { on: false, verbose: false };
  function applyCapture() {
    const want = cap.on ? (cap.verbose ? ['log', 'info', 'warn', 'error', 'debug'] : ['warn', 'error']) : [];
    for (const lvl of ['log', 'info', 'warn', 'error', 'debug']) {
      if (origConsole[lvl] && !want.includes(lvl)) { console[lvl] = origConsole[lvl]; delete origConsole[lvl]; }
      else if (!origConsole[lvl] && want.includes(lvl)) {
        origConsole[lvl] = console[lvl];
        console[lvl] = (...a) => { pushLog(lvl, '[console]', a); origConsole[lvl].apply(console, a); };
      }
    }
  }
  const srcOf = txt => { const m = /userscript\.html\?name=([^&:\s]+)/.exec(txt || ''); return m ? decodeURIComponent(m[1]) : null; };
  window.addEventListener('error', e => {
    const who = srcOf(e.filename) || srcOf(e.error && e.error.stack);
    pushLog('error', who ? `[page:${who}]` : '[page]', [`${e.message} @ ${e.filename}:${e.lineno}:${e.colno}`]);
  });
  window.addEventListener('unhandledrejection', e => {
    const who = srcOf(e.reason && e.reason.stack);
    pushLog('error', who ? `[page:${who}]` : '[page]', ['Unhandled rejection:', e.reason]);
  });
  const warned = new Set();
  const warnOnce = (key, err) => { if (!warned.has(key)) { warned.add(key); log.warn(`rule/step "${key}" failed`, err); } };

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* fall through */ }
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.cssText = 'position:fixed;opacity:0';
    document.body.append(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }

  // ----------------------------------------------------- SDK introspection
  function listMethods(obj) {
    const names = new Set();
    for (let o = obj; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
      for (const n of Object.getOwnPropertyNames(o)) {
        if (n === 'constructor') continue;
        try { if (typeof obj[n] === 'function') names.add(n); } catch (e) { /* ignore */ }
      }
    }
    return [...names].sort();
  }
  function apiCheck() {
    const dm = sdk.DataModel || {};
    const used = [
      ['Map', sdk.Map, ['getMapExtent', 'getMapCenter', 'setMapCenter', 'getZoomLevel', 'addLayer', 'removeLayer', 'addFeatureToLayer',
        'addFeaturesToLayer', 'removeAllFeaturesFromLayer', 'redrawLayer', 'setLayerOpacity', 'setLayerVisibility',
        'getLayerZIndex', 'setLayerZIndex', 'drawPolygon']],
      ['State', sdk.State, ['getUserInfo', 'isMapLoading']],
      ['DataModel.Segments', dm.Segments, ['getAll', 'getById', 'hasPermissions', 'isFromNodeInBigJunction', 'isToNodeInBigJunction', 'isContainedInBigJunction']],
      ['DataModel', dm, ['isDeleted']],
      ['DataModel.Countries', dm.Countries, ['getTopCountry']],
      ['DataModel.Streets', dm.Streets, ['getAll', 'getById']],
      ['DataModel.Cities', dm.Cities, ['getAll', 'getById']],
      ['DataModel.ManagedAreas', dm.ManagedAreas, ['getById', 'getAll']],
      ['DataModel.Turns', dm.Turns, ['getTurnsFromSegment', 'isTurnAllowed']],
      ['DataModel.Venues', dm.Venues, ['getAll', 'getAddress']],
      ['DataModel.EditSuggestions', dm.EditSuggestions, ['getAll', 'getEditSuggestionChanges']],
      ['Editing', sdk.Editing, ['setSelection']],
      ['Sidebar', sdk.Sidebar, ['registerScriptTab']],
      ['Events', sdk.Events, ['on', 'once']],
    ];
    const lines = used.flatMap(([label, obj, names]) =>
      names.map(n => `${obj && typeof obj[n] === 'function' ? 'OK     ' : 'MISSING'} ${label}.${n}`));
    lines.push(`${typeof window.shp === 'function' || (window.shp && typeof window.shp.default === 'function') ? 'OK     ' : 'MISSING'} shpjs (@require)`);
    return lines.join('\n');
  }
  function inventory() {
    const dm = sdk.DataModel || {};
    const mods = { Map: sdk.Map, State: sdk.State, Editing: sdk.Editing, Events: sdk.Events, Settings: sdk.Settings,
      'DataModel.Segments': dm.Segments, 'DataModel.Turns': dm.Turns, 'DataModel.ManagedAreas': dm.ManagedAreas,
      'DataModel.Nodes': dm.Nodes, 'DataModel.Streets': dm.Streets };
    const lines = Object.entries(mods).map(([k, v]) => `${k}: ${v ? listMethods(v).join(', ') : '(missing)'}`);
    try { lines.unshift(`DataModel submodules: ${Object.getOwnPropertyNames(dm).filter(n => dm[n] && typeof dm[n] === 'object').join(', ')}`); } catch (e) { /* ignore */ }
    return lines.join('\n');
  }
  async function diagnostics() {
    let zoom, userLine;
    try { zoom = await sdk.Map.getZoomLevel(); } catch (e) { zoom = `error: ${e.message}`; }
    try {
      const u = await sdk.State.getUserInfo();
      userLine = u ? `rank=${u.rank} areaManager=${u.isAreaManager} countryManager=${u.isCountryManager} managedAreas=${JSON.stringify((u.managedAreas || []).map(m => m.name))}` : 'not logged in';
    } catch (e) { userLine = `error: ${e.message}`; }
    return [
      `${NAME} ${VERSION}`,
      `Time: ${new Date().toISOString()}`,
      `UA: ${navigator.userAgent}`,
      `Zoom: ${zoom}`,
      `User: ${userLine}`,
      `Highlight layer under native segments layer: ${state.underRoads}`,
      `Drive areas: source="${state.driveSource}" count=${state.driveAreas ? state.driveAreas.length : 'not loaded'}`,
      `State: ${JSON.stringify({ enabled: state.enabled, autoMove: state.autoMove, autoSave: state.autoSave, accumulate: state.accumulate, skipDone: state.skipDone, editFocus: state.editFocus, look: Object.fromEntries(Object.keys(LOOK_DEFAULTS).map(k => [k, state[k]])), scope: state.scope,
        limitToViewport: state.limitToViewport, managedAreasLoaded: state.managedAreas.length, polygons: state.polygons.length,
        stored: state.store.size, shown: state.view.length, enabledRules: Object.keys(state.rules).filter(k => state.rules[k]) })}`,
      '--- SDK API check ---', apiCheck(),
      '--- SDK method inventory ---', inventory(),
      '--- Log ---', logBuf.join('\n'),
    ].join('\n');
  }

  // ------------------------------------------------------------- geometry
  function ringContains([x, y], ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function polygonContains(pt, poly) {
    const rings = poly.coordinates;
    if (!ringContains(pt, rings[0])) return false;
    for (let i = 1; i < rings.length; i++) if (ringContains(pt, rings[i])) return false;
    return true;
  }
  function bboxOfCoords(coords) {
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (const [x, y] of coords) { if (x < a) a = x; if (y < b) b = y; if (x > c) c = x; if (y > d) d = y; }
    return [a, b, c, d];
  }
  // ---- split an area into smaller cells that follow the real border: cell = area AND editable area AND grid square
  const inRings = (pt, rings) => rings.reduce((inside, ring) => inside !== ringContains(pt, ring), false);
  const signedArea = ring => { let a = 0; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1]; return a / 2; };
  // Overlap of several regions. Each region is a list of polygons (their union); each polygon is [outer, ...holes].
  // Returns a list of polygons. Works for any contour: concave, holes, separate pieces.
  function intersectRegions(regions, rect) {
    const [ox, oy] = rect, W = rect[2] - ox, H = rect[3] - oy, EPS = 1e-9;
    const local = regions.map(region => region.map(poly => poly.map(ring => ring.map(p => [p[0] - ox, p[1] - oy]))));
    local.push([[[[0, 0], [W, 0], [W, H], [0, H]]]]);
    const inside = p => local.every(region => region.some(poly => inRings(p, poly)));
    const edges = [];                                 // only edges near this square can be part of the result
    local.forEach(region => region.forEach(poly => poly.forEach(ring => ring.forEach((a, i) => {
      const b = ring[(i + 1) % ring.length];
      if (Math.max(a[0], b[0]) < -EPS || Math.min(a[0], b[0]) > W + EPS || Math.max(a[1], b[1]) < -EPS || Math.min(a[1], b[1]) > H + EPS) return;
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) > EPS) edges.push({ a, b, cuts: [0, 1] });
    }))));
    for (let i = 0; i < edges.length; i++) for (let j = i + 1; j < edges.length; j++) {     // cut edges where they meet
      const e = edges[i], f = edges[j];
      const rx = e.b[0] - e.a[0], ry = e.b[1] - e.a[1], sx = f.b[0] - f.a[0], sy = f.b[1] - f.a[1];
      const den = rx * sy - ry * sx, qx = f.a[0] - e.a[0], qy = f.a[1] - e.a[1];
      const le = Math.hypot(rx, ry), lf = Math.hypot(sx, sy);
      if (Math.abs(den) > 1e-12 * le * lf) {
        const u = (qx * sy - qy * sx) / den, v = (qx * ry - qy * rx) / den;
        if (u > -EPS / le && u < 1 + EPS / le && v > -EPS / lf && v < 1 + EPS / lf) { e.cuts.push(u); f.cuts.push(v); }
      } else if (Math.abs(qx * ry - qy * rx) / le < EPS) {                                  // same line, overlapping
        for (const p of [f.a, f.b]) e.cuts.push(((p[0] - e.a[0]) * rx + (p[1] - e.a[1]) * ry) / (le * le));
        for (const p of [e.a, e.b]) f.cuts.push(((p[0] - f.a[0]) * sx + (p[1] - f.a[1]) * sy) / (lf * lf));
      }
    }
    const nodes = [];                                 // points closer than a few mm become one
    const grid = new Map();
    const node = p => {
      const gx = Math.round(p[0] / 4e-8), gy = Math.round(p[1] / 4e-8);
      for (let x = gx - 1; x <= gx + 1; x++) for (let y = gy - 1; y <= gy + 1; y++)
        for (const id of grid.get(`${x},${y}`) || []) if (Math.hypot(nodes[id][0] - p[0], nodes[id][1] - p[1]) < 3e-8) return id;
      const k = `${gx},${gy}`;
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(nodes.length);
      return nodes.push(p) - 1;
    };
    const seen = new Set(), out = new Map();          // border edges of the result, kept with the inside on the left
    for (const e of edges) {
      const cuts = e.cuts.filter(u => u >= 0 && u <= 1).sort((x, y) => x - y);
      const at = u => node([e.a[0] + u * (e.b[0] - e.a[0]), e.a[1] + u * (e.b[1] - e.a[1])]);
      for (let i = 1; i < cuts.length; i++) {
        let p = at(cuts[i - 1]), q = at(cuts[i]);
        const key = p < q ? `${p}:${q}` : `${q}:${p}`;
        if (p === q || seen.has(key)) continue;
        seen.add(key);
        const a = nodes[p], b = nodes[q], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2, nx = -(b[1] - a[1]) / len * 1e-8, ny = (b[0] - a[0]) / len * 1e-8;
        const left = inside([mx + nx, my + ny]), right = inside([mx - nx, my - ny]);
        if (left === right) continue;
        if (right) [p, q] = [q, p];
        if (!out.has(p)) out.set(p, []);
        out.get(p).push(q);
      }
    }
    const rings = [], heading = (p, q) => Math.atan2(nodes[q][1] - nodes[p][1], nodes[q][0] - nodes[p][0]);
    for (const [start, list] of out) while (list.length) {
      const ids = [start];
      let prev = start, cur = list.pop();
      while (cur !== start) {
        const next = out.get(cur);
        if (!next || !next.length) break;
        const back = heading(cur, prev), turn = q => ((back - heading(cur, q)) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) || 2 * Math.PI;
        let best = 0;
        for (let i = 1; i < next.length; i++) if (turn(next[i]) < turn(next[best])) best = i;
        ids.push(cur); prev = cur; cur = next.splice(best, 1)[0];
      }
      if (cur === start && ids.length >= 3) rings.push(ids.map(i => nodes[i]));
    }
    const polys = rings.filter(r => signedArea(r) > 0).map(r => [r]);
    for (const hole of rings.filter(r => signedArea(r) < 0)) {
      const a = hole[0], b = hole[1], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const p = [(a[0] + b[0]) / 2 - (b[1] - a[1]) / len * 1e-8, (a[1] + b[1]) / 2 + (b[0] - a[0]) / len * 1e-8];
      const host = polys.filter(poly => ringContains(p, poly[0])).sort((x, y) => signedArea(x[0]) - signedArea(y[0]))[0];
      if (host) host.push(hole);
    }
    return polys.map(poly => poly.map(ring => [...ring, ring[0]].map(p => [p[0] + ox, p[1] + oy])));
  }
  async function editablePolygons() {                // the same areas WME shows in its "Editable areas" layer
    const info = await sdk.State.getUserInfo();
    const polys = [];
    for (const a of (info && info.editableAreas) || []) if (a && a.geometry) extractPolygons(a.geometry).forEach(g => polys.push(g.coordinates));
    return polys;
  }
  function splitArea(area, km, editable) {
    const clip = editable && editable.length ? editable : null;
    const [x0, y0, x1, y1] = area.bbox;
    const dxKm = km / (111.32 * Math.cos(((y0 + y1) / 2) * Math.PI / 180)), dyKm = km / 110.574;
    const nx = Math.max(1, Math.ceil((x1 - x0) / dxKm)), ny = Math.max(1, Math.ceil((y1 - y0) / dyKm));
    const dx = (x1 - x0) / nx, dy = (y1 - y0) / ny, kids = [];
    for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) {
      const rect = [x0 + c * dx, y1 - (r + 1) * dy, x0 + (c + 1) * dx, y1 - r * dy];
      const regions = [[area.geometry.coordinates]];
      if (clip) regions.push(clip);
      for (const rings of intersectRegions(regions, rect)) {
        if (signedArea(rings[0]) < dx * dy * 0.001) continue;      // a crumb
        kids.push(mkArea({ type: 'Polygon', coordinates: rings }, `${area.name} · R${r + 1}C${c + 1}`));
      }
    }
    return { kids, nx, ny };
  }
  const bboxHit = (p, q) => p[0] <= q[2] && p[2] >= q[0] && p[1] <= q[3] && p[3] >= q[1];
  const segBBox = s => bboxOfCoords(s.geometry.coordinates);
  const mkArea = (geometry, name) => ({ geometry, name, bbox: bboxOfCoords(geometry.coordinates[0]) });
  // A segment belongs to an area if any vertex is inside, any point sampled every ~50 m along it is inside,
  // or it crosses the area's outer border (catches long segments that cut a corner with no vertex inside).
  function segmentsCross(a, b, c, d) {
    const d1 = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    const d2 = (b[0] - a[0]) * (d[1] - a[1]) - (b[1] - a[1]) * (d[0] - a[0]);
    const d3 = (d[0] - c[0]) * (a[1] - c[1]) - (d[1] - c[1]) * (a[0] - c[0]);
    const d4 = (d[0] - c[0]) * (b[1] - c[1]) - (d[1] - c[1]) * (b[0] - c[0]);
    return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
  }
  function lineCrossesPolygon(coords, poly) {
    if (coords.some(pt => polygonContains(pt, poly))) return true;
    for (let i = 1; i < coords.length; i++) {
      const [x1, y1] = coords[i - 1], [x2, y2] = coords[i];
      const k = Math.cos(((y1 + y2) / 2) * Math.PI / 180);
      const lenM = Math.hypot((x2 - x1) * 111320 * k, (y2 - y1) * 110540);
      const n = Math.max(1, Math.min(64, Math.ceil(lenM / 50)));
      for (let j = 1; j < n; j++) {
        const t = j / n;
        if (polygonContains([x1 + (x2 - x1) * t, y1 + (y2 - y1) * t], poly)) return true;
      }
    }
    const ring = poly.coordinates[0];
    for (let i = 1; i < coords.length; i++)
      for (let j = 1; j < ring.length; j++) if (segmentsCross(coords[i - 1], coords[i], ring[j - 1], ring[j])) return true;
    return false;
  }
  const segInArea = (s, area) => bboxHit(segBBox(s), area.bbox) && lineCrossesPolygon(s.geometry.coordinates, area.geometry);

  function lineMidpoint(coords) {
    if (coords.length < 2) return coords[0];
    const lens = [];
    let total = 0;
    for (let i = 1; i < coords.length; i++) {
      const d = Math.hypot(coords[i][0] - coords[i - 1][0], coords[i][1] - coords[i - 1][1]);
      lens.push(d); total += d;
    }
    let half = total / 2;
    for (let i = 0; i < lens.length; i++) {
      if (half <= lens[i] || i === lens.length - 1) {
        const t = lens[i] ? half / lens[i] : 0;
        return [coords[i][0] + (coords[i + 1][0] - coords[i][0]) * t, coords[i][1] + (coords[i + 1][1] - coords[i][1]) * t];
      }
      half -= lens[i];
    }
    return coords[0];
  }
  const distM = (c, [lon, lat]) => {
    const k = Math.cos(((c.lat + lat) / 2) * Math.PI / 180);
    return Math.hypot((lon - c.lon) * 111320 * k, (lat - c.lat) * 110540);
  };
  const fmtDist = m => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
  function distPointToLineM(p, coords) {            // metres, local planar approximation around p
    const k = Math.cos(p[1] * Math.PI / 180) * 111320, kk = 110540;
    let best = Infinity;
    for (let i = 1; i < coords.length; i++) {
      const ax = (coords[i - 1][0] - p[0]) * k, ay = (coords[i - 1][1] - p[1]) * kk;
      const bx = (coords[i][0] - p[0]) * k, by = (coords[i][1] - p[1]) * kk;
      const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
    return best;
  }
  function bearingAway(s, nodeId) {                 // direction of the segment leaving the node, degrees
    const c = s.geometry.coordinates;
    const [p, q] = s.fromNodeId === nodeId ? [c[0], c[1]] : [c[c.length - 1], c[c.length - 2]];
    const k = Math.cos(p[1] * Math.PI / 180);
    return Math.atan2((q[0] - p[0]) * k, q[1] - p[1]) * 180 / Math.PI;
  }
  const angleDiff = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

  // ------------------------------------------------- topology helpers/ctx
  const ends = s => [s.fromNodeId, s.toNodeId];
  const at = (c, n) => (n == null ? [] : c.nodes.get(n) || []);
  const others = (c, s, n) => at(c, n).filter(t => t.id !== s.id);
  const leaves = (t, n) => t.isTwoWay || (t.isAtoB && t.fromNodeId === n) || (t.isBtoA && t.toNodeId === n);
  const arrives = (t, n) => t.isTwoWay || (t.isAtoB && t.toNodeId === n) || (t.isBtoA && t.fromNodeId === n);
  const fwdOpen = s => s.isTwoWay || s.isAtoB;
  const revOpen = s => s.isTwoWay || s.isBtoA;
  const pairKey = s => (s.fromNodeId < s.toNodeId ? `${s.fromNodeId}|${s.toNodeId}` : `${s.toNodeId}|${s.fromNodeId}`);
  const streetOf = (s, c) => (s.primaryStreetId == null ? null : c.streets.get(s.primaryStreetId) || null);
  const nameOf = (s, c) => { const st = streetOf(s, c); return st && st.name ? st.name.trim() : ''; };
  const cityOk = (st, c) => {
    if (!st || st.cityId == null) return false;
    const ct = c.cities.get(st.cityId);
    return !!(ct && !ct.isEmpty && ct.name);
  };
  const stateMissing = (st, c) => {                 // the street's city has no state (or an empty one)
    if (!st || st.cityId == null) return false;
    const ct = c.cities.get(st.cityId);
    if (!ct || !('stateId' in ct)) return false;     // the SDK did not expose stateId: unknown, do not guess
    if (ct.stateId == null) return true;
    const stt = c.states.get(ct.stateId);
    return !!stt && (stt.isEmpty === true || !String(stt.name || '').trim());
  };
  let cityShapeLogged = false;
  const clsOf = s => CLASS[s.roadType] || 0;

  const GRID = 0.0003;                              // ~33 m cells
  function buildGrid(segs) {
    const g = new Map();
    for (const s of segs) {
      const [a, b, c, d] = segBBox(s);
      for (let ix = Math.floor(a / GRID); ix <= Math.floor(c / GRID); ix++)
        for (let iy = Math.floor(b / GRID); iy <= Math.floor(d / GRID); iy++) {
          const k = `${ix},${iy}`;
          if (!g.has(k)) g.set(k, []);
          g.get(k).push(s);
        }
    }
    return g;
  }
  function near(c, p) {
    const g = c.grid(), ix = Math.floor(p[0] / GRID), iy = Math.floor(p[1] / GRID), out = new Set();
    for (let x = ix - 1; x <= ix + 1; x++) for (let y = iy - 1; y <= iy + 1; y++) (g.get(`${x},${y}`) || []).forEach(s => out.add(s));
    return out;
  }
  const nmLogged = new Set();
  function nearMiss(s, c) {
    if (!s.isDrivable) return false;
    const co = s.geometry.coordinates;
    for (const [nid, p] of [[s.fromNodeId, co[0]], [s.toNodeId, co[co.length - 1]]]) {
      if (nid == null || at(c, nid).length !== 1) continue;
      for (const t of near(c, p)) {
        if (t.id === s.id || (t.elevationLevel ?? 0) !== (s.elevationLevel ?? 0)) continue;
        const dist = distPointToLineM(p, t.geometry.coordinates);
        if (dist < state.nearMissM) {
          if (!nmLogged.has(s.id)) { nmLogged.add(s.id); log.info(`NEAR_MISS: segment ${s.id} endpoint is ${Math.round(dist)}m from segment ${t.id}`); }
          return true;
        }
      }
    }
    return false;
  }
  function overlap(s, c) {                          // two roads leave a node in (almost) the same direction
    if (!s.isDrivable) return false;
    for (const n of ends(s)) {
      for (const t of others(c, s, n)) {
        if (t.isDrivable && (t.elevationLevel ?? 0) === (s.elevationLevel ?? 0) &&
            s.geometry.coordinates.length > 1 && t.geometry.coordinates.length > 1 &&
            angleDiff(bearingAway(s, n), bearingAway(t, n)) < 3) return true;
      }
    }
    return false;
  }
  // ---- hidden geometry faults (metres, local planar approximation)
  const mPerDeg = lat => [Math.cos(lat * Math.PI / 180) * 111320, 110540];
  const dM = (p, q) => { const [kx, ky] = mPerDeg(p[1]); return Math.hypot((p[0] - q[0]) * kx, (p[1] - q[1]) * ky); };
  const ptAt = (coords, f) => {                    // point at fraction f of the polyline length
    let tot = 0; const L = [];
    for (let i = 1; i < coords.length; i++) { const d = dM(coords[i - 1], coords[i]); L.push(d); tot += d; }
    let want = tot * f;
    for (let i = 0; i < L.length; i++) {
      if (want <= L[i] || i === L.length - 1) { const t = L[i] ? Math.min(1, want / L[i]) : 0; return [coords[i][0] + (coords[i + 1][0] - coords[i][0]) * t, coords[i][1] + (coords[i + 1][1] - coords[i][1]) * t]; }
      want -= L[i];
    }
    return coords[0];
  };
  const sameLvl = (a, b) => (a.elevationLevel ?? 0) === (b.elevationLevel ?? 0);
  function zeroLen(s) { return s.isDrivable && s.fromNodeId != null && s.toNodeId != null && Number(s.length) < 1; }
  function stuckVertex(s) {                        // a vertex sitting on top of the first / last node
    const co = s.geometry.coordinates;
    if (!s.isDrivable || co.length < 3) return false;
    for (let i = 1; i < co.length - 1; i++) if (dM(co[i], co[0]) < 1 || dM(co[i], co[co.length - 1]) < 1) return true;
    return false;
  }
  function sharpAngle(s) {                         // a vertex that folds the line back on itself (interior angle under 90 degrees)
    const co = s.geometry.coordinates;
    if (!s.isDrivable || co.length < 3) return false;
    for (let i = 1; i < co.length - 1; i++) {
      const [kx, ky] = mPerDeg(co[i][1]);
      const ax = (co[i - 1][0] - co[i][0]) * kx, ay = (co[i - 1][1] - co[i][1]) * ky, bx = (co[i + 1][0] - co[i][0]) * kx, by = (co[i + 1][1] - co[i][1]) * ky;
      const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
      if (la < 0.5 || lb < 0.5) continue;
      if (Math.acos(Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb)))) * 180 / Math.PI < 90) return true;
    }
    return false;
  }
  function dupSeg(s, c) {                          // another road with the same two nodes and (nearly) the same line
    if (!s.isDrivable || s.fromNodeId == null || s.toNodeId == null || s.fromNodeId === s.toNodeId) return false;
    if ((c.pairs.get(pairKey(s)) || 0) < 2) return false;
    return others(c, s, s.fromNodeId).some(t => t.isDrivable && pairKey(t) === pairKey(s) && sameLvl(s, t) &&
      s.geometry.coordinates.every(p => distPointToLineM(p, t.geometry.coordinates) < 1.5));
  }
  const against = (c, s, rule, t) => { if (c.vs) c.vs.set(`${s.id}:${rule}`, t.id); return true; };
  function alongOther(s, c) {                      // lies along another road without sharing its start: the road underneath is hidden
    if (!s.isDrivable || s.geometry.coordinates.length < 2 || !(s.length > 3)) return false;
    const co = s.geometry.coordinates, pts = [0.2, 0.35, 0.5, 0.65, 0.8].map(f => ptAt(co, f));
    const cand = new Set(); pts.forEach(p => near(c, p).forEach(t => cand.add(t)));
    for (const t of cand) {
      if (t.id === s.id || !t.isDrivable || !sameLvl(s, t) || t.geometry.coordinates.length < 2) continue;
      if (pairKey(t) === pairKey(s) && dupSeg(s, c)) continue;           // reported as a duplicate already
      if (pts.filter(p => distPointToLineM(p, t.geometry.coordinates) < 2.5).length >= 4) return against(c, s, 'OVERLAP_ALONG', t);
    }
    return false;
  }
  function coincidentEnds(s, c) {                  // end point on top of another road's end point, but not the same node
    if (!s.isDrivable) return false;
    const co = s.geometry.coordinates;
    for (const [nid, p] of [[s.fromNodeId, co[0]], [s.toNodeId, co[co.length - 1]]]) {
      if (nid == null) continue;
      for (const t of near(c, p)) {
        if (t.id === s.id || !t.isDrivable || !sameLvl(s, t)) continue;
        const tc = t.geometry.coordinates;
        for (const [tn, q] of [[t.fromNodeId, tc[0]], [t.toNodeId, tc[tc.length - 1]]]) if (tn !== nid && dM(p, q) < 0.5) return against(c, s, 'COINCIDENT_ENDS', t);
      }
    }
    return false;
  }
  const segX = (a, b, c2, d) => {                  // proper crossing of segments ab and cd
    const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    const d1 = o(c2, d, a), d2 = o(c2, d, b), d3 = o(a, b, c2), d4 = o(a, b, d);
    return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
  };
  function crossNoJunction(s, c) {                 // two roads at the same level cross and have no node in common
    if (!s.isDrivable || s.geometry.coordinates.length < 2) return false;
    const co = s.geometry.coordinates, cand = new Set();
    near(c, co[0]).forEach(t => cand.add(t)); near(c, co[co.length - 1]).forEach(t => cand.add(t)); near(c, ptAt(co, 0.5)).forEach(t => cand.add(t));
    for (const t of cand) {
      if (t.id === s.id || !t.isDrivable || !sameLvl(s, t) || t.geometry.coordinates.length < 2) continue;
      if (ends(s).some(n => n != null && ends(t).includes(n))) continue;
      const tc = t.geometry.coordinates;
      for (let i = 1; i < co.length; i++) for (let j = 1; j < tc.length; j++) if (segX(co[i - 1], co[i], tc[j - 1], tc[j])) return against(c, s, 'CROSS_NO_JUNCTION', t);
    }
    return false;
  }
  const norm180 = a => ((a % 360) + 540) % 360 - 180;
  // Waze median U-turn prevention: turn in (A), ONE short median segment (B), turn out (C), A and C about parallel (turns add up to ~180 degrees).
  // Waze then adds a huge penalty and the U-turn is effectively never routed. A median of 16 m or more always allows it.
  // Cutting the median into two segments (an extra node in the middle) switches the penalty off, so such medians are not flagged.
  function medianTriples(s, c) {                    // every in-segment / out-segment pair that makes a U-turn over this median segment
    const found = [];
    if (!s.isDrivable || s.junctionId != null || s.fromNodeId == null || s.toNodeId == null || s.fromNodeId === s.toNodeId) return found;
    if (!(s.length > 0 && s.length < 16) || s.geometry.coordinates.length < 2) return found;
    const dirs = [];
    if (fwdOpen(s)) dirs.push([s.fromNodeId, s.toNodeId]);
    if (revOpen(s)) dirs.push([s.toNodeId, s.fromNodeId]);
    const lvl = x => x.elevationLevel ?? 0;
    for (const [n1, n2] of dirs) {
      const hB = bearingAway(s, n1);
      for (const a of others(c, s, n1)) {
        if (!a.isDrivable || !arrives(a, n1) || lvl(a) !== lvl(s) || a.geometry.coordinates.length < 2) continue;
        const t1 = norm180(hB - (bearingAway(a, n1) + 180));
        for (const k of others(c, s, n2)) {
          if (!k.isDrivable || k.id === a.id || !leaves(k, n2) || lvl(k) !== lvl(s) || k.geometry.coordinates.length < 2) continue;
          const t2 = norm180(bearingAway(k, n2) - hB);
          const sum = Math.abs(t1 + t2);
          if (t1 * t2 > 0 && sum >= 175 && sum <= 185) found.push({ aId: a.id, n1, n2, kId: k.id });
        }
      }
    }
    return found;
  }
  function medianUturn(s, c) { return medianTriples(s, c).length > 0; }
  function straightNode(s, c) {                     // node with exactly two identical segments: node adds nothing
    if (!s.isDrivable || s.junctionId != null) return false;
    return ends(s).some(n => {
      const here = at(c, n);
      if (n == null || here.length !== 2) return false;
      const t = here.find(x => x.id !== s.id);
      if (!t || !t.isDrivable || t.junctionId != null) return false;
      const sortSp = x => [x.fwdSpeedLimit, x.revSpeedLimit].join('/').split('/').sort().join('/');
      const sameFlow = (s.isTwoWay && t.isTwoWay) ||
        (!s.isTwoWay && !t.isTwoWay && ((arrives(s, n) && leaves(t, n)) || (leaves(s, n) && arrives(t, n))));
      return sameFlow && s.roadType === t.roadType && s.primaryStreetId === t.primaryStreetId &&
        s.lockRank === t.lockRank && (s.elevationLevel ?? 0) === (t.elevationLevel ?? 0) &&
        !s.hasRestrictions && !t.hasRestrictions && !s.hasClosures && !t.hasClosures &&
        sortSp(s) === sortSp(t) && [...s.alternateStreetIds].sort().join() === [...t.alternateStreetIds].sort().join();
    });
  }

  async function loadById(mod, argName, ids) {
    const map = new Map();
    if (mod && typeof mod.getAll === 'function') {
      try {
        (await mod.getAll()).forEach(x => map.set(x.id, x));
        ids = [...ids].filter(i => !map.has(i));        // getAll only returns what WME has cached: fetch the rest one by one
        if (!ids.length) return map;
      } catch (e) { warnOnce('getAll', e); }
    }
    const list = [...ids];
    for (let i = 0; i < list.length; i += 100) {
      await Promise.all(list.slice(i, i + 100).map(id => Promise.resolve().then(() => mod.getById({ [argName]: id }))
        .then(x => { if (x) map.set(id, x); }).catch(() => {})));
    }
    return map;
  }
  // ---- map problem types you can switch off (e.g. place-related ones that a rank 1 editor cannot act on)
  function mpKey(x) { return String(x == null ? 'unknown' : x).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase() || 'unknown'; }
  let mpShapeLogged = false;
  function mpKeyOf(m) {                              // the SDK only says problemType "DATA" for everything seen so far, so use any sub type it offers
    if (!mpShapeLogged) { mpShapeLogged = true; log.info(`map problem sample keys: ${Object.keys(m).join(',')} :: ${fmt(m).slice(0, 500)}`); }
    const st = m.subType ?? m.problemSubType ?? m.subtype ?? m.problemSubtype ?? m.reason ?? m.category;
    if (st == null) return mpKey(m.problemType);
    const named = typeof MP_TYPES !== 'undefined' && MP_TYPES[st];
    return named ? mpKey(named) : mpKey(`${m.problemType ?? ''} ${st}`);
  }
  const mpHide = k => state.mpHidden.includes(k);
  function mpSeenNote(k) { if (!(k in state.mpSeen)) { state.mpSeen[k] = 1; if (ui.mpTypes) renderMpTypes(); } }
  // Roads you deleted, split or merged but have not saved yet can stay in WME's data. They must not be checked,
  // and other roads must not be compared against them.
  const deletedIds = new Set();                    // as found by the latest segment read
  let delSeen = '', delTimed = false;
  async function isDeletedSeg(id) {
    const dm = sdk.DataModel;
    if (typeof dm.isDeleted !== 'function') return false;
    try { return (await dm.isDeleted({ dataModelName: 'segments', objectId: id })) === true; }
    catch (e) { return false; }                    // throws when WME does not hold the object at all: cannot tell
  }
  let noUnsaved = false;                           // with nothing unsaved there cannot be deleted-but-unsaved roads
  async function nothingUnsaved() {
    try { return !!sdk.Editing && typeof sdk.Editing.getUnsavedChangesCount === 'function' && (await sdk.Editing.getUnsavedChangesCount()) === 0; }
    catch (e) { return false; }
  }
  async function getSegments() {
    const [all, clean] = await Promise.all([sdk.DataModel.Segments.getAll(), nothingUnsaved()]);
    noUnsaved = clean;
    const t0 = Date.now(), dead = new Set();
    if (!clean) await pool(all, 64, async s => { if (await isDeletedSeg(s.id)) dead.add(s.id); });
    deletedIds.clear(); dead.forEach(id => deletedIds.add(id));
    if (!delTimed && !clean && all.length) { delTimed = true; log.info(`deleted-segment check: available=${typeof sdk.DataModel.isDeleted === 'function'} segments=${all.length} deleted=${dead.size} took=${Date.now() - t0}ms`); }
    const sig = [...dead].sort((a, b) => a - b).join(',');
    if (sig !== delSeen) { delSeen = sig; log.info(`deleted but unsaved segments ignored: ${dead.size}${dead.size ? ` (${sig.slice(0, 300)})` : ''}`); }
    return dead.size ? all.filter(s => !dead.has(s.id)) : all;
  }

  async function buildContext(all, cands = all) {      // cands: the segments that will be checked; names are looked up for those only
    const c = { seg: new Map(), nodes: new Map(), pairs: new Map(), streets: new Map(), cities: new Map(), states: new Map(), vs: new Map(), _grid: null };
    const streetIds = new Set();
    for (const s of all) {
      c.seg.set(s.id, s);
      for (const n of new Set(ends(s))) if (n != null) { if (!c.nodes.has(n)) c.nodes.set(n, []); c.nodes.get(n).push(s); }
      if (s.isDrivable && s.fromNodeId != null && s.toNodeId != null && s.fromNodeId !== s.toNodeId) {
        const k = pairKey(s); c.pairs.set(k, (c.pairs.get(k) || 0) + 1);
      }
    }
    for (const s of cands) {
      if (s.primaryStreetId != null) streetIds.add(s.primaryStreetId);
      (s.alternateStreetIds || []).forEach(i => streetIds.add(i));
    }
    const needNames = [...NAME_RULES].some(id => state.rules[id]);
    const needNodes = RULES.some(r => state.rules[r.id] && NEIGHBOUR_RULE(r));
    if (needNames) {                                 // only fetch what the ticked rules read
      c.streets = await loadById(sdk.DataModel.Streets, 'streetId', streetIds);
      const cityIds = new Set([...c.streets.values()].map(st => st.cityId).filter(i => i != null));
      c.cities = await loadById(sdk.DataModel.Cities, 'cityId', cityIds);
      if (state.rules.NO_STATE) try { (await sdk.DataModel.States.getAll()).forEach(x => c.states.set(x.id, x)); } catch (e) { warnOnce('states-getAll', e); }
      if (!cityShapeLogged && c.cities.size) { cityShapeLogged = true; const x = [...c.cities.values()][0]; log.info(`city sample keys: ${Object.keys(x).join(',')} stateId=${x.stateId}`); }
    }
    c.nodeRec = new Map(); c.nodeApi = false;       // WME's own node records list every segment on the node, loaded or not
    if (needNodes) try {
      const nodes = await sdk.DataModel.Nodes.getAll();
      nodes.forEach(n => c.nodeRec.set(n.id, n));
      c.nodeApi = nodes.length > 0 && nodes.some(n => Array.isArray(n.connectedSegmentIds));
      const absent = new Set();                      // listed on a node but not among the segments: drop the deleted ones
      nodes.forEach(n => (n.connectedSegmentIds || []).forEach(id => { if (!c.seg.has(id)) absent.add(id); }));
      const dead = new Set();
      if (!noUnsaved) await pool([...absent], 64, async id => { if (deletedIds.has(id) || await isDeletedSeg(id)) dead.add(id); });
      if (dead.size) nodes.forEach(n => { const ids = n.connectedSegmentIds || [];
        if (ids.some(id => dead.has(id))) c.nodeRec.set(n.id, { id: n.id, connectedSegmentIds: ids.filter(id => !dead.has(id)) }); });
      if (!c.nodeApi) warnOnce('nodes-shape', 'Nodes.getAll gave no connectedSegmentIds: neighbour checks run on loaded segments only');
    } catch (e) { warnOnce('nodes-getAll', e); }
    c.grid = () => { if (!c._grid) c._grid = buildGrid(all.filter(s => s.isDrivable)); return c._grid; };
    c.mp = new Map();                                // segmentId -> open Waze map problems located on / next to it
    if (state.loadMP && state.rules.MP_OPEN) {
      try {
        const mps = (await sdk.DataModel.MapProblems.getAll()).filter(m => m && m.isOpen !== false && m.geometry && m.geometry.coordinates);
        const types = {};
        let venuePts = [];
        try { venuePts = (await sdk.DataModel.Venues.getAll()).map(placeMid).filter(Boolean); } catch (e) { warnOnce('mp-venues', e); }
        let placeMps = 0;
        for (const m of mps) {
          types[String(m.problemType)] = (types[String(m.problemType)] || 0) + 1;
          const pp = m.geometry.coordinates;
          const onPlace = venuePts.some(v => Math.abs(v[0] - pp[0]) < 0.0001 && Math.abs(v[1] - pp[1]) < 0.0001 && distM({ lon: pp[0], lat: pp[1] }, v) < 6);
          if (onPlace) placeMps++;
          const mk = onPlace ? PLACE_MP : mpKeyOf(m); mpSeenNote(mk);
          if (mpHide(mk)) continue;                  // switched off in "Map problem types"
          const p = m.geometry.coordinates;
          const hits = [...near(c, p)].map(t => [distPointToLineM(p, t.geometry.coordinates), t]).filter(x => x[0] < 25).sort((a, b) => a[0] - b[0]).slice(0, 3);
          for (const [, t] of hits) { if (!c.mp.has(t.id)) c.mp.set(t.id, []); c.mp.get(t.id).push(m); }
        }
        const sig = JSON.stringify(types);
        if (sig !== state.mpSig) { state.mpSig = sig; log.info(`map problems loaded: open=${mps.length} onPlaces=${placeMps} byType=${sig} segmentsFlagged=${c.mp.size}`); }
      } catch (e) { warnOnce('map-problems', e); }
    }
    return c;
  }

  // ---------------------------------------------------------------- rules
  // { id, cat, sev, on, label, test(segment, ctx), slow?, async? }
  // Non-slow rules are always evaluated and cached, so toggling them re-renders instantly.
  // Slow rules (spatial / turn queries) are evaluated only while enabled.
  const CATS = [['info', 'Missing Info & Naming'], ['geometry', 'Geometry & Direction'], ['topology', 'Topology & Connectivity'],
    ['continuity', 'Type Continuity'], ['restrictions', 'Restrictions & Closures'], ['server', 'Waze Map Problems (reported by drivers)']];
  const RULES = [
    // --- Waze map problems (server side, point located; matched to segments within 25 m)
    { id: 'MP_OPEN', cat: 'server', sev: 'error', on: true, label: 'Open Waze map problem at this segment',
      test: (s, c) => (c.mp.get(s.id) || []).length > 0 },
    // --- Missing info & naming
    { id: 'NO_NAME', cat: 'info', sev: 'error', on: true, label: 'No address at all (no street, no city, no state)',
      test: (s, c) => NAMED_TYPES.has(s.roadType) && s.junctionId == null && !nameOf(s, c) && !cityOk(streetOf(s, c), c) },
    { id: 'NO_STREET_CITY', cat: 'info', sev: 'warning', on: false, label: 'No street and no city (only the state is set)',
      test: (s, c) => NAMED_TYPES.has(s.roadType) && s.junctionId == null && !nameOf(s, c) && !cityOk(streetOf(s, c), c) },
    { id: 'NO_STREET', cat: 'info', sev: 'warning', on: false, label: 'No street name (even if WME shows a city or state)',
      test: (s, c) => NAMED_TYPES.has(s.roadType) && s.junctionId == null && !nameOf(s, c) },
    { id: 'NO_STATE', cat: 'info', sev: 'warning', on: true, label: 'City has no state',
      test: (s, c) => NAMED_TYPES.has(s.roadType) && !!nameOf(s, c) && cityOk(streetOf(s, c), c) && stateMissing(streetOf(s, c), c) },
    { id: 'NO_CITY', cat: 'info', sev: 'warning', on: true, label: 'No city',
      test: (s, c) => NAMED_TYPES.has(s.roadType) && !!nameOf(s, c) && !cityOk(streetOf(s, c), c) },
    { id: 'LOWERCASE', cat: 'info', sev: 'note', on: true, label: 'Street name starts lowercase',
      test: (s, c) => /^\p{Ll}/u.test(nameOf(s, c)) },
    { id: 'ABBREV', cat: 'info', sev: 'note', on: false, label: 'Abbreviated name (pattern below)',
      test: (s, c) => { const re = abbrevRe(); return !!re && re.test(nameOf(s, c)); } },
    { id: 'EMPTY_ALT', cat: 'info', sev: 'warning', on: true, label: 'Empty alternate street',
      test: (s, c) => (s.alternateStreetIds || []).some(i => { const st = c.streets.get(i); return !st || st.isEmpty || !(st.name || '').trim(); }) },
    { id: 'NO_SPEED', cat: 'info', sev: 'info', on: true, label: 'No speed limit',
      test: s => s.isDrivable && SPEED_TYPES.has(s.roadType) && ((fwdOpen(s) && s.fwdSpeedLimit == null) || (revOpen(s) && s.revSpeedLimit == null)) },
    { id: 'NO_HN', cat: 'info', sev: 'note', on: false, label: 'No house numbers',
      test: s => (s.roadType === 1 || s.roadType === 2) && !s.hasHouseNumbers },
    // --- Geometry & direction
    { id: 'UNKNOWN_DIR', cat: 'geometry', sev: 'error', on: true, label: 'Direction unknown (not routable)',
      test: s => s.isDrivable && !s.allowNoDirection && !s.isTwoWay && !s.isAtoB && !s.isBtoA },
    { id: 'SHORT', cat: 'geometry', sev: 'warning', on: true, label: 'Shorter than 5 m (not a dead end)',
      test: (s, c) => s.isDrivable && s.junctionId == null && s.length < 5 && at(c, s.fromNodeId).length > 1 && at(c, s.toNodeId).length > 1 },
    { id: 'MEDIAN_UTURN', cat: 'geometry', sev: 'warning', on: true, label: 'Median U-turn too short: one median segment under 16 m',
      test: medianUturn },
    { id: 'TWOWAY_FWY', cat: 'geometry', sev: 'error', on: true, label: 'Two-way Freeway / Ramp',
      test: s => s.isTwoWay && (s.roadType === 3 || s.roadType === 4) },
    { id: 'ELEV_FWY', cat: 'geometry', sev: 'note', on: true, label: 'Freeway not at ground level',
      test: s => s.roadType === 3 && s.elevationLevel != null && s.elevationLevel !== 0 },
    { id: 'CITY_RAIL_FWY', cat: 'geometry', sev: 'warning', on: true, label: 'City set on Railroad / Freeway',
      test: (s, c) => (s.roadType === 18 || s.roadType === 3) && cityOk(streetOf(s, c), c) },
    { id: 'NAME_ROUNDABOUT', cat: 'geometry', sev: 'warning', on: true, label: 'Street name on roundabout',
      test: (s, c) => s.junctionId != null && !!nameOf(s, c) },
    // --- Topology & connectivity
    { id: 'LOCKED_ABOVE_RANK', cat: 'info', sev: 'note', on: false, label: 'Segment locked above your rank (read-only)',
      test: () => false, // Placeholder, real check is done in evaluate
      async: true },
    { id: 'LOOP_SELF', cat: 'topology', sev: 'error', on: true, label: 'Loop: one segment joins itself (A to B, B back to A). Split it so the loop has 3+ segments',
      test: s => s.fromNodeId != null && s.toNodeId != null && s.fromNodeId === s.toNodeId },
    { id: 'LOOP', cat: 'topology', sev: 'warning', on: true, label: 'Loop: 2 segments share both end nodes (A and B of one = A and B of the other). Add a junction node',
      test: (s, c) => s.fromNodeId != null && s.toNodeId != null && s.fromNodeId !== s.toNodeId && s.isDrivable && (c.pairs.get(pairKey(s)) || 0) > 1 },
    { id: 'BDP', cat: 'topology', sev: 'warning', on: true, async: true,
      label: 'Big Detour Prevention: off-and-on detour beside a direct highway route (penalised by Waze)',
      test: () => false },
    { id: 'BC_NOT_STRAIGHT', cat: 'continuity', sev: 'warning', on: true, async: true,
      label: 'Best continuation is not the straightest road at this split (name/type match picks the angled branch)', test: () => false },
    { id: 'BC_TIE', cat: 'continuity', sev: 'note', on: true, async: true,
      label: 'Best continuation tie at a split: 2+ branches match the incoming road equally, so both get a Keep instruction', test: () => false },
    { id: 'UNCONNECTED', cat: 'topology', sev: 'error', on: true, label: 'Not connected to any other segment',
      test: (s, c) => s.isDrivable && degree(c, s.fromNodeId) <= 1 && degree(c, s.toNodeId) <= 1 },
    { id: 'SOFT_TURNS', cat: 'topology', sev: 'topology', on: true, label: 'Unverified (soft) turns',
      test: (s, c) => s.isDrivable &&                // only where a turn exists: the far node must have another drivable segment to leave by
        ((fwdOpen(s) && !s.areFwdTurnsVerified && others(c, s, s.toNodeId).some(t => t.isDrivable && leaves(t, s.toNodeId))) ||
         (revOpen(s) && !s.areRevTurnsVerified && others(c, s, s.fromNodeId).some(t => t.isDrivable && leaves(t, s.fromNodeId)))) },
    { id: 'ONEWAY_TRAP', cat: 'topology', sev: 'warning', on: true, label: 'One-way leads nowhere (no exit)',
      test: (s, c) => s.isDrivable && !s.isTwoWay && ((s.isAtoB && !others(c, s, s.toNodeId).some(t => t.isDrivable && leaves(t, s.toNodeId))) ||
        (s.isBtoA && !others(c, s, s.fromNodeId).some(t => t.isDrivable && leaves(t, s.fromNodeId)))) },
    { id: 'ONEWAY_NOENTRY', cat: 'topology', sev: 'warning', on: true, label: 'One-way cannot be entered',
      test: (s, c) => s.isDrivable && !s.isTwoWay && ((s.isAtoB && !others(c, s, s.fromNodeId).some(t => t.isDrivable && arrives(t, s.fromNodeId))) ||
        (s.isBtoA && !others(c, s, s.toNodeId).some(t => t.isDrivable && arrives(t, s.toNodeId)))) },
    { id: 'UNNEEDED_NODE', cat: 'topology', sev: 'topology', on: true, label: 'Unneeded node: 2 identical segments, remove 1 node',
      test: straightNode },
    { id: 'NEAR_MISS', cat: 'topology', sev: 'error', on: false, slow: true, label: 'Loose end close to another road (distance in panel)',
      test: nearMiss },
    { id: 'OVERLAP', cat: 'topology', sev: 'warning', on: false, slow: true, label: 'Overlapping segments (same elevation)',
      test: overlap },
    { id: 'ZERO_LEN', cat: 'geometry', sev: 'error', on: true, label: 'Zero-length segment (under 1 m)', test: (s) => zeroLen(s) },
    { id: 'STUCK_VERTEX', cat: 'geometry', sev: 'warning', on: true, label: 'Stuck vertex: a geometry point sits on the end node', test: (s) => stuckVertex(s) },
    { id: 'SHARP_ANGLE', cat: 'geometry', sev: 'warning', on: false, label: 'Sharp geometry angle (under 90 degrees inside one segment)', test: (s) => sharpAngle(s) },
    { id: 'DUP_SEG', cat: 'topology', sev: 'error', on: true, slow: true, label: 'Duplicate segment: same nodes and same line, one hides the other', test: dupSeg },
    { id: 'OVERLAP_ALONG', cat: 'topology', sev: 'warning', on: true, slow: true, label: 'Lies on top of another road (the road underneath is hidden)', test: alongOther },
    { id: 'COINCIDENT_ENDS', cat: 'topology', sev: 'error', on: true, slow: true, label: 'Ends exactly on another road\'s end but not connected (missing junction)', test: coincidentEnds },
    { id: 'CROSS_NO_JUNCTION', cat: 'topology', sev: 'warning', on: true, slow: true, label: 'Crosses another road at the same level without a junction', test: crossNoJunction },
    { id: 'UTURN_DEAD_END', cat: 'topology', sev: 'topology', on: false, slow: true, async: true, label: 'U-turn enabled at dead end',
      test: () => false },
    // --- Type continuity (heuristics on road class)
    { id: 'JUMP', cat: 'continuity', sev: 'topology', on: true, label: 'Abrupt jump: Street > Highway > Street',
      test: (s, c) => {
        if (clsOf(s) < 3 || s.roadType === 3) return false;
        const sides = ends(s).map(n => others(c, s, n).filter(t => t.isDrivable && t.roadType !== 4));
        return sides.every(side => side.length > 0 && side.every(t => clsOf(t) > 0 && clsOf(t) <= 2));
      } },
    { id: 'FWY_TO_STREET', cat: 'continuity', sev: 'topology', on: true, label: 'Freeway meets Street without ramp',
      test: (s, c) => s.roadType === 3 && ends(s).some(n => others(c, s, n).some(t => t.roadType === 1 || t.roadType === 2)) },
    { id: 'RBT_TYPE', cat: 'continuity', sev: 'topology', on: true, label: 'Roundabout type lower than connected roads',
      test: (s, c) => {
        if (s.junctionId == null || !clsOf(s) || s.roadType === 3) return false;
        const ent = ends(s).flatMap(n => others(c, s, n)).filter(t => t.isDrivable && t.junctionId !== s.junctionId && clsOf(t) > 0 && t.roadType !== 3);
        return ent.length > 0 && clsOf(s) < Math.max(...ent.map(clsOf));
      } },
    { id: 'RAMP_SAME', cat: 'continuity', sev: 'topology', on: true, label: 'Ramp joins two roads of the same type',
      test: (s, c) => {
        if (s.roadType !== 4 || s.hasSeparator) return false;
        const types = n => new Set(others(c, s, n).filter(t => t.isDrivable && t.roadType !== 4).map(t => t.roadType));
        const [a, b] = ends(s).map(types);
        return a.size === 1 && b.size === 1 && [...a][0] === [...b][0];
      } },
    // --- Restrictions & closures
    { id: 'EXPIRED_RESTR', cat: 'restrictions', sev: 'warning', on: true, label: 'Expired restriction',
      test: s => s.hasRestrictions && (s.restrictions || []).some(r => r && r.isExpired === true) },   // SDK: SegmentRestriction.isExpired
    { id: 'HAS_RESTR', cat: 'restrictions', sev: 'info', on: false, label: 'Has restrictions',
      test: s => s.hasRestrictions },
    { id: 'HAS_CLOSURE', cat: 'restrictions', sev: 'info', on: false, label: 'Has closures',
      test: s => s.hasClosures },
    { id: 'ACTIVE_CLOSURE', cat: 'restrictions', sev: 'error', on: true, label: 'Segment has an active closure',
      test: s => s.hasClosures && s.isDrivable },
    { id: 'CLOSED_NAME', cat: 'restrictions', sev: 'warning', on: true, label: 'Name contains "(closed)"',
      test: (s, c) => /\(closed\)/i.test(nameOf(s, c)) },
  ];
  const RULE_BY_ID = Object.fromEntries(RULES.map(r => [r.id, r]));
  RULES.forEach(r => { state.rules[r.id] = r.on; });

  // ---------------------------------------------------------------- place rules
  // test(venue, x): x = { addr, dupLink, dupNear }. Address rules are skipped when the address could not be read.
  const placeMid = v => {
    const g = v.geometry;
    if (!g) return null;
    if (g.type === 'Point') return g.coordinates;
    const ring = g.type === 'Polygon' ? g.coordinates[0] : null;
    if (!ring || !ring.length) return null;
    const b = bboxOfCoords(ring);
    return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
  };
  const normName = n => String(n || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const isParking = v => (v.categories || []).some(c => /PARKING/i.test(String(c)));
  const plain = v => !v.isResidential && !isParking(v);
  const imgTime = im => { const d = im && (im.creationDate ?? im.date); if (d == null) return NaN; return typeof d === 'number' ? (d < 1e12 ? d * 1000 : d) : Date.parse(d); };
  const HN = x => String(x.addr.houseNumber == null ? '' : x.addr.houseNumber);
  const addrName = o => (o && o.name ? String(o.name).trim() : '');
  const PRULES = [
    { id: 'P_NO_NAME', sev: 'warning', on: true, label: 'Place has no name', test: v => plain(v) && !(v.name || '').trim() },
    { id: 'P_NAME_SPACE', sev: 'note', on: true, label: 'Name has extra spaces', test: v => /^\s|\s$|\s{2,}/.test(v.name || '') },
    { id: 'P_NAME_CAPS', sev: 'note', on: true, label: 'Name is ALL CAPS', test: v => { const L = (v.name || '').replace(/[^\p{L}]/gu, ''); return L.length > 3 && L === L.toUpperCase() && L !== L.toLowerCase(); } },
    { id: 'P_NAME_LOWER', sev: 'note', on: true, label: 'Name starts lowercase', test: v => /^\p{Ll}/u.test((v.name || '').trim()) },
    { id: 'P_NO_CAT', sev: 'warning', on: true, label: 'No category', test: v => !(v.categories || []).length },
    { id: 'P_NO_STREET', sev: 'warning', on: true, needAddr: true, label: 'Address: no street', test: (v, x) => !addrName(x.addr.street) },
    { id: 'P_NO_CITY', sev: 'warning', on: true, needAddr: true, label: 'Address: no city', test: (v, x) => !addrName(x.addr.city) },
    { id: 'P_NO_STATE', sev: 'warning', on: true, needAddr: true, label: 'Address: no state', test: (v, x) => !addrName(x.addr.state) },
    { id: 'P_NO_HN', sev: 'note', on: false, needAddr: true, label: 'Address: no house number', test: (v, x) => !String(x.addr.houseNumber || '').trim() },
    { id: 'P_HN_SPACE', sev: 'warning', on: true, needAddr: true, label: 'House number has a space (e.g. "12 A"; use 12A or 12-1)', test: (v, x) => /\s/.test(HN(x)) },
    { id: 'P_HN_WORDS', sev: 'warning', on: true, needAddr: true, label: 'House number holds a street/area/building name (only the number belongs here)',
      test: (v, x) => { const t = HN(x); return !!t && (/(jalan|jln|lorong|lrg|taman|tmn|kampung|persiaran|lebuh|\blot\b|\bno\b\.?)/i.test(t) || /[A-Za-z]{4,}/.test(t.replace(/bis/ig, ''))); } },
    { id: 'P_HN_PLACEHOLDER', sev: 'note', on: true, needAddr: true, label: 'House number looks like a placeholder or phone number (leave blank if unknown)',
      test: (v, x) => { const t = HN(x).trim(); return !!t && (/^(0+|[-_.?*]+|n\/?a|none|null|unknown|nil)$/i.test(t) || t.replace(/\D/g, '').length >= 8); } },
    { id: 'P_HN_CASE', sev: 'note', on: true, needAddr: true, label: 'House number has lowercase letters (community standard: uppercase, e.g. 123A)', test: (v, x) => /[a-z]/.test(HN(x)) },
    { id: 'P_HN_DASHLETTER', sev: 'note', on: true, needAddr: true, label: 'Sub-letter written with a hyphen (123-A; use 123A)', test: (v, x) => /^\d+-[A-Za-z]$/.test(HN(x).trim()) },
    { id: 'P_HN_FORMAT', sev: 'warning', on: true, needAddr: true, label: 'House number has odd symbols or a stray - / at the start or end',
      test: (v, x) => { const t = HN(x); return !!t && /[#@*;:,.()]|^[-\/]|[-\/]$|\/\/|--/.test(t.trim()); } },
    { id: 'P_CITY_AREA', sev: 'warning', on: true, needAddr: true, label: 'City field looks like a Taman / Kampung / Zone (use the official city or council name)',
      test: (v, x) => /\b(taman|tmn|kampung|kg|zon|zone)\b/i.test(addrName(x.addr.city)) },
    { id: 'P_NAME_ADDRESS', sev: 'warning', on: true, label: 'Name has an address, phone or website in it (name only, no details)',
      test: v => { const n = v.name || ''; return /(https?:\/\/|www\.|\.com\b|\.my\b|\.net\b)/i.test(n) || /\d{2,3}[-\s]?\d{3,4}[-\s]?\d{4}/.test(n) || /\b(jalan|jln|lorong|lrg)\b.*\d|\bno\.?\s*\d/i.test(n); } },
    { id: 'P_SCHOOL_PREFIX', sev: 'note', on: true, label: 'School name should use the short prefix (SK, SMK, SJK (C)...) (MY)',
      test: v => (v.categories || []).some(c => /^SCHOOL$/i.test(String(c))) && /^sekolah\s+(kebangsaan|menengah|rendah|jenis)/i.test((v.name || '').trim()) },
    { id: 'P_SCHOOL_NO_ALT', sev: 'note', on: true, label: 'School has no alternate name (put the full spelled-out name there) (MY)',
      test: v => (v.categories || []).some(c => /^SCHOOL$/i.test(String(c))) && /^(SK|SR|SJK|SRA|SMK|SM|SBP|SBPI|MRSM)\b/i.test((v.name || '').trim()) && !(v.aliases || []).length },
    { id: 'P_STREET_AREA', sev: 'warning', on: true, needAddr: true, label: 'Street field has Taman / Kampung / Seksyen, a number or the city name (street name only) (MY)',
      test: (v, x) => { const st = addrName(x.addr.street), c = addrName(x.addr.city).toLowerCase(); return !!st && (/\b(taman|tmn|kampung|kg|seksyen|section)\b/i.test(st) || /^\d/.test(st) || (c.length > 3 && st.toLowerCase().includes(c))); } },
    { id: 'P_PHONE_MY', sev: 'note', on: true, label: 'Phone not in WazeMY format, e.g. 012-345 6789 or 03-1234 5678 (one number, no +60) (MY)',
      test: v => plain(v) && !!(v.phone || '').trim() && !/^(0\d{1,2}-\d{3,4} \d{3,4}|1-\d{3}-\d{2}-\d{4})$/.test(v.phone.trim()) },
    { id: 'P_URL_FORMAT', sev: 'note', on: true, label: 'Website has http(s):// or tracking parameters (use www.example.com)',
      test: v => plain(v) && /^https?:\/\/|[?&](utm_|fbclid|gclid)/i.test((v.url || '').trim()) },
    { id: 'G_CLOSED_LINKED', sev: 'error', on: true, label: 'Google says this place is permanently closed, and it is linked to a Waze place (WME data)', test: () => false },
    { id: 'G_TEMP_LINKED', sev: 'warning', on: true, label: 'Google says this place is temporarily closed, and it is linked to a Waze place (WME data)', test: () => false },
    { id: 'G_NOT_IN_WAZE', sev: 'note', on: false, label: 'Google place shown by WME with no Waze place linked yet (check it, add it if it is real)', test: () => false },
    { id: 'P_NO_EXT', sev: 'note', on: true, label: 'Not linked to a Google place (check it exists)', test: v => plain(v) && !(v.externalProviderIds || []).length },
    { id: 'P_DUP_LINK', sev: 'warning', on: true, label: 'Same Google place linked to 2+ places', test: (v, x) => x.dupLink.has(v.id) },
    { id: 'P_DUP_NEAR', sev: 'warning', on: true, label: 'Same name within 30 m', test: (v, x) => x.dupNear.has(v.id) },
    { id: 'P_PUR', sev: 'warning', on: true, label: 'Pending update request / not yet approved', test: v => v.approved === false || (v.venueUpdateRequests || []).length > 0 },
    { id: 'P_NO_CONTACT', sev: 'note', on: false, label: 'No phone and no website', test: v => plain(v) && !(v.phone || '').trim() && !(v.url || '').trim() },
    { id: 'P_NO_HOURS', sev: 'note', on: false, label: 'No opening hours', test: v => plain(v) && !(v.openingHours || []).length },
    { id: 'P_OLD_IMAGE', sev: 'note', on: false, label: 'No photo, or newest photo is old (years in panel)',
      test: v => { if (!plain(v)) return false; const t = (v.images || []).map(imgTime).filter(Number.isFinite); return !t.length || Date.now() - Math.max(...t) > state.staleYears * 365 * 864e5; } },
  ];
  const PRULE_BY_ID = Object.fromEntries(PRULES.map(r => [r.id, r]));
  PRULES.forEach(r => { state.pRules[r.id] = r.on; });

  // ---- custom place checks: you pick a field, a test (regex / empty) and a severity; saved in this browser
  const PCUSTOM_KEY = 'wme-segment-validator:place-custom:v1';
  const CFIELDS = [['name', 'Name'], ['aliases', 'Alternate names'], ['houseNumber', 'House number'], ['street', 'Street'], ['city', 'City'], ['state', 'State'],
    ['full', 'Full address (street, number, city, state)'], ['phone', 'Phone'], ['url', 'Website'], ['categories', 'Categories'], ['description', 'Description']];
  const COPS = [['matches', 'matches the pattern (flag it)'], ['nomatch', 'has a value that does NOT match (wrong format)'], ['empty', 'is empty'], ['notempty', 'is not empty']];
  const CPRESETS = [
    ['', 'Presets...'],
    ['House number is not like 12, 12A, 12-14, 1/4A', 'houseNumber', 'nomatch', '^[A-Za-z]?\\d+[A-Za-z]?([-/][A-Za-z]?\\d+[A-Za-z]?)*$', 'warning'],
    ['Phone not in a normal format', 'phone', 'nomatch', '^\\+?[\\d\\s()-]{7,18}$', 'note'],
    ['Website does not start with http', 'url', 'nomatch', '^https?://', 'note'],
    ['Name ends with punctuation', 'name', 'matches', '[.,;:\\-/]\\s*$', 'note'],
    ['Name contains a phone number', 'name', 'matches', '\\d{8,}', 'warning'],
    ['Name says closed / permanently', 'name', 'matches', 'closed|permanent|tutup', 'warning'],
    ['Name has two spaces or odd symbols', 'name', 'matches', '\\s{2,}|[_*#@|~^<>]', 'note'],
    ['Street name has no letters', 'street', 'matches', '^[^A-Za-z\\u00C0-\\uFFFF]+$', 'warning'],
  ];
  const ADDR_FIELDS = new Set(['houseNumber', 'street', 'city', 'state', 'full']);
  function cfieldValue(v, x, f) {
    const a = (x && x.addr) || {};
    switch (f) {
      case 'name': return v.name || '';
      case 'aliases': return (v.aliases || []).join(' | ');
      case 'houseNumber': return a.houseNumber == null ? '' : String(a.houseNumber);
      case 'street': return addrName(a.street);
      case 'city': return addrName(a.city);
      case 'state': return addrName(a.state);
      case 'full': return [addrName(a.street), a.houseNumber == null ? '' : String(a.houseNumber), addrName(a.city), addrName(a.state)].filter(Boolean).join(', ');
      case 'phone': return v.phone || '';
      case 'url': return v.url || '';
      case 'categories': return (v.categories || []).join(', ');
      case 'description': return v.description || '';
      default: return '';
    }
  }
  function compileCustom(c) {                      // returns a rule object, throws when the regex is bad
    const needsRe = c.op === 'matches' || c.op === 'nomatch';
    const re = needsRe ? new RegExp(c.pattern, c.caseSensitive ? '' : 'i') : null;
    return {
      id: c.id, custom: true, sev: c.sev, on: true, label: c.label, needAddr: ADDR_FIELDS.has(c.field),
      test: (v, x) => {
        const val = String(cfieldValue(v, x, c.field)).trim();
        switch (c.op) {
          case 'matches': return !!val && re.test(val);
          case 'nomatch': return !!val && !re.test(val);
          case 'empty': return !val && plain(v);
          case 'notempty': return !!val;
          default: return false;
        }
      },
    };
  }
  let customRules = [];
  function rebuildCustom() {
    for (const id of Object.keys(PRULE_BY_ID)) if (id.startsWith('C_')) delete PRULE_BY_ID[id];
    customRules = [];
    for (const c of state.pCustom) {
      try { const r = compileCustom(c); customRules.push(r); PRULE_BY_ID[r.id] = r; if (typeof state.pRules[r.id] !== 'boolean') state.pRules[r.id] = c.on !== false; }
      catch (e) { warnOnce('custom-' + c.id, e); }
    }
  }
  const allPRules = () => [...PRULES, ...customRules];

  // ------------------------------------------------ remembered settings (per browser, localStorage)
  const SETTINGS_KEY = 'wme-segment-validator:settings:v1';
  const POLY_KEY = 'wme-segment-validator:polygons:v1';
  const RESULTS_KEY = 'wme-segment-validator:results:v1';
  const PTAGS_KEY = 'wme-segment-validator:place-tags:v1';   // places you marked checked / closed / moved   // swept sections + issues found, kept across reloads
  const PERSIST = ['enabled', 'autoMove', 'highlightOnly', 'autoSave', 'accumulate', 'loadMP', 'limitToViewport', 'alsoView', 'showGap', 'scanWhole', 'autoNext', 'autoNextSweep', 'abbrevPattern',
    'editFocus', 'extraWidth', 'hlStyle', 'hlPattern', 'lineWidth', 'showEditable', 'hlAbove', 'colError', 'colWarning', 'colNote', 'colCurrent', 'nearMissM', 'layerOpacity', 'filterSevs', 'filterRules', 'sortBy', 'hideVisited', 'zoomTo', 'selectOnJump', 'exportSwept', 'deferGoogle', 'sweepZoom', 'bgEnabled', 'showSections', 'skipDone', 'placesOn', 'uiTab', 'pHideChecked', 'pSev', 'pRuleF', 'pMark', 'pSort', 'staleYears', 'mpHidden', 'verbose', 'editBox', 'theme', 'darkFrom', 'darkTo'];
  let savedAreaKey = 'viewport';
  const kv = {
    get(k) { try { const t = localStorage.getItem(k); return t ? JSON.parse(t) : null; } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { warnOnce('settings-save', e); return false; } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } },
  };
  const clampHour = (v, dflt) => (Number.isFinite(Number(v)) ? Math.min(23, Math.max(0, Math.round(Number(v)))) : dflt);
  function loadSettings() {
    const sv = kv.get(SETTINGS_KEY);
    if (sv && typeof sv === 'object') {
      for (const k of PERSIST) if (k in sv && typeof sv[k] === typeof state[k]) state[k] = sv[k];
      if (!('hlStyle' in sv) && sv.outlineOnly === false) state.hlStyle = 'filled';   // choice made in 0.28.6
      state.mpHidden = Array.isArray(state.mpHidden) ? state.mpHidden.filter(x => typeof x === 'string') : [];
      if (sv.rules && typeof sv.rules === 'object') for (const id of Object.keys(state.rules)) if (typeof sv.rules[id] === 'boolean') state.rules[id] = sv.rules[id];
      const cu = kv.get(PCUSTOM_KEY);
      if (Array.isArray(cu)) state.pCustom = cu.filter(c => c && typeof c.id === 'string' && c.id.startsWith('C_') && typeof c.label === 'string' && typeof c.pattern === 'string' && CFIELDS.some(f => f[0] === c.field) && COPS.some(o => o[0] === c.op));
      rebuildCustom();
      if (sv.pRules && typeof sv.pRules === 'object') for (const id of Object.keys(state.pRules)) if (typeof sv.pRules[id] === 'boolean') state.pRules[id] = sv.pRules[id];
      if (sv.collapsed && typeof sv.collapsed === 'object') state.collapsed = sv.collapsed;
      if (sv.open && typeof sv.open === 'object') state.open = sv.open;
      if (typeof sv.areaKey === 'string') savedAreaKey = sv.areaKey;
      if (sv.cap && typeof sv.cap === 'object') { cap.on = !!sv.cap.on; cap.verbose = !!sv.cap.verbose; }
    }
    rebuildCustom();
    if (!['all', 'error', 'warning', 'note'].includes(state.pSev)) state.pSev = 'all';
    if (!['all', 'unmarked', 'checked', 'closed', 'moved'].includes(state.pMark)) state.pMark = 'all';
    if (!['sev', 'name', 'issues'].includes(state.pSort)) state.pSort = 'sev';
    if (state.pHideChecked && state.pMark === 'all') state.pMark = 'unmarked';
    state.pHideChecked = false;
    if (state.pRuleF !== 'all' && !PRULE_BY_ID[state.pRuleF]) state.pRuleF = 'all';
    if (sv && !('filterSevs' in sv) && sv.filterSev && sv.filterSev !== 'all') state.filterSevs = [sv.filterSev];     // single choice saved by 0.29.x
    if (sv && !('filterRules' in sv) && sv.filterRule && sv.filterRule !== 'all') state.filterRules = [sv.filterRule];
    state.filterSevs = (Array.isArray(state.filterSevs) ? state.filterSevs : []).filter(k => ['error', 'warning', 'note'].includes(k));
    state.filterRules = (Array.isArray(state.filterRules) ? state.filterRules : []).filter(id => RULE_BY_ID[id]);
    if (!['severity', 'distance', 'id'].includes(state.sortBy)) state.sortBy = 'severity';
    if (!['roads', 'places'].includes(state.uiTab)) state.uiTab = 'roads';
    state.staleYears = Math.min(30, Math.max(1, Number(state.staleYears) || 3));
    const pt = kv.get(PTAGS_KEY); if (pt && typeof pt === 'object') state.placeTags = pt;
    state.zoomTo = Math.min(30, Math.max(1, Number(state.zoomTo) || 17));
    if (!['auto', 'time', 'day', 'dark'].includes(state.theme)) state.theme = 'auto';
    state.darkFrom = clampHour(state.darkFrom, 19);
    state.darkTo = clampHour(state.darkTo, 7);
    state.sweepZoom = Math.min(17, Math.max(12, Number(state.sweepZoom) || 14));
    state.layerOpacity = Math.min(1, Math.max(0.2, Number(state.layerOpacity) || 1));
    state.nearMissM = Math.min(30, Math.max(1, Number(state.nearMissM) || 5));
    state.extraWidth = Math.min(20, Math.max(0, Number(state.extraWidth) || 0));
    state.lineWidth = Math.min(8, Math.max(1, Number(state.lineWidth) || LOOK_DEFAULTS.lineWidth));
    if (!['outline', 'filled', 'none'].includes(state.hlStyle)) state.hlStyle = LOOK_DEFAULTS.hlStyle;
    if (!['solid', 'dash', 'dot'].includes(state.hlPattern)) state.hlPattern = LOOK_DEFAULTS.hlPattern;
    for (const k of ['colError', 'colWarning', 'colNote', 'colCurrent']) if (!/^#[0-9a-f]{6}$/i.test(state[k])) state[k] = LOOK_DEFAULTS[k];
    applyColours();
    const polys = kv.get(POLY_KEY);
    const savedRes = kv.get(RESULTS_KEY);
    if (Array.isArray(polys)) polys.forEach(pl => { try { if (pl && pl.geometry && pl.geometry.coordinates) state.polygons.push(mkArea(pl.geometry, String(pl.name || 'Polygon'))); } catch (e) { /* skip bad entry */ } });
    if (savedRes && typeof savedRes === 'object') {                  // swept marks and issue list from the last session
      const done = new Set(Array.isArray(savedRes.done) ? savedRes.done : []);
      state.polygons.forEach(a => { a.done = done.has(a.name); });
      if (Array.isArray(savedRes.store)) savedRes.store.forEach(e => { if (e && e.id != null && e.geometry && Array.isArray(e.hits) && e.mid) state.store.set(e.id, e); });
      if (Array.isArray(savedRes.seen)) savedRes.seen.forEach(id => { if (state.store.has(id)) state.visited.add(id); });
      state.restored = { done: done.size, issues: state.store.size, partial: !!savedRes.marksOnly };
    }
  }
  function persistNow() {
    const key = String(state.areaKey);
    const out = { v: 1, rules: state.rules, pRules: state.pRules, collapsed: state.collapsed, open: state.open, cap: { on: cap.on, verbose: cap.verbose },
      areaKey: state.areasReady ? (key.startsWith('custom') && !state.polygons.length ? 'viewport' : key) : savedAreaKey };
    for (const k of PERSIST) out[k] = state[k];
    kv.set(SETTINGS_KEY, out);
  }
  let persistTimer = 0;
  const persistSoon = () => { clearTimeout(persistTimer); persistTimer = setTimeout(persistNow, 300); };
  function persistPolygons() {
    const data = state.polygons.map(a => ({ name: a.name, geometry: a.geometry }));
    if (JSON.stringify(data).length > 3e6) return log.warn('imported polygons are too big to remember; import them again next time');
    if (data.length) kv.set(POLY_KEY, data); else kv.del(POLY_KEY);
  }
  function saveResults() {                          // swept sections (imported ones) + the issues found so far
    const done = state.polygons.filter(a => a.done).map(a => a.name);
    const seen = [...state.visited].filter(id => state.store.has(id));
    let data = { v: 1, done, seen, store: [...state.store.values()].map(e => ({ id: e.id, geometry: e.geometry, mid: e.mid, rt: e.rt, nd: e.nd, vs: e.vs, imp: e.imp, hits: e.hits })) };
    let txt = JSON.stringify(data);
    if (txt.length > 3.5e6) {                       // would not fit in browser storage: keep the marks, drop the issues, and say so
      data = { v: 1, done, store: [], marksOnly: true };
      txt = JSON.stringify(data);
      setStatus('Too many issues to remember after a reload: the swept marks are saved, the issue list is not. Export CSV now.');
      log.warn('results too big for browser storage: saved swept marks only');
    }
    if (!kv.set(RESULTS_KEY, data)) setStatus('Browser storage is full: results are not remembered. Export CSV now.');
  }
  let saveTimer = 0;
  const saveResultsSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveResults, 800); };
  const rememberOpen = (d, key, dflt) => {
    d.open = key in state.open ? !!state.open[key] : dflt;
    d.addEventListener('toggle', () => { state.open[key] = d.open; persistSoon(); });
    return d;
  };
  loadSettings();
  function abbrevRe() { try { return state.abbrevPattern ? new RegExp(state.abbrevPattern) : null; } catch (e) { warnOnce('abbrev-regex', e); return null; } }
  const worst = ids => ids.reduce((a, id) => (RANK[TIER[RULE_BY_ID[id].sev]] > RANK[a] ? TIER[RULE_BY_ID[id].sev] : a), 'note');

  const degree = (c, n) => {                        // segments on a node: loaded ones plus those WME's node record lists
    const rec = n != null && c.nodeRec && c.nodeRec.get(n);
    return new Set([...at(c, n).map(t => t.id), ...((rec && rec.connectedSegmentIds) || [])]).size;
  };
  const NAME_RULES = new Set(['NO_NAME', 'NO_STREET_CITY', 'NO_STREET', 'NO_CITY', 'NO_STATE', 'LOWERCASE', 'ABBREV', 'EMPTY_ALT', 'NAME_ROUNDABOUT', 'CLOSED_NAME', 'CITY_RAIL_FWY']);
  const NEIGHBOUR_RULE = r => (r.cat === 'topology' && r.id !== 'LOOP' && r.id !== 'LOOP_SELF') || r.cat === 'continuity' || r.id === 'MEDIAN_UTURN';
  function neighboursLoaded(s, c) {                 // every segment on both end nodes is in the data model
    if (!c.nodeApi) return true;
    for (const n of new Set(ends(s))) {
      if (n == null) continue;
      const rec = c.nodeRec.get(n);
      if (!rec) return false;
      if (Array.isArray(rec.connectedSegmentIds) && rec.connectedSegmentIds.some(id => !c.seg.has(id))) return false;
    }
    return true;
  }
  function namesKnown(s, c) {                       // street, alternate streets and cities are all resolved
    const ids = [s.primaryStreetId, ...(s.alternateStreetIds || [])].filter(i => i != null);
    return ids.every(i => { const st = c.streets.get(i); return st && (st.cityId == null || c.cities.has(st.cityId)); });
  }
  let mdLogged = false;
  async function evaluate(cands, ctx) {
    const rules = RULES.filter(r => !r.async && state.rules[r.id]);      // unticked rules are not evaluated at all
    const out = new Map();
    out.unknown = new Map();                       // segmentId -> what could not be verified this time (data not loaded)
    out.ctx = ctx;
    let skipNb = 0, skipNm = 0;
    if (!mdLogged && cands.length) { mdLogged = true; log.info(`segment sample: id=${cands[0].id} modificationData=${fmt(cands[0].modificationData)} keys=${Object.keys(cands[0]).join(',')}`); }
    for (const s of cands) {
      const hits = [];
      const full = neighboursLoaded(s, ctx), named = namesKnown(s, ctx);
      if (!full) skipNb++;
      if (!named) { skipNm++; if (nameSkips++ < 3) log.info(`names not resolved for #${s.id}: primaryStreetId=${s.primaryStreetId} alt=${(s.alternateStreetIds || []).join(',')} roadType=${s.roadType}`); }
      if (!full || !named) out.unknown.set(s.id, { nb: !full, nm: !named, connected: ends(s).some(n => degree(ctx, n) > 1) });
      for (const r of rules) {
        if (!full && NEIGHBOUR_RULE(r) && !GEOM_RULES.has(r.id)) continue;   // would report phantom dead ends / extra nodes while neighbours are still loading
        if (!named && NAME_RULES.has(r.id)) continue;   // street or city record not loaded yet: unknown, not "missing"
        try { if (r.test(s, ctx)) hits.push(r.id); } catch (e) { warnOnce(r.id, e); }
      }
      out.set(s.id, hits);
    }
    state.skip = { nb: skipNb, nm: skipNm };
    if (state.rules.NO_NAME || state.rules.NO_STREET_CITY || state.rules.NO_STREET || state.rules.NO_CITY || state.rules.NO_STATE) await addressPass(cands, out);
    if (state.rules.MEDIAN_UTURN) await medianExemptPass(cands, out);
    if (state.rules.MEDIAN_UTURN) await medianTurnPass(cands, ctx, out);
    if (state.rules.UTURN_DEAD_END) await uturnPass(cands, ctx, out);
    if (state.rules.BDP) await bdpPass(cands, ctx, out);
    if (state.rules.BC_NOT_STRAIGHT || state.rules.BC_TIE) await bestContPass(cands, ctx, out);
    if (state.rules.LOCKED_ABOVE_RANK) await permissionPass(cands, out);
    return out;
  }

  async function pool(items, limit, fn) {            // run fn over items with at most `limit` calls in flight
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) { const k = i++; try { await fn(items[k], k); } catch (e) { warnOnce('pool', e); } }
    }));
  }
  let addrLogged = false, addrDrops = 0, nameSkips = 0;
  async function addressPass(cands, out) {          // WME's own resolved address is the final word on missing name / city / state
    const todo = cands.filter(s => { const h = out.get(s.id); return h && (h.includes('NO_NAME') || h.includes('NO_STREET_CITY') || h.includes('NO_STREET') || h.includes('NO_CITY') || h.includes('NO_STATE')); });
    await pool(todo, 8, async s => {
      try {
        const a = await sdk.DataModel.Segments.getAddress({ segmentId: s.id });
        if (!addrLogged) { addrLogged = true; log.info(`getAddress sample: keys=${Object.keys(a || {}).join(',')} state=${fmt(a && a.state).slice(0, 160)} ${fmt(a).slice(0, 400)}`); }
        const real = x => (typeof x === 'string' ? x : x && !x.isEmpty && x.name) ? String(typeof x === 'string' ? x : x.name).trim() : '';   // an "empty" street / city record is not a name
        const nm = a && (real(a.street) || real(a.streetName));
        const ct = a && (real(a.city) || real(a.cityName));
        const stt = a && (real(a.state) || real(a.stateName));
        let hits = out.get(s.id);
        if (hits.includes('NO_NAME') && nm && addrDrops++ < 3) log.info(`address pass dropped NO_NAME for #${s.id}: ${fmt(a).slice(0, 300)}`);
        if (nm || ct || stt) hits = hits.filter(x => x !== 'NO_NAME');      // error only when street, city AND state are all empty
        if (nm || ct || !stt) hits = hits.filter(x => x !== 'NO_STREET_CITY');   // yellow variant: state is set, street and city are not
        if (nm) hits = hits.filter(x => x !== 'NO_STREET');
        if (ct) hits = hits.filter(x => x !== 'NO_CITY');
        if (stt) hits = hits.filter(x => x !== 'NO_STATE');
        out.set(s.id, hits);
      } catch (e) { warnOnce('getAddress', e); out.set(s.id, (out.get(s.id) || []).filter(x => x !== 'NO_STREET_CITY')); }
    });
  }
  let medianCountryLogged = false;
  async function medianExemptPass(cands, out) {   // drop median U-turn flags where Waze's penalty does not apply
    const todo = cands.filter(s => (out.get(s.id) || []).includes('MEDIAN_UTURN'));
    if (!todo.length) return;
    let us = false;                               // penalty disabled in the United States (Dec 2021)
    try {
      const k = await sdk.DataModel.Countries.getTopCountry();
      us = !!k && k.abbr === 'US';
      if (k && !medianCountryLogged) { medianCountryLogged = true; log.info(`median U-turn check: top country abbr=${k.abbr} name=${k.name} penaltyDisabled=${us}`); }
    } catch (e) { warnOnce('median-country', e); }
    const S = sdk.DataModel.Segments;
    await pool(todo, 8, async s => {
      let exempt = us;
      if (!exempt) try {                          // a junction box on either end node, or around the segment, overrides the penalty
        const a = { segmentId: s.id };
        exempt = await S.isFromNodeInBigJunction(a) || await S.isToNodeInBigJunction(a) || await S.isContainedInBigJunction(a);
      } catch (e) { warnOnce('median-jb', e); }   // could not ask: keep the flag
      if (exempt) out.set(s.id, out.get(s.id).filter(x => x !== 'MEDIAN_UTURN'));
    });
  }
  async function medianTurnPass(cands, ctx, out) {  // keep a median U-turn flag only if WME says both turns are really allowed (a blocked turn means no U-turn anyway)
    const T = sdk.DataModel.Turns;
    if (!T || typeof T.isTurnAllowed !== 'function') return warnOnce('median-turns', 'Turns.isTurnAllowed missing: median U-turn flags are not filtered by turn permissions');
    const todo = cands.filter(s => (out.get(s.id) || []).includes('MEDIAN_UTURN'));
    await pool(todo, 8, async s => {
      let allowed = false, known = false;
      for (const t of medianTriples(s, ctx)) {
        try {
          const r1 = await T.isTurnAllowed({ fromSegmentId: t.aId, nodeId: t.n1, toSegmentId: s.id });
          const r2 = await T.isTurnAllowed({ fromSegmentId: s.id, nodeId: t.n2, toSegmentId: t.kId });
          known = true;
          if (r1 && r2) { allowed = true; break; }
        } catch (e) { warnOnce('median-turns-call', e); allowed = true; break; }   // could not ask: keep the flag
      }
      if (known && !allowed) out.set(s.id, out.get(s.id).filter(x => x !== 'MEDIAN_UTURN'));
    });
  }
  // ---- Big Detour Prevention (see Waze 'Detour Prevention Mechanisms'): leave a highway onto 2+ segments of another road type group,
  // rejoin the same highway (same street name) within 5 km (Freeway / Major Highway) or 500 m (Minor Highway), while a direct route
  // with the same road type and street name exists. The detour segments are flagged. Freeway and Major Highway are treated as one group.
  const BDP_GROUP = t => (t === 3 || t === 6 ? 'major' : t === 7 ? 'minor' : null);
  const BDP_LIMIT = { major: 5000, minor: 500 };
  const otherEnd = (s, n) => (s.fromNodeId === n ? s.toNodeId : s.fromNodeId);
  async function bdpPass(cands, ctx, out) {
    const raw = [];
    for (const b1 of ctx.seg.values()) {
      const g = BDP_GROUP(b1.roadType);
      if (!g || !b1.isDrivable || raw.length > 300) continue;
      const limit = BDP_LIMIT[g];
      for (const n1 of new Set(ends(b1))) {
        if (n1 == null || !arrives(b1, n1)) continue;
        const walk = (path, len, node) => {
          const last = path[path.length - 1];
          for (const u of others(ctx, last, node)) {
            if (!u.isDrivable || !leaves(u, node) || u.id === b1.id) continue;
            if (BDP_GROUP(u.roadType) === g) {
              if (path.length >= 2 && node !== n1) raw.push({ b1, b2: u, n1, n2: node, path: path.slice(), g });
            } else if (len + u.length < limit && path.length < 8 && !path.some(p => p.id === u.id) && otherEnd(u, node) != null) {
              walk(path.concat(u), len + u.length, otherEnd(u, node));
            }
          }
        };
        for (const t of others(ctx, b1, n1)) {
          if (!t.isDrivable || !leaves(t, n1) || BDP_GROUP(t.roadType) === g || t.length >= limit || otherEnd(t, n1) == null) continue;
          walk([t], t.length, otherEnd(t, n1));
        }
      }
    }
    if (!raw.length) return;
    const ids = new Set();                              // street names of the highway segments and detour ends: only these are needed
    const addIds = x => { if (x.primaryStreetId != null) ids.add(x.primaryStreetId); (x.alternateStreetIds || []).forEach(i => ids.add(i)); };
    for (const x of ctx.seg.values()) if (x.isDrivable && BDP_GROUP(x.roadType)) addIds(x);
    raw.forEach(r => r.path.forEach(addIds));
    const missing = new Set([...ids].filter(i => !ctx.streets.has(i)));
    if (missing.size) (await loadById(sdk.DataModel.Streets, 'streetId', missing)).forEach((v, k) => ctx.streets.set(k, v));
    const namesOf = x => {
      const set = new Set();
      for (const i of [x.primaryStreetId, ...(x.alternateStreetIds || [])]) { const st = i == null ? null : ctx.streets.get(i); const nm = st && st.name ? st.name.trim().toLowerCase() : ''; if (nm) set.add(nm); }
      return set;
    };
    const share = (a, b) => { const A = namesOf(a), B = namesOf(b); for (const n of A) if (B.has(n)) return true; return false; };
    let found = 0;
    for (const r of raw) {
      if (!share(r.b1, r.b2)) continue;                 // bracketing segments must share a street name
      if (share(r.path[r.path.length - 1], r.b2)) continue;   // last detour segment must NOT share a name with the 2nd bracketing segment
      const skip = new Set(r.path.map(x => x.id)); skip.add(r.b1.id);
      const seen = new Set([r.n1]); let frontier = [r.n1], direct = false;
      for (let d = 0; d < 40 && frontier.length && !direct; d++) {   // direct route: same road type group + shared street name all the way
        const next = [];
        for (const nd of frontier) for (const x of at(ctx, nd)) {
          if (skip.has(x.id) || !x.isDrivable || BDP_GROUP(x.roadType) !== r.g || !leaves(x, nd) || !share(x, r.b1)) continue;
          const f = otherEnd(x, nd);
          if (f === r.n2) { direct = true; break; }
          if (f != null && !seen.has(f)) { seen.add(f); next.push(f); }
        }
        frontier = next;
      }
      if (!direct) continue;
      found++;
      for (const x of r.path) { const h = out.get(x.id); if (h && !h.includes('BDP')) h.push('BDP'); }
    }
    if (found) log.info(`BDP: ${found} preventable detour(s) found`);
  }
  // ---- Best continuation at a split (Waze 'Interactive junction instruction algorithm'): when the turn angle is under ~45 degrees the
  // outgoing branch that matches the incoming road best gets no instruction, the others get Keep. Preference: 1 primary name + type,
  // 2 alt name + type, 3 primary name (or primary-to-alt), 4 alt name, 5 type. City names are ignored; two unnamed segments count as the same name.
  async function bestContPass(cands, ctx, out) {
    const nodes = new Set();
    for (const x of cands) if (x.isDrivable) for (const n of ends(x)) if (n != null && at(ctx, n).length >= 3) nodes.add(n);
    const raw = [], ids = new Set();
    const addIds = x => { if (x.primaryStreetId != null) ids.add(x.primaryStreetId); (x.alternateStreetIds || []).forEach(i => ids.add(i)); };
    for (const n of nodes) {
      for (const o of at(ctx, n)) {
        if (!o.isDrivable || !arrives(o, n) || o.geometry.coordinates.length < 2 || !neighboursLoaded(o, ctx)) continue;
        const inHead = bearingAway(o, n) + 180;
        const fork = [];
        for (const d of others(ctx, o, n)) {
          if (!d.isDrivable || !leaves(d, n) || d.geometry.coordinates.length < 2 || (d.elevationLevel ?? 0) !== (o.elevationLevel ?? 0)) continue;
          const a = norm180(bearingAway(d, n) - inHead);
          if (Math.abs(a) < 45) fork.push({ d, a: Math.abs(a) });
        }
        if (fork.length >= 2) { raw.push({ o, fork }); addIds(o); fork.forEach(f => addIds(f.d)); }
      }
    }
    if (!raw.length) return;
    const missing = new Set([...ids].filter(i => !ctx.streets.has(i)));
    if (missing.size) (await loadById(sdk.DataModel.Streets, 'streetId', missing)).forEach((v, k) => ctx.streets.set(k, v));
    const nm = i => { const st = i == null ? null : ctx.streets.get(i); return st && st.name ? st.name.trim().toLowerCase() : ''; };
    const prim = x => nm(x.primaryStreetId);
    const alts = x => new Set((x.alternateStreetIds || []).map(nm).filter(Boolean));
    const score = (o, x) => {
      const po = prim(o), px = prim(x), ao = alts(o), ax = alts(x);
      const sameP = po === px, type = o.roadType === x.roadType;
      const altM = [...ao].some(v => ax.has(v));
      const cross = (px && ao.has(px)) || (po && ax.has(po));
      if (sameP && type) return 5;
      if (altM && type) return 4;
      if (sameP || cross) return 3;
      if (altM) return 2;
      return type ? 1 : 0;
    };
    let nTie = 0, nStr = 0;
    const mark = (x, id) => { const h = out.get(x.id); if (h && !h.includes(id)) h.push(id); };
    for (const { o, fork } of raw) {
      const sc = fork.map(f => ({ ...f, s: score(o, f.d) }));
      const best = Math.max(...sc.map(f => f.s));
      const top = sc.filter(f => f.s === best);
      if (top.length >= 2) {
        if (state.rules.BC_TIE && best >= 3 && prim(o)) { nTie++; top.forEach(f => mark(f.d, 'BC_TIE')); }
        continue;
      }
      const w = top[0], straighter = sc.find(f => f !== w && f.a < w.a - 10);
      if (state.rules.BC_NOT_STRAIGHT && straighter) { nStr++; mark(w.d, 'BC_NOT_STRAIGHT'); }
    }
    if (nTie || nStr) log.info(`best continuation: ${nStr} not-straightest, ${nTie} tied splits`);
  }
  async function permissionPass(cands, out) {
    await pool(cands, 10, async s => {
      try {
        const ok = await sdk.DataModel.Segments.hasPermissions({ segmentId: s.id });
        if (!ok) out.get(s.id).push('LOCKED_ABOVE_RANK');
      } catch (e) { /* ignore */ }
    });
  }
  async function uturnPass(cands, ctx, out) {       // needs Turns.getTurnsFromSegment (checked in diagnostics)
    const T = sdk.DataModel.Turns;
    if (!T || typeof T.getTurnsFromSegment !== 'function') return warnOnce('uturn', 'Turns.getTurnsFromSegment missing');
    const loose = cands.filter(s => s.isDrivable && neighboursLoaded(s, ctx) && (at(ctx, s.fromNodeId).length === 1 || at(ctx, s.toNodeId).length === 1));
    await pool(loose, 8, async s => {
      try {
        const turns = await T.getTurnsFromSegment({ segmentId: s.id });
        const deadFwd = at(ctx, s.toNodeId).length === 1, deadRev = at(ctx, s.fromNodeId).length === 1;
        if (turns.some(t => t.isUTurn && t.isAllowed && t.toSegmentId === s.id && ((t.fromSegmentFwd && deadFwd) || (!t.fromSegmentFwd && deadRev)))) out.get(s.id).push('UTURN_DEAD_END');
      } catch (e) { warnOnce('uturn-call', e); }
    });
  }
  // rules that compare drawn lines only: what they find is valid even while some neighbours are not loaded
  const GEOM_RULES = new Set(['OVERLAP_ALONG', 'COINCIDENT_ENDS', 'CROSS_NO_JUNCTION']);
  function moved(old, s) {                          // the road differs from the one the old findings were made on
    if (old.imp) return false;                      // imported from CSV: its stored line may be a stand-in
    if (old.nd && String(old.nd) !== String(ends(s))) return true;
    const a = old.geometry && old.geometry.coordinates, b = s.geometry.coordinates;
    if (!a || a.length < 2 || b.length < 2) return false;
    return a.some(p => distPointToLineM(p, b) > 0.3) || b.some(p => distPointToLineM(p, a) > 0.3);
  }
  function commit(cands, out) {
    for (const s of cands) {
      let hits = out.get(s.id) || [];
      const old = state.store.get(s.id), un = out.unknown && out.unknown.get(s.id);
      const r = recent.get(s.id);
      if (r) Object.assign(r, { mid: lineMidpoint(s.geometry.coordinates), geometry: s.geometry, unknown: !!un, gone: false });
      const vs = {};
      for (const id of hits) if (GEOM_RULES.has(id)) { const t = out.ctx.vs.get(`${s.id}:${id}`); if (t != null) vs[id] = t; }
      if (old && un) {
        const changed = moved(old, s);
        const kept = old.hits.filter(id => { const r = RULE_BY_ID[id];
          if (!r || !state.rules[id] || hits.includes(id) || (id === 'UNCONNECTED' && un.connected)) return false;
          if (un.nm && NAME_RULES.has(id)) return true;
          if (!(un.nb && (NEIGHBOUR_RULE(r) || id === 'SHORT')) || changed) return false;
          if (!GEOM_RULES.has(id)) return true;
          const t = old.vs && old.vs[id];           // keep only while the other road cannot be looked at
          const keep = old.imp || (t != null && !out.ctx.seg.has(t) && !deletedIds.has(t));
          if (keep && t != null) vs[id] = t;
          return keep; });
        hits = [...hits, ...kept];
      }
      if (hits.length) state.store.set(s.id, { id: s.id, geometry: s.geometry, mid: lineMidpoint(s.geometry.coordinates), rt: s.roadType, nd: ends(s), vs, hits });
      else state.store.delete(s.id);
    }
  }

  const GONE_ZOOM = 16;                             // close enough that WME loads the roads on screen
  async function dropGone(known) {                  // known = segments already read. Removes listed segments whose place is on screen and loaded, but which are not there any more (split, merged, deleted)
    const [loading, zoom, ext, all] = await Promise.all([sdk.State.isMapLoading(), sdk.Map.getZoomLevel(), sdk.Map.getMapExtent(), known || getSegments()]);
    const dead = [...state.store.keys()].filter(id => deletedIds.has(id));   // known deleted: no need to be looking at it
    if (loading || zoom < GONE_ZOOM || !all.length) return forget(dead);
    const have = new Set(all.map(s => s.id));
    return forget([...new Set([...dead, ...[...state.store.values()].filter(e => !have.has(e.id) && e.mid[0] >= ext[0] && e.mid[0] <= ext[2] && e.mid[1] >= ext[1] && e.mid[1] <= ext[3]).map(e => e.id)])]);
  }
  async function forget(gone) {
    for (const id of gone) { state.store.delete(id); state.visited.delete(id); if (state.currentId === id) state.currentId = null; if (recent.has(id)) recent.get(id).gone = true; }
    if (gone.length) {
      log.info(`removed ${gone.length} listed segment(s) that no longer exist: ${gone.slice(0, 20).join(',')}`);
      await sdk.Map.removeAllFeaturesFromLayer({ layerName: HALO_LAYER });
      saveResultsSoon();
    }
    return gone.length;
  }

  // --------------------------------------------------------------- scopes
  const areaCenter = a => ({ lon: (a.bbox[0] + a.bbox[2]) / 2, lat: (a.bbox[1] + a.bbox[3]) / 2 });
  const sameBox = (a, b) => a.bbox.every((v, i) => Math.abs(v - b.bbox[i]) < 1e-5);
  async function loadAreas() {
    state.managedAreas = []; state.driveAreas = [];
    const info = await sdk.State.getUserInfo();
    const shortList = (info && info.managedAreas) || [];
    const editable = (info && info.editableAreas) || [];
    log.info(`user: rank=${info && info.rank} areaManager=${info && info.isAreaManager} countryManager=${info && info.isCountryManager} managedAreas=${shortList.length} editableAreas=${editable.length}`);
    log.info(`editableAreas types: ${[...new Set(editable.map(a => String(a && a.type)))].join(',') || 'none'}`);
    // 1) UserSession.editableAreas: polygons for both managed and drive areas
    for (const a of editable) {
      if (!a || !a.geometry) continue;
      const pool = /drive/i.test(String(a.type)) ? state.driveAreas : state.managedAreas;
      extractPolygons(a.geometry).forEach(g => pool.push(mkArea(g, '')));
    }
    // 2) ManagedAreas model: gives the real names (UserSession only has id + name, no geometry)
    const MA = sdk.DataModel.ManagedAreas;
    const named = [];
    try { const arr = await MA.getAll(); log.info(`ManagedAreas.getAll -> ${arr.length}`); named.push(...arr.map(a => ({ name: a.userName, geometry: a.geometry }))); } catch (e) { warnOnce('managed-getAll', e); }
    for (const m of shortList) {
      try {
        const area = await MA.getById({ managedAreaId: String(m.id) });      // UserSession id is a number, getById wants a string
        if (area && area.geometry) named.push({ name: m.name, geometry: area.geometry });
        else log.warn('managed area not in data model (name only)', m);
      } catch (e) { log.warn('managed area', m, e); }
    }
    for (const n of named) {
      extractPolygons(n.geometry).forEach(g => {
        const a = mkArea(g, n.name || '');
        const hit = state.managedAreas.find(x => sameBox(x, a));
        if (hit) hit.name = hit.name || a.name; else state.managedAreas.push(a);
      });
    }
    const label = (pool, word) => pool.forEach((a, i) => {
      const c = areaCenter(a);
      a.name = a.name ? a.name : `${word} ${i + 1} (${c.lat.toFixed(2)}, ${c.lon.toFixed(2)})`;
    });
    label(state.managedAreas, 'Managed area'); label(state.driveAreas, 'Drive area');
    state.driveSource = 'UserSession.editableAreas';
    log.info(`areas loaded: managed=${state.managedAreas.length} drive=${state.driveAreas.length} (your managed names: ${shortList.map(m => m.name).join(' | ') || 'none'})`);
    buildAreaSelect();
    if (savedAreaKey !== 'viewport' && ui.area && [...ui.area.options].some(o => o.value === savedAreaKey)) {
      log.info(`restoring saved area: ${savedAreaKey}`);
      await chooseArea(savedAreaKey, false);
    }
  }
  function areasForKey(key = state.areaKey) {
    const [g, i] = String(key).split(':');
    const pool = (g === 'managed' ? state.managedAreas : g === 'drive' ? state.driveAreas : g === 'custom' ? state.polygons : []) || [];
    return i === 'all' ? pool : [pool[Number(i)]].filter(Boolean);
  }
  const scopeAreas = async () => areasForKey();
  function buildAreaSelect() {
    const sel = ui.area;
    if (!sel) return;
    sel.textContent = '';
    sel.append(new Option('Viewport (screen only)', 'viewport'));
    const grp = (label, pool, g) => {
      if (!pool || !pool.length) return;
      const og = document.createElement('optgroup');
      og.label = label;
      if (pool.length > 1) og.append(new Option(`All (${pool.length})`, `${g}:all`));
      pool.forEach((a, i) => og.append(new Option(a.name, `${g}:${i}`)));
      sel.append(og);
    };
    grp('Managed areas', state.managedAreas, 'managed');
    grp('Drive areas', state.driveAreas, 'drive');
    grp('Imported / drawn', state.polygons, 'custom');
    if ([...sel.options].some(o => o.value === state.areaKey)) sel.value = state.areaKey;
    else { state.areaKey = 'viewport'; state.scope = 'viewport'; sel.value = 'viewport'; }
  }
  function updateSecLbl() {
    if (!ui.secLbl) return;
    const [g] = String(state.areaKey).split(':');
    const pool = (g === 'managed' ? state.managedAreas : g === 'drive' ? state.driveAreas : g === 'custom' ? state.polygons : []) || [];
    const one = areasForKey();
    const i = one.length === 1 && !String(state.areaKey).endsWith(':all') ? pool.indexOf(one[0]) : -1;
    ui.secLbl.textContent = i >= 0 ? `${i + 1}/${pool.length} ${one[0].name}${one[0].done ? ' \u2713' : ''}` : (pool.length ? `${pool.length} sections` : '');
  }
  async function chooseArea(key, pan) {
    state.areaKey = key;
    persistSoon();
    state.scope = key === 'viewport' ? 'viewport' : 'area';
    ui.scopeNote.textContent = '';
    if (ui.area.value !== key) ui.area.value = key;
    await drawScopeOutline();
    updateSecLbl();
    await refreshView();
    if (pan && state.scope === 'area') {
      await fitAreas(areasForKey(), false);
    }
    run();
  }

  // ---------------------------------------------- area sweep (whole polygon)
  // WME only keeps segments near the screen in memory, so a large area has to be visited tile by tile.
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function settle(maxMs = 10000) {
    await sleep(500);
    const t0 = Date.now();
    for (let k = 0; k < 2; k++) {
      while (Date.now() - t0 < maxMs && await sdk.State.isMapLoading()) await sleep(150);
      await sleep(350);
    }
  }
  function tileTouches(t, a) {
    const cx = (t[0] + t[2]) / 2, cy = (t[1] + t[3]) / 2;
    const pts = [[t[0], t[1]], [t[2], t[1]], [t[0], t[3]], [t[2], t[3]], [cx, cy], [cx, t[1]], [cx, t[3]], [t[0], cy], [t[2], cy]];
    return pts.some(p => polygonContains(p, a.geometry)) ||
      a.geometry.coordinates[0].some(([x, y]) => x >= t[0] && x <= t[2] && y >= t[1] && y <= t[3]);
  }
  function tilesFor(areas, tw, th) {
    const bb = areas.reduce((b, a) => [Math.min(b[0], a.bbox[0]), Math.min(b[1], a.bbox[1]), Math.max(b[2], a.bbox[2]), Math.max(b[3], a.bbox[3])], [180, 90, -180, -90]);
    const tiles = [];
    for (let y = bb[1]; y < bb[3]; y += th * 0.9) {
      for (let x = bb[0]; x < bb[2]; x += tw * 0.9) {
        const t = [x, y, x + tw, y + th];
        if (areas.some(a => bboxHit(t, a.bbox) && tileTouches(t, a))) tiles.push(t);
      }
    }
    return tiles;
  }
  let sweepPrev = null;
  function endSweep() {
    if (sweepPrev) { state.limitToViewport = sweepPrev.lim; state.accumulate = sweepPrev.acc; sweepPrev = null; }
    state.sweeping = false; state.sweepCancel = false; state.sweepPaused = false;
    if (ui.sweepCtl) ui.sweepHome.append(ui.sweepCtl);
    if (ui.sweepBtn) ui.sweepBtn.textContent = 'Sweep area';
    if (ui.sweepBtn2) ui.sweepBtn2.textContent = 'Sweep area';
    if (ui.pauseBtn) { ui.pauseBtn.textContent = 'Pause'; ui.pauseBtn.disabled = true; }
  }
  // WME's own Google Places tab re-queries Google on every map move; our sweep moves the map a lot and the server answers 502.
  function googleTabOpen() {
    try {
      if (new URLSearchParams(location.search).get('tab') === 'google_places') return true;
      const el = [...document.querySelectorAll('#sidebar label, #sidebar span, #sidebar wz-checkbox')].find(n => /Update results when map moves/i.test(n.textContent || ''));
      return !!(el && el.offsetParent !== null);
    } catch (e) { return false; }
  }
  async function toggleSweep(opt = {}) {
    if (state.sweeping) { state.sweepCancel = true; state.sweepPaused = false; return setStatus('Stopping sweep...'); }
    if (svraBusy()) return setStatus('Road Assistant is working. Start the sweep when it has finished.');
    const areas = areasForKey();
    if (state.scope !== 'area' || !areas.length) return setStatus('Pick a managed, drive or imported area first.');
    let groups = areas.length > 1 ? areas.map(a => [a]) : [areas];      // several areas: one section after another, each marked done when finished
    if (state.skipDone && !opt.again) {               // skip swept sections, but never leave the button doing nothing
      const todo = groups.filter(g => !g.every(a => a.done));
      if (todo.length) groups = todo;
      else if (!window.confirm('Every section here is already swept.\n\nSweep it again to re-check the issues?')) {
        log.info('sweep not started: already swept, sweep again declined');
        return setStatus('Already swept. Press Sweep area and choose OK to sweep it again.');
      } else log.info('sweep again: every selected section was already swept');
    }
    const z = Math.min(17, Math.max(12, Number(ui.zoomSweep.value) || 14));
    let completed = false;
    state.sweeping = true; state.sweepCancel = false;
    sweepPrev = { lim: state.limitToViewport, acc: state.accumulate };
    state.limitToViewport = true; state.accumulate = true;
    ui.sweepBtn.textContent = 'Stop sweep'; if (ui.sweepBtn2) ui.sweepBtn2.textContent = 'Stop sweep';
    ui.pauseBtn.disabled = false;
    if (ui.sweepCtl) ui.sweepSlot.append(ui.sweepCtl);   // stays in sight while its group is closed
    let home = null;                                  // where the map was before the sweep, restored when it ends
    try { home = { c: await sdk.Map.getMapCenter(), z: await sdk.Map.getZoomLevel() }; } catch (e) { /* no restore */ }
    try {
      await sdk.Map.setMapCenter({ lonLat: areaCenter(groups[0][0]), zoomLevel: z });
      await settle();
      const ext = await sdk.Map.getMapExtent();
      const tiles = groups.flatMap((g, gi) => tilesFor(g, ext[2] - ext[0], ext[3] - ext[1]).map(t => Object.assign(t, { g: gi })));
      log.info(`sweep: zoom ${z}, ${tiles.length} tiles`);
      if (tiles.length > 300 && !window.confirm(`This area needs ${tiles.length} screens at zoom ${z} (about ${Math.round(tiles.length * 4 / 60)} min). Continue?`)) return;
      if (!state.skipDone) state.pstore.clear();   // road issues are kept: each one is re-checked when the sweep reaches it
      groups.forEach(g => g.forEach(a => { a.done = false; }));
      const tStart = Date.now();
      let pausedMs = 0;
      const mmss = ms => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
      for (let i = 0; i < tiles.length && !state.sweepCancel; i++) {
        if (state.sweepPaused) {                    // wait here, between screens; resume continues from this same screen
          const p0 = Date.now();
          setStatus(`Sweep paused at ${i + 1}/${tiles.length} \u00B7 ${state.store.size} segments with issues. Press Resume to continue.`);
          while (state.sweepPaused && !state.sweepCancel) await sleep(200);
          pausedMs += Date.now() - p0;
          if (state.sweepCancel) break;
        }
        if (googleTabOpen()) {                      // do not move the map while WME's Google Places tab is open
          const p0 = Date.now();
          while (googleTabOpen() && !state.sweepCancel) { setStatus(`Sweep waiting at ${i + 1}/${tiles.length}: leave the Google Places tab and it continues.`); await sleep(1000); }
          pausedMs += Date.now() - p0;
          if (state.sweepCancel) break;
        }
        const t = tiles[i];
        const el = Date.now() - tStart - pausedMs, eta = i ? el / i * (tiles.length - i) : 0;
        if (ui.sweepBar) ui.sweepBar.firstChild.style.width = `${Math.round(i / tiles.length * 100)}%`;
        const secName = groups[t.g].length === 1 ? ` \u00B7 ${groups[t.g][0].name}` : '';
        setStatus(`Sweep ${i + 1}/${tiles.length}${secName} · elapsed ${mmss(el)}${i ? ` · about ${mmss(eta)} left` : ''} · ${state.store.size} segments with issues`);
        await sdk.Map.setMapCenter({ lonLat: { lon: (t[0] + t[2]) / 2, lat: (t[1] + t[3]) / 2 }, zoomLevel: z });
        await settle();
        const segs = await sdk.DataModel.Segments.getAll();
        if (segs.length === 0) log.warn(`Sweep: tile ${i + 1} returned 0 segments. Skipping.`);
        else await scan({ force: true });
        if ((i === tiles.length - 1 || tiles[i + 1].g !== t.g) && !state.sweepCancel) {   // last screen of this section
          groups[t.g].forEach(a => { a.done = true; });
          await drawScopeOutline();
          saveResults();
        }
      }
      const stopped = state.sweepCancel;
      completed = !stopped;
      log.info(`sweep ${stopped ? 'stopped' : 'finished'}: ${tiles.length} tiles, stored=${state.store.size}`);
      if (ui.sweepBar && !stopped) ui.sweepBar.firstChild.style.width = '100%';
      await refreshView();
      saveResults();
      setStatus(`Sweep ${stopped ? 'stopped' : 'done'} in ${mmss(Date.now() - tStart - pausedMs)} · ${state.view.length} issues`);
    } finally {
      endSweep();
      if (home && !(completed && state.autoNext)) { try { await sdk.Map.setMapCenter({ lonLat: home.c, zoomLevel: home.z }); } catch (e) { log.warn('restore view after sweep', e); } }
    }
    if (completed && state.autoNext) {                // sweep finished: go to the next section, and sweep it if asked
      const moved = await stepArea(1, true);
      if (moved && state.autoNextSweep && !state.sweepCancel) setTimeout(() => toggleSweep({ again: true }).catch(e => { log.error('sweep failed', e); endSweep(); }), 600);
    }
  }
  // Previous / next section of the picked list (managed, drive or imported). From "All" or the screen it starts at the section under the map centre.
  async function stepArea(d, auto) {
    const [g] = String(state.areaKey).split(':');
    const pool = (g === 'managed' ? state.managedAreas : g === 'drive' ? state.driveAreas : g === 'custom' ? state.polygons : []) || [];
    if (!pool.length) { setStatus('Pick a managed, drive or imported section first.'); return false; }
    let i = areasForKey().length === 1 && !String(state.areaKey).endsWith(':all') ? pool.indexOf(areasForKey()[0]) : -1;
    if (i < 0) {
      try { const c = await sdk.Map.getMapCenter(); i = pool.findIndex(a => polygonContains([c.lon, c.lat], a.geometry)); } catch (e) { /* ignore */ }
      if (i < 0) i = d > 0 ? -1 : pool.length;
    }
    let n = i + d;
    while (n >= 0 && n < pool.length && auto && state.skipDone && pool[n].done) n += d;   // automatic: leave swept ones out
    if (n < 0 || n >= pool.length) { setStatus(auto ? 'Last section done. There is no next section.' : (d > 0 ? 'This is the last section.' : 'This is the first section.')); return false; }
    await chooseArea(`${g}:${n}`, true);
    return true;
  }
  async function withPermission(cands) {
    const keep = [];
    for (let i = 0; i < cands.length; i += 200) {
      const batch = cands.slice(i, i + 200);
      const ok = await Promise.all(batch.map(s =>
        Promise.resolve().then(() => sdk.DataModel.Segments.hasPermissions({ segmentId: s.id })).catch(() => false)));
      batch.forEach((s, k) => { if (ok[k]) keep.push(s); });
    }
    return keep;
  }
  async function selectCandidates(all, extent) {
    const inView = s => bboxHit(segBBox(s), extent);
    if (state.scope === 'viewport') return { cands: all.filter(inView) };
    const areas = areasForKey();
    const alsoView = state.alsoView && !state.sweeping;   // a sweep moves the map around: keep it to the area
    if (!areas.length && !alsoView) return { cands: [], empty: 'area' };
    const cands = state.limitToViewport ? all.filter(inView) : all;
    const out = cands.filter(s => areas.some(a => segInArea(s, a)));
    if (alsoView) {                                 // the screen is always checked, inside the area or not
      const seen = new Set(out.map(s => s.id));
      for (const s of all) if (!seen.has(s.id) && inView(s)) out.push(s);
    }
    return { cands: out };
  }
  async function drawScopeOutline() {              // the selected area(s): thick, on top
    await sdk.Map.removeAllFeaturesFromLayer({ layerName: SCOPE_LAYER });
    const areas = (await scopeAreas()).slice(0, 200);
    if (areas.length) await sdk.Map.addFeaturesToLayer({
      layerName: SCOPE_LAYER,
      features: areas.map((a, i) => ({ type: 'Feature', id: `scope-${i}`, geometry: a.geometry, properties: { color: a.done ? '#2e7d32' : '#3949ab' } })),
    });
    publishArea(await scopeAreas());
    await drawBoundaries();
    await updateHere();
  }
  // Road Assistant, when installed, keeps new suggestions inside the area or cell picked here.
  function publishArea(areas) {
    const el = document.documentElement;
    const data = areas.length ? JSON.stringify({ name: areas.length === 1 ? areas[0].name : `${areas.length} areas`, polygons: areas.map(a => a.geometry.coordinates) }) : '';
    if (data && data.length < 1e6) el.setAttribute('data-wsv-area', data);
    else el.removeAttribute('data-wsv-area');
  }
  async function drawBoundaries() {                // every imported / drawn section, with its name, whether selected or not
    try {
      await sdk.Map.removeAllFeaturesFromLayer({ layerName: BORDER_LAYER });
      const features = !state.showSections ? [] : state.polygons.slice(0, 500).map((a, i) => ({ type: 'Feature', id: `sec-${i}`, geometry: a.geometry,
        properties: { label: (a.done ? '\u2713 ' : '') + a.name, color: a.done ? '#2e7d32' : '#e65100' } }));
      if (state.showEditable) {
        const polys = await editablePolygons();
        polys.forEach((coordinates, i) => features.push({ type: 'Feature', id: `editable-${i}`, geometry: { type: 'Polygon', coordinates },
          properties: { label: '', color: '#00e5ff' } }));
        log.info(`editable area outline: ${polys.length} polygon(s), ${polys.reduce((n, p) => n + p[0].length, 0)} points`);
      }
      if (features.length) await sdk.Map.addFeaturesToLayer({ layerName: BORDER_LAYER, features });
    } catch (e) { warnOnce('borders', e); }
  }
  async function updateHere() {                    // "you are in section X" for the map centre (like Mapraid's top bar)
    if (!ui.here) return;
    if (!state.polygons.length) { ui.here.textContent = ''; return; }
    try {
      const c = await sdk.Map.getMapCenter(), p = [c.lon, c.lat];
      const hit = state.polygons.filter(a => p[0] >= a.bbox[0] && p[0] <= a.bbox[2] && p[1] >= a.bbox[1] && p[1] <= a.bbox[3] && polygonContains(p, a.geometry));
      ui.here.textContent = hit.length ? `Map centre is in: ${hit.map(a => a.name + (a.done ? ' \u2713 swept' : '')).join(', ')}` : 'Map centre is outside the imported sections';
    } catch (e) { /* ignore */ }
  }
  const bboxOfAreas = areas => areas.reduce((b, a) => [Math.min(b[0], a.bbox[0]), Math.min(b[1], a.bbox[1]), Math.max(b[2], a.bbox[2]), Math.max(b[3], a.bbox[3])], [180, 90, -180, -90]);
  async function fitAreas(areas, corner) {         // zoom out so the whole border is on screen (or go to the NW corner so two borders cross the screen)
    if (!areas.length) return setStatus('Pick an area first.');
    const bb = bboxOfAreas(areas);
    try {
      const z0 = await sdk.Map.getZoomLevel();
      if (corner) {
        await sdk.Map.setMapCenter({ lonLat: { lon: bb[0], lat: bb[3] }, zoomLevel: clampZoom(Math.min(z0, 15)) });
        return setStatus('At the top-left corner of the area: its borders cross the screen here.');
      }
      await sdk.Map.setMapCenter({ lonLat: { lon: (bb[0] + bb[2]) / 2, lat: (bb[1] + bb[3]) / 2 }, zoomLevel: z0 });
      await sleep(400);
      const ext = await sdk.Map.getMapExtent();
      const ratio = Math.max((bb[2] - bb[0]) / (ext[2] - ext[0]), (bb[3] - bb[1]) / (ext[3] - ext[1])) * 1.1;
      const nz = clampZoom(z0 - Math.ceil(Math.log2(ratio)));
      await sdk.Map.setMapCenter({ lonLat: { lon: (bb[0] + bb[2]) / 2, lat: (bb[1] + bb[3]) / 2 }, zoomLevel: nz });
      setStatus(`Zoom ${nz}: ${nz <= 12 ? 'this is WME\'s widest view, so a large area may still run past the screen edges. Use "Go to corner".' : 'the whole area border should be on screen.'}`);
    } catch (e) { log.warn('fit area', e); }
  }
  function extractPolygons(g, out = []) {
    if (!g) return out;
    if (Array.isArray(g)) { g.forEach(x => extractPolygons(x, out)); return out; }
    if (g.type === 'FeatureCollection') return extractPolygons(g.features, out);
    if (g.type === 'Feature') return extractPolygons(g.geometry, out);
    if (g.type === 'GeometryCollection') return extractPolygons(g.geometries, out);
    if (g.type === 'Polygon') out.push({ type: 'Polygon', coordinates: g.coordinates });
    if (g.type === 'MultiPolygon') g.coordinates.forEach(c => out.push({ type: 'Polygon', coordinates: c }));
    return out;
  }
  function extractNamed(g, out = []) {          // like extractPolygons, but keeps each feature's name / id property
    if (!g) return out;
    if (Array.isArray(g)) { g.forEach(x => extractNamed(x, out)); return out; }
    if (g.type === 'FeatureCollection') return extractNamed(g.features, out);
    if (g.type === 'Feature') {
      const p = g.properties || {};
      const nm = ['name', 'Name', 'NAME', 'id', 'ID', 'Id', 'label', 'title'].map(k => p[k]).find(v => v != null && String(v).trim() !== '');
      const parts = extractPolygons(g.geometry);
      parts.forEach((geo, i) => out.push({ geometry: geo, name: nm != null ? String(nm) + (parts.length > 1 ? ` #${i + 1}` : '') : '', swept: p.swept === true }));
      return out;
    }
    extractPolygons(g).forEach(geo => out.push({ geometry: geo, name: '' }));
    return out;
  }
  function parseWkt(txt) {                 // POLYGON / MULTIPOLYGON anywhere in the text (plain .wkt, or a CSV column)
    const polys = [];
    const re = /(MULTIPOLYGON|POLYGON)\s*(?:ZM|Z|M)?\s*(?=\()/gi;
    let m;
    while ((m = re.exec(txt))) {
      let i = re.lastIndex;
      const parse = () => {
        i++;
        const items = []; let buf = '';
        const flush = () => { const t = buf.trim(); if (t) { const n = t.split(/\s+/).map(Number); if (n.length >= 2 && n.every(Number.isFinite)) items.push([n[0], n[1]]); } buf = ''; };
        while (i < txt.length) {
          const c = txt[i];
          if (c === '(') items.push(parse());
          else if (c === ')') { flush(); i++; return items; }
          else if (c === ',') { flush(); i++; }
          else { buf += c; i++; }
        }
        return items;
      };
      const tree = parse();
      re.lastIndex = i;
      if (/^MULTI/i.test(m[1])) tree.forEach(rings => { if (rings.length) polys.push({ type: 'Polygon', coordinates: rings }); });
      else if (tree.length) polys.push({ type: 'Polygon', coordinates: tree });
    }
    return polys;
  }
  // ---- import a results CSV (made by Export CSV) back into the issue list
  function parseCsvText(t) {
    const rows = []; let row = [], f = '', q = false;
    t = t.replace(/^\uFEFF/, '');
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
      else if (c === '"') q = true;
      else if (c === ',') { row.push(f); f = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(f); f = ''; if (row.some(x => x !== '')) rows.push(row); row = []; }
      else f += c;
    }
    if (f !== '' || row.length) { row.push(f); if (row.some(x => x !== '')) rows.push(row); }
    return rows;
  }
  async function isResultsCsv(file) {
    if (!/\.csv$/i.test(file.name)) return false;
    const head = (await file.slice(0, 400).text()).replace(/^\uFEFF/, '');
    return /segment_id/.test(head) && /rule_ids/.test(head);
  }
  async function importResultsCsv(file) {
    const rows = parseCsvText(await file.text());
    const col = Object.fromEntries((rows.shift() || []).map((n, i) => [n.trim(), i]));
    let added = 0, skipped = 0;
    for (const r of rows) {
      const id = Number(r[col.segment_id]);
      const hits = String(r[col.rule_ids] || '').split(/\s+/).filter(h => RULE_BY_ID[h]);
      const lon = Number(r[col.lon]), lat = Number(r[col.lat]);
      if (!Number.isFinite(id) || !hits.length || !Number.isFinite(lon) || !Number.isFinite(lat)) { skipped++; continue; }
      let coords = null;
      try { coords = JSON.parse(r[col.geometry]); } catch (e) { /* older CSV: no geometry */ }
      if (!Array.isArray(coords) || coords.length < 2) coords = [[lon - 0.00001, lat], [lon + 0.00001, lat]];   // short stand-in until the segment loads and is re-checked
      const rt = Number(r[col.road_type_id]);
      state.store.set(id, { id, geometry: { type: 'LineString', coordinates: coords }, mid: [lon, lat], rt: Number.isFinite(rt) && r[col.road_type_id] !== '' ? rt : 1, imp: true, hits });
      added++;
    }
    log.info(`imported results CSV ${file.name}: ${added} issue(s), ${skipped} skipped`);
    return { added, skipped };
  }
  async function importFile(file) {
    let polys;
    if (/\.(wkt|txt|csv)$/i.test(file.name)) polys = parseWkt(await file.text()).map(geometry => ({ geometry, name: '' }));
    else {
      const buf = await file.arrayBuffer();
      let gj;
      if (/\.zip$/i.test(file.name)) {
        const shp = typeof window.shp === 'function' ? window.shp : window.shp && window.shp.default;
        if (!shp) throw new Error('shpjs is not loaded (check the @require line / network)');
        gj = await shp(buf);
      } else gj = JSON.parse(new TextDecoder().decode(buf));
      polys = extractNamed(gj);
    }
    if (!polys.length) throw new Error('no Polygon / MultiPolygon geometry found');
    const [x, y] = polys[0].geometry.coordinates[0][0];
    if (Math.abs(x) > 180 || Math.abs(y) > 90) throw new Error('coordinates are not WGS84 lon/lat (shapefile without a .prj?)');
    const base = file.name.replace(/\.[^.]+$/, '');
    if (polys.every(it => it.name)) polys.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const keyOf = (name, geometry) => `${name}|${JSON.stringify(geometry.coordinates)}`;
    const have = new Map(state.polygons.map(a => [keyOf(a.name, a.geometry), a]));
    const names = new Set(state.polygons.map(a => a.name));
    let added = 0, skipped = 0, swept = 0;
    polys.forEach((it, i) => {
      let name = it.name || (polys.length > 1 ? `${base} #${i + 1}` : base);
      const key = keyOf(name, it.geometry);
      let area = have.get(key);
      if (area) skipped++;
      else {
        const wanted = name;                       // swept marks are remembered by name, so names must be unique
        for (let n = 2; names.has(name); n++) name = `${wanted} (${n})`;
        area = mkArea(it.geometry, name);
        state.polygons.push(area);
        names.add(name); have.set(key, area); added++;
      }
      if (it.swept && !area.done) { area.done = true; swept++; }   // import only adds marks, never removes them
    });
    log.info(`imported ${added} polygon(s) from ${file.name}, ${skipped} already listed, ${swept} marked swept`);
    setStatus(`${file.name}: ${added} polygon(s) added, ${skipped} already in the list, ${swept} marked swept.${swept ? ' Tick "Skip sections already swept" before sweeping, or the marks are reset.' : ''}`);
    return { added, swept, text: ui.status ? ui.status.textContent : '' };
  }

  // ---- export drawn / imported polygons as GeoJSON, which Import reads back
  const polygonsToGeoJson = areas => ({ type: 'FeatureCollection',
    features: areas.map(a => ({ type: 'Feature', properties: { name: a.name, ...(state.exportSwept && a.done ? { swept: true } : {}) }, geometry: a.geometry })) });
  function exportPolygons() {
    if (!state.polygons.length) return setStatus('No drawn or imported polygons to export.');
    const one = /^custom:\d+$/.test(String(state.areaKey)) && state.polygons[Number(String(state.areaKey).slice(7))];   // one picked: only that one
    const areas = one ? [one] : state.polygons;
    const d = new Date(), p2 = n => String(n).padStart(2, '0');
    const base = one ? one.name.replace(/[\\/:*?"<>|#]+/g, '').trim().replace(/\s+/g, '-') || 'polygon' : 'polygons';
    const name = `segment-validator-${base}-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}.geojson`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(polygonsToGeoJson(areas))], { type: 'application/geo+json' }));
    a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    const swept = state.exportSwept ? `, ${areas.filter(a => a.done).length} marked swept` : ', without swept marks';
    setStatus(`Exported ${areas.length} polygon(s)${swept} to ${name}`);
    log.info(`exported ${areas.length} polygon(s) to ${name}`);
  }

  // ---- busy signal shared with Street View Road Assistant: whoever is moving the map goes first
  const SVRA_WAIT = 'Waiting: Road Assistant is working...';
  const svraBusy = () => { const t = Number(document.documentElement.getAttribute('data-svra-busy')); return !!t && Date.now() - t < 5000; };
  function publishBusy() {                           // set while sweeping or re-checking the list
    const el = document.documentElement;
    if (state.sweeping) el.setAttribute('data-wsv-busy', String(Date.now()));
    else el.removeAttribute('data-wsv-busy');
  }

  // ----------------------------------------------------------------- scan
  let token = 0, retries = 0, retryTimer;
  const MAX_RETRIES = 12;
  async function scan({ force = false } = {}) {
    const mine = ++token;
    const t0 = performance.now();
    if (!state.enabled) { await sdk.Map.removeAllFeaturesFromLayer({ layerName: LAYER }); return setStatus('Validator off'); }
    if (!force && await sdk.State.isMapLoading()) {
      log.info(`scan deferred: map still loading (retry ${Math.min(retries + 1, MAX_RETRIES)}/${MAX_RETRIES})`);
      setStatus('Waiting for map data...');
      clearTimeout(retryTimer);
      if (retries++ < MAX_RETRIES) retryTimer = setTimeout(() => { if (state.autoMove) run(); }, 700);
      return;
    }
    retries = 0;
    ui.scanBtn.disabled = true;
    setStatus('Scanning...');
    try {
      const [all, extent, center] = await Promise.all([getSegments(), sdk.Map.getMapExtent(), sdk.Map.getMapCenter()]);
      if (mine !== token) return;
      state.center = center;
      state.viewExt = extent;
      if (!all.length) { log.info('scan: no segments loaded'); return setStatus('No segments loaded at this zoom. Zoom in or pan.'); }
      const sel = await selectCandidates(all, extent);
      if (mine !== token) return;
      ui.scopeNote.textContent = sel.note || '';
      if (sel.empty) return setStatus('That area is not available. Pick another, or import a polygon.');
      if (!state.accumulate) state.store.clear();
      if (!RULES.some(r => state.rules[r.id])) { state.store.clear(); await refreshView(); return setStatus('No rules ticked.'); }
      const ctx = await buildContext(all, sel.cands);
      if (mine !== token) return;
      const out = await evaluate(sel.cands, ctx);
      if (mine !== token) return;
      commit(sel.cands, out);
      await dropGone(all);
      if (mine !== token) return;
      await refreshView();
      const sk = state.skip || {};
      const skipTxt = (sk.nb || sk.nm) ? ` \u00B7 skipped ${sk.nb ? `${sk.nb} neighbours-not-loaded` : ''}${sk.nb && sk.nm ? ', ' : ''}${sk.nm ? `${sk.nm} names-not-loaded` : ''}` : '';
      let outsideTxt = '';
      if (state.scope === 'area' && !state.alsoView && !sel.cands.length) {
        const ar = areasForKey();
        if (ar.length && !ar.some(a => extent[2] >= a.bbox[0] && extent[0] <= a.bbox[2] && extent[3] >= a.bbox[1] && extent[1] <= a.bbox[3])) outsideTxt = ' \u00B7 the map is outside the selected area, nothing to scan here (pick Viewport to check this place)';
      }
      setStatus(`Scanned ${sel.cands.length}${skipTxt} \u00B7 ${state.view.length} issues${outsideTxt}`);
      log.info(`scan scope=${state.scope} limitViewport=${state.limitToViewport} loaded=${all.length} scanned=${sel.cands.length} shown=${state.view.length} rules=${RULES.filter(r => state.rules[r.id]).length}/${RULES.length} ${Math.round(performance.now() - t0)}ms skipped(neighbours=${state.skip ? state.skip.nb : 0},names=${state.skip ? state.skip.nm : 0}) top=${topRules()}`);
      if (state.placesOn) await scanPlaces(extent);
    } finally {
      if (mine === token) ui.scanBtn.disabled = false;
    }
  }

  function topRules(n = 6) {
    const c = {};
    state.view.forEach(e => e.vis.forEach(id => { c[id] = (c[id] || 0) + 1; }));
    return Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k}:${v}`).join(',') || 'none';
  }
  // ---------------------------------------------------- save-triggered scan
  const pending = new Set();
  let editShapeLogged = false;
  const liveSegs = new Set(), liveNodes = new Set();
  // "Just edited": roads you changed since the last save, and the roads connected to them. Not stored.
  const recent = new Map();                         // id -> { id, mid, geometry, rt, before: Set, conn, unknown, gone }; newest last
  const RECENT_MAX = 30;
  let liveBefore = null;                            // the issues as they were when the first edit of a batch arrived
  let liveTimer = 0, liveBusy = false, liveAgain = false;
  function collectEdited(payload) {
    if (!editShapeLogged) { editShapeLogged = true; log.info(`wme-after-edit payload sample: ${fmt(payload).slice(0, 400)}`); }
    if (state.enabled && !liveBefore) liveBefore = new Map(state.store);
    const list = (payload && (payload.affectedObjects || (payload.detail && payload.detail.affectedObjects))) || [];
    for (const o of list) {
      const type = String((o && (o.objectType ?? o.type)) ?? '').toLowerCase();
      const ids = [].concat(o.objectIds ?? o.ids ?? o.objectId ?? o.id ?? []).map(Number).filter(Number.isFinite);
      if (type.includes('node')) ids.forEach(i => liveNodes.add(i));
      if (type && !type.includes('segment')) continue;
      ids.forEach(i => { pending.add(i); liveSegs.add(i); });
    }
    scheduleLive();
  }
  const onIssues = e => (e ? e.hits.filter(id => state.rules[id]) : []);
  function noteRecent({ cands, out, before, core, edited, ctx, loaded }) {
    for (const [id, r] of recent) if (!ctx.seg.has(id) && (deletedIds.has(id) || (loaded && (id < 0 || edited.has(id))))) r.gone = true;
    for (const id of edited) {                      // deleted, split or merged: listed here only if it had an issue
      const old = before.get(id);
      if (ctx.seg.has(id) || !loaded || recent.has(id) || !onIssues(old).length) continue;
      recent.set(id, { id, mid: old.mid, geometry: old.geometry, rt: old.rt, before: new Set(old.hits), conn: false, unknown: false, gone: true });
    }
    const add = cands.filter(s => {
      const was = onIssues(before.get(s.id)), now = onIssues(state.store.get(s.id));
      if (edited.has(s.id)) return true;
      if (core.has(s.id)) return was.length > 0 || now.length > 0;
      return String(was) !== String(now);           // any other road: only if this edit changed its result
    }).sort((a, b) => edited.has(a.id) - edited.has(b.id));   // edited roads go in last, so they show first
    for (const s of add) {
      const old = recent.get(s.id);
      const seen = new Set([...((old && old.before) || []), ...((before.get(s.id) || {}).hits || []), ...((state.store.get(s.id) || {}).hits || [])]);
      recent.delete(s.id);
      recent.set(s.id, { id: s.id, mid: lineMidpoint(s.geometry.coordinates), geometry: s.geometry, rt: s.roadType, before: seen,
        conn: !edited.has(s.id) && (old ? old.conn : true), unknown: !!(out && out.unknown.get(s.id)), gone: false });
    }
    while (recent.size > RECENT_MAX) recent.delete(recent.keys().next().value);
  }
  function recentStatus(r) {                        // worked out when drawn, so later scans are reflected too
    const now = onIssues(state.store.get(r.id));
    if (now.length) return { mark: '\u2716', colour: '#c62828', text: `still: ${now.map(id => RULE_BY_ID[id].label).join(' \u00B7 ')}` };
    const had = [...r.before].some(id => state.rules[id]);
    if (r.gone) return { mark: '\u2012', colour: '#757575', text: 'removed (deleted, split or merged)' };
    if (r.unknown) return { mark: '?', colour: '#b26a00', text: 'not fully checked (roads or names not loaded)' };
    return had ? { mark: '\u2714', colour: '#2e7d32', text: 'fixed' } : { mark: '\u2714', colour: '#2e7d32', text: 'no issues' };
  }
  function renderRecent() {
    if (!recent.size) return;
    const collapsed = !!state.collapsed.edited;
    const head = h('div', { style: 'position:sticky;top:0;z-index:1;background:var(--wsv-group);color:#fff;font-weight:bold;padding:3px 6px;cursor:pointer;' },
      `${collapsed ? '\u25B6' : '\u25BC'} Just edited (${recent.size})`,
      h('span', { textContent: 'clear', title: 'Empty this group (the issue list stays)', style: 'float:right;font-weight:normal;text-decoration:underline',
        onclick: ev => { ev.stopPropagation(); recent.clear(); renderList(); } }));
    head.onclick = () => { state.collapsed.edited = !collapsed; persistSoon(); renderList(); };
    ui.list.append(head);
    if (collapsed) return;
    for (const r of [...recent.values()].reverse()) {
      const st = recentStatus(r);
      const text = `#${r.id}${r.conn ? ' (connected)' : ''} ${st.text}`;
      const row = h('div', { title: text, style: `padding:3px 4px;border-left:6px solid ${st.colour};border-bottom:1px solid var(--wsv-line);cursor:pointer;`
        + (state.verbose ? '' : 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;') + (r.id === state.currentId ? 'background:var(--wsv-sel);' : '') },
        h('b', { textContent: `${st.mark} `, style: `color:${st.colour}` }), text);
      row.dataset.recent = r.id;
      row.onclick = () => goRecent(r).catch(e => log.warn('open edited road', e));
      ui.list.append(row);
    }
  }
  async function goRecent(r) {
    const e = state.store.get(r.id), vis = onIssues(e);
    if (vis.length) return goTo({ ...e, vis, sev: worst(vis) });
    state.currentId = r.id;                         // nothing wrong with it (any more): just show where it is
    if (!state.highlightOnly) {
      const cur = await sdk.Map.getZoomLevel();
      await sdk.Map.setMapCenter({ lonLat: { lon: r.mid[0], lat: r.mid[1] }, zoomLevel: clampZoom(Math.max(cur, state.zoomTo)) });
    }
    if (r.gone) await sdk.Map.removeAllFeaturesFromLayer({ layerName: HALO_LAYER });
    else {
      await drawHalo(r);
      if (state.selectOnJump) { await waitMapIdle(); await sdk.Editing.setSelection({ selection: { ids: [r.id], objectType: 'segment' } }); }
    }
    renderList();
  }
  // Re-check right after every edit (before saving), so a highlight clears as soon as the problem is fixed.
  function scheduleLive() {
    if (!state.enabled) return;
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => liveRevalidate().catch(e => log.error('live revalidate failed', e)), 600);
  }
  async function liveRevalidate() {
    if (liveBusy) { liveAgain = true; return; }
    if (!state.enabled || state.sweeping) return;
    if (svraBusy()) { scheduleLive(); return; }       // the edited ids are kept for later
    liveBusy = true;
    try {
      const segIds = [...liveSegs], nodeIds = [...liveNodes];
      liveSegs.clear(); liveNodes.clear();
      const before = liveBefore || new Map(state.store);
      liveBefore = null;
      const all = await getSegments();
      const ctx = await buildContext(all);
      const targets = new Map();
      const add = s => { if (s) targets.set(s.id, s); };
      for (const id of segIds) { const s = ctx.seg.get(id); if (s) { add(s); ends(s).forEach(n => at(ctx, n).forEach(add)); } else if (all.length) state.store.delete(id); }   // edited but gone: deleted / replaced
      for (const n of nodeIds) at(ctx, n).forEach(add);
      const core = new Set(targets.keys());         // the edited roads and what they connect to
      for (const id of recent.keys()) add(ctx.seg.get(id));   // keeps the group right after an undo that names nothing
      // Focused (default): besides the edited roads and their neighbours, only listed roads that were flagged against
      // one of them. If WME names nothing, or an edited road is gone (deleted, split, merged), also what is on screen.
      // Not focused: every listed road that is loaded. Anything not checked stays listed as it is.
      const edited = new Set(segIds);
      const unclear = (!segIds.length && !nodeIds.length) || segIds.some(id => !ctx.seg.has(id));
      const ext = state.editFocus && unclear ? await sdk.Map.getMapExtent() : null;
      for (const [id, e] of state.store) {
        const s = ctx.seg.get(id);
        if (!s) continue;
        const related = Object.values(e.vs || {}).some(t => edited.has(t));
        if (related) core.add(id);
        if (!state.editFocus || related || (ext && bboxHit(segBBox(s), ext))) add(s);
      }
      const cands = [...targets.values()];
      const out = cands.length ? await evaluate(cands, ctx) : null;
      if (out) commit(cands, out);
      noteRecent({ cands, out, before, core, edited, ctx, loaded: all.length > 0 });
      await dropGone(all);
      await refreshView();
      saveResultsSoon();
      setStatus(`Edit check: ${cands.length} segments re-validated \u00B7 ${state.view.length} issues`);
      log.info(`edit check edited=${segIds.length} revalidated=${cands.length} stored=${state.store.size}`);
    } finally {
      liveBusy = false;
      if (liveAgain) { liveAgain = false; scheduleLive(); }
    }
  }
  async function onSaveFinished(payload) {
    if (!(payload && payload.success === false)) {
      liveBefore = null;
      if (recent.size) { recent.clear(); renderList(); }
    }
    if (!state.autoSave || !state.enabled) return;
    if (payload && payload.success === false) return log.info('save failed: keeping pending ids');
    const ids = [...pending];
    pending.clear();
    if (!ids.length) return log.info('save finished: no edited segments recorded');
    setStatus(`Validating ${ids.length} saved segment(s)...`);
    try {
      const all = await getSegments();
      const ctx = await buildContext(all);
      const targets = new Map();
      let missing = 0;
      for (const id of ids) {
        const s = ctx.seg.get(id);
        if (!s) { if (id < 0) state.store.delete(id); missing++; continue; }   // temporary id is replaced by the save; a real id may just be off screen
        targets.set(id, s);
        ends(s).forEach(n => at(ctx, n).forEach(t => targets.set(t.id, t)));   // neighbours: connectivity may have changed
      }
      const cands = [...targets.values()];
      commit(cands, await evaluate(cands, ctx));
      await dropGone(all);
      await refreshView();
      saveResultsSoon();
      setStatus(`Save check: ${cands.length} segments re-validated \u00B7 ${state.view.length} issues`);
      log.info(`save check ids=${ids.length} revalidated=${cands.length} missing=${missing}`);
      if (missing && state.autoMove) run();         // new segments get new ids after a save: fall back to a normal scan
    } catch (e) { log.error('save check failed', e); }
  }

  // ---------------------------------------------------- re-check the listed issues
  // Visits each listed issue, checks it again and removes it only if it is now fixed.
  const RECHECK_ZOOM = 17;
  let rechecking = false;
  async function recheckList() {
    if (rechecking) { state.sweepCancel = true; return setStatus('Stopping re-check...'); }
    if (state.sweeping) return setStatus('Stop the sweep first.');
    if (svraBusy()) return setStatus('Road Assistant is working. Re-check when it has finished.');
    if (!state.enabled) return setStatus('Validator off');
    const queue = new Map(state.view.map(e => [e.id, e]));
    const total = queue.size;
    if (!total) return setStatus('No listed issues to re-check.');
    rechecking = true; state.sweeping = true; state.sweepCancel = false;   // 'sweeping' pauses auto-scan and the edit check while the map moves
    token++;                                          // drop any scan still running
    ui.recheckBtn.textContent = 'Stop re-check';
    ui.scanBtn.disabled = true;
    let home = null, fixed = 0, still = 0, gone = 0, notFound = 0;
    try {
      try { home = { c: await sdk.Map.getMapCenter(), z: await sdk.Map.getZoomLevel() }; } catch (e) { /* no restore */ }
      while (queue.size && !state.sweepCancel) {
        while (googleTabOpen() && !state.sweepCancel) { setStatus('Re-check waiting: leave the Google Places tab and it continues.'); await sleep(1000); }
        if (state.sweepCancel) break;
        const first = queue.values().next().value;
        setStatus(`Re-checking ${total - queue.size + 1}/${total} \u00B7 ${fixed} fixed so far`);
        await sdk.Map.setMapCenter({ lonLat: { lon: first.mid[0], lat: first.mid[1] }, zoomLevel: clampZoom(RECHECK_ZOOM) });
        await settle();
        const [all, ext] = await Promise.all([getSegments(), sdk.Map.getMapExtent()]);
        const ctx = await buildContext(all);
        const onScreen = e => e.mid[0] >= ext[0] && e.mid[0] <= ext[2] && e.mid[1] >= ext[1] && e.mid[1] <= ext[3];
        const here = [...queue.values()].filter(e => {   // check every listed issue that is fully loaded on this screen in one go
          const s = ctx.seg.get(e.id);
          return e === first || (s && onScreen(e) && neighboursLoaded(s, ctx));
        });
        const cands = here.map(e => ctx.seg.get(e.id)).filter(Boolean);
        if (cands.length) commit(cands, await evaluate(cands, ctx));
        await dropGone(all);
        for (const e of here) {
          queue.delete(e.id);
          if (!ctx.seg.has(e.id)) { if (state.store.has(e.id)) notFound++; else gone++; }
          else if (state.store.has(e.id)) still++; else fixed++;
        }
        await refreshView();
        saveResultsSoon();
      }
    } finally {
      const stopped = state.sweepCancel;
      if (home) {                                     // stay paused until the map is back, so an auto-scan does not overwrite the summary
        try { await sdk.Map.setMapCenter({ lonLat: home.c, zoomLevel: home.z }); await settle(); } catch (e) { log.warn('restore view after re-check', e); }
      }
      rechecking = false; state.sweeping = false; state.sweepCancel = false;
      ui.recheckBtn.textContent = 'Re-check list';
      ui.scanBtn.disabled = false;
      await refreshView();
      saveResults();
      const msg = `Re-check ${stopped ? 'stopped' : 'done'}: ${fixed} fixed and removed \u00B7 ${still} still have issues${gone ? ` \u00B7 ${gone} no longer exist and were removed` : ''}${notFound ? ` \u00B7 ${notFound} could not be loaded, left in the list` : ''}${queue.size ? ` \u00B7 ${queue.size} not checked` : ''}`;
      setStatus(msg); log.info(msg);
      if (liveSegs.size || liveNodes.size) scheduleLive();   // edits made while it ran
    }
  }

  // ------------------------------------------------------------ list view
  function visibleEntries() {
    let a = [];
    for (const e of state.store.values()) {
      const vis = e.hits.filter(id => state.rules[id]);
      if (vis.length) a.push({ ...e, vis, sev: worst(vis) });
    }
    if (state.scope === 'area') {                    // the list and map show only the selected area (managed, drive or imported)
      const areas = areasForKey();
      const inside = (m, ar) => m[0] >= ar.bbox[0] && m[0] <= ar.bbox[2] && m[1] >= ar.bbox[1] && m[1] <= ar.bbox[3] && polygonContains(m, ar.geometry);
      const x = state.alsoView && !state.sweeping ? state.viewExt : null;
      const onScreen = m => !!x && m[0] >= x[0] && m[0] <= x[2] && m[1] >= x[1] && m[1] <= x[3];
      a = a.filter(e => areas.some(ar => inside(e.mid, ar)) || onScreen(e.mid));
    }
    if (state.hideVisited) a = a.filter(e => !state.visited.has(e.id));
    // Counts for the filter buttons are taken before their own filter, so every choice stays visible.
    const sevCounts = { error: 0, warning: 0, note: 0 };
    a.forEach(e => { sevCounts[e.sev]++; });
    if (state.filterSevs.length) a = a.filter(e => state.filterSevs.includes(e.sev));
    const ruleCounts = new Map();
    a.forEach(e => e.vis.forEach(id => ruleCounts.set(id, (ruleCounts.get(id) || 0) + 1)));
    state.facets = { sevCounts, ruleCounts };
    if (state.filterRules.length) a = a.filter(e => e.vis.some(id => state.filterRules.includes(id)));
    if (state.sortBy === 'distance' && state.center) {
      a.forEach(e => { e.dist = distM(state.center, e.mid); });
      a.sort((x, y) => x.dist - y.dist);
    } else if (state.sortBy === 'id') a.sort((x, y) => x.id - y.id);
    else a.sort((x, y) => RANK[y.sev] - RANK[x.sev] || x.id - y.id);
    return a;
  }
  async function refreshView() {
    state.view = visibleEntries();
    try { await drawHighlights(); }                 // a map drawing problem must not freeze the list
    catch (e) { warnOnce('draw-highlights', e); }
    renderList();
    paintListWindowSoon();
  }
  // Short "what it means / what to do" text shown when Detailed issues is ticked.
  const HINTS = {
    MP_OPEN: 'WME already has an open map problem here. Open it in the map problem panel and resolve it.',
    NO_NAME: 'Street, city and state are all empty. At least set the state (and city or street where known).',
    NO_STREET_CITY: 'Only the state is set. Often acceptable; tick this rule only if you want these listed.',
    NO_STREET: 'The segment has no street name. Add a name, or set "No street" for an unnamed road.',
    NO_CITY: 'Named street without a city. Pick the city, or set "No city" on purpose.',
    NO_STATE: 'The city has no state. Set the state on the city.',
    UNKNOWN_DIR: 'Direction is unknown, so Waze cannot route it. Set two-way or one-way.',
    SHORT: 'Very short segment that is not a dead end. Merge or remove it unless it is a needed junction piece.',
    MEDIAN_UTURN: 'A U-turn over a short median (under 16 m): Waze penalises it. If the U-turn should be allowed, lengthen the median or add a node in the middle. Not flagged in the US or at a junction box.',
    LOOP_SELF: 'One segment starts and ends on the same node. Add a junction node so the loop has 3+ segments.',
    LOOP: 'Two segments share both end nodes. Add a junction node to make 3 segments.',
    UNCONNECTED: 'Not joined to any other segment. Connect it to the road network, or delete it.',
    ONEWAY_TRAP: 'One-way road leads nowhere: cars can enter but cannot leave. Fix the direction or connect the exit.',
    ONEWAY_NOENTRY: 'One-way road cannot be entered. Fix the direction or connect the entry.',
    UNNEEDED_NODE: 'Two identical segments meet at a node that adds nothing. Remove the node (merge).',
    BC_NOT_STRAIGHT: 'At this fork the straight road is not the best continuation, so Waze may give a wrong turn instruction. Check names and road types, or set a TIO.',
    BC_TIE: 'Two roads tie as best continuation at a fork. Make names or road types differ, or set a TIO.',
    BDP: 'Big Detour Prevention: this detour leaves and rejoins a highway while a direct route exists.',
    OVERLAP: 'Two roads leave a node in almost the same direction. Separate them or merge them.',
    NEAR_MISS: 'Two segments end very close but are not joined. Connect them if they meet in real life.',
    ZERO_LEN: 'The two ends are under 1 m apart. Delete the segment or merge its nodes.',
    STUCK_VERTEX: 'A geometry point sits on the first or last node and distorts turn angles. Delete the extra point.',
    SHARP_ANGLE: 'The line folds back on itself inside one segment (often an accidental drag). Straighten it, or split if it is a real hairpin.',
    DUP_SEG: 'Two segments have the same nodes and shape. Delete one.',
    OVERLAP_ALONG: 'This segment runs along another road, so the road underneath is hidden (look for a red turn arrow). Delete or move one of them, and connect properly.',
    COINCIDENT_ENDS: 'Two segment ends are on the same spot but have different nodes. Connect them into one node.',
    CROSS_NO_JUNCTION: 'These roads cross at the same level but share no node. Add a junction, or set different elevations for a bridge.',
    P_NO_NAME: 'The place has no name.',
    P_NO_STREET: 'The address has no street. Add the street from the address field.',
    P_HN_SPACE: 'House number has a space. Remove the space (12A, not 12 A).',
    P_NO_EXT: 'Not linked to a Google place. Link it, or check that the place exists.',
    P_DUP_LINK: 'The same Google place is linked to two or more Waze places. Merge or relink.',
    P_DUP_NEAR: 'Same name within 30 m. Check for a duplicate and merge it.',
    G_CLOSED_LINKED: 'Google says permanently closed, but a Waze place is linked. Verify, then delete or update the Waze place.',
    G_TEMP_LINKED: 'Google says temporarily closed. Check, and mark the place temporarily closed if appropriate.',
    G_NOT_IN_WAZE: 'Google shows this place but no Waze place is linked. Check whether it should be added.'
  };
  function toggleFilter(key, value) {
    state[key] = state[key].includes(value) ? state[key].filter(x => x !== value) : [...state[key], value];
    applyFilters();
  }
  function clearFilters() {
    state.filterSevs = []; state.filterRules = [];
    applyFilters();
  }
  function applyFilters() {
    state.listLimit = PAGE;
    persistSoon();
    refreshView();
    if (ui.list) ui.list.scrollTop = 0;
  }
  function renderFilterBar() {                       // sits above the list, so it never scrolls away with the results
    const { sevCounts, ruleCounts } = state.facets || { sevCounts: {}, ruleCounts: new Map() };
    const pill = (text, colour, on, title, onclick) => {
      const b = h('button', { type: 'button', textContent: `${on ? '\u2713 ' : ''}${text}`, title,
        style: `margin:1px 3px 2px 0;padding:1px 7px;border:1px solid ${colour};border-radius:9px;cursor:pointer;font-size:11px;text-align:left;` +
          (on ? `background:${colour};color:#fff;font-weight:bold;` : 'background:transparent;color:inherit;') });
      b.setAttribute('aria-pressed', String(on));
      b.onclick = onclick;
      return b;
    };
    const keepScroll = ui.ruleBox.scrollTop;
    ui.sevBox.textContent = '';
    for (const k of ['error', 'warning', 'note'])
      ui.sevBox.append(pill(`${SEV_NAME[k]} ${sevCounts[k] || 0}`, PALETTE[k], state.filterSevs.includes(k), 'Click to select or unselect', () => toggleFilter('filterSevs', k)));
    const active = state.filterSevs.length + state.filterRules.length;
    const clear = h('button', { type: 'button', textContent: active ? `Clear (${active})` : 'Clear', disabled: !active, title: 'Show all severities and rules', style: 'font-size:11px;margin-left:4px' });
    clear.onclick = clearFilters;
    ui.sevBox.append(clear);
    ui.ruleBox.textContent = '';
    const ids = new Set([...ruleCounts.keys(), ...state.filterRules]);   // a selected rule stays, even at 0, so it can be unselected
    [...ids].sort((a, b) => RANK[TIER[RULE_BY_ID[b].sev]] - RANK[TIER[RULE_BY_ID[a].sev]] || (ruleCounts.get(b) || 0) - (ruleCounts.get(a) || 0))
      .forEach(id => {
        const label = RULE_BY_ID[id].label;
        ui.ruleBox.append(pill(`${label.replace(/\s*\([^)]*\)$/, '')} \u00D7${ruleCounts.get(id) || 0}`, PALETTE[TIER[RULE_BY_ID[id].sev]], state.filterRules.includes(id), label, () => toggleFilter('filterRules', id)));
      });
    ui.ruleBox.scrollTop = keepScroll;
  }
  function renderList() {
    renderFilterBar();
    const keepScroll = ui.list.scrollTop;            // rebuilding the list must not move it
    const v = state.view;
    const idx = v.findIndex(e => e.id === state.currentId);
    ui.pos.textContent = `${idx >= 0 ? idx + 1 : '-'} / ${v.length}  (stored ${state.store.size})`;
    ui.list.textContent = '';
    if (ui.listOptSum) ui.listOptSum.textContent = state.hideVisited ? 'List options (filter on)' : 'List options';
    renderRecent();
    let shown = 0;
    for (const sev of ['error', 'warning', 'note']) {
      const grp = v.filter(e => e.sev === sev);
      if (!grp.length) continue;
      const collapsed = !!state.collapsed[sev];
      const head = document.createElement('div');
      head.style.cssText = `position:sticky;top:0;z-index:1;background:${PALETTE[sev]};color:#fff;font-weight:bold;padding:3px 6px;cursor:pointer;`;
      head.textContent = `${collapsed ? '▶' : '▼'} ${SEV_NAME[sev]} (${grp.length})`;
      head.onclick = () => { state.collapsed[sev] = !collapsed; persistSoon(); renderList(); };
      ui.list.append(head);
      if (collapsed) continue;
      for (const e of grp) {
        if (shown >= state.listLimit) break;
        shown++;
        const row = document.createElement('div');
        row.dataset.id = e.id;
        const ordered = [...e.vis].sort((x, y) => state.filterRules.includes(y) - state.filterRules.includes(x));   // matching rules first
        const labels = ordered.map(id => RULE_BY_ID[id].label);
        row.title = labels.join('\n');
        row.style.cssText = `padding:3px 4px;border-left:6px solid ${PALETTE[sev]};border-bottom:1px solid var(--wsv-line);cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;` +
          (state.visited.has(e.id) ? 'opacity:.55;' : '') + (e.id === state.currentId ? 'background:var(--wsv-sel);' : '');
        const dist = state.sortBy === 'distance' && e.dist != null ? `  · ${fmtDist(e.dist)}` : '';
        if (state.verbose) {
          row.style.whiteSpace = 'normal'; row.style.overflow = 'visible';
          row.append(h('div', { textContent: `#${e.id}${dist}`, style: 'font-weight:bold' }));
          for (const id of ordered) row.append(h('div', { textContent: `\u2022 ${RULE_BY_ID[id].label}${HINTS[id] ? ' \u2014 ' + HINTS[id] : ''}`, style: 'font-size:12px;margin-left:6px;color:var(--wsv-text)' }));
        } else row.textContent = `#${e.id}  ${labels.join(' \u00B7 ')}${dist}`;
        row.onclick = () => goTo(e);
        ui.list.append(row);
      }
    }
    if (v.length > shown && v.some(e => !state.collapsed[e.sev])) {
      const more = h('button', { textContent: `Show more (${v.length - shown} left)` });
      more.onclick = () => { state.listLimit += PAGE; renderList(); };
      ui.list.append(more);
    }
    ui.list.scrollTop = keepScroll;
    if (state.revealCurrent) {                       // only after Prev/Next, and only inside the list (never scroll the sidebar)
      state.revealCurrent = false;
      const cur = ui.list.querySelector(`[data-id="${state.currentId}"]`);
      if (cur) {
        const top = cur.offsetTop, bot = top + cur.offsetHeight;
        if (top < ui.list.scrollTop) ui.list.scrollTop = top;
        else if (bot > ui.list.scrollTop + ui.list.clientHeight) ui.list.scrollTop = bot - ui.list.clientHeight;
      }
    }
  }
  const clampZoom = z => {
    const lo = typeof sdk.Map.MIN_ZOOM_LEVEL === 'number' ? sdk.Map.MIN_ZOOM_LEVEL : z;
    const hi = typeof sdk.Map.MAX_ZOOM_LEVEL === 'number' ? sdk.Map.MAX_ZOOM_LEVEL : z;
    return Math.min(Math.max(z, lo), hi);
  };
  async function waitMapIdle(maxMs = 5000) {
    await new Promise(r => setTimeout(r, 250));
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs && await sdk.State.isMapLoading()) await new Promise(r => setTimeout(r, 150));
  }
  async function goTo(e) {
    state.currentId = e.id;
    state.visited.add(e.id);
    if (!state.highlightOnly) {
      try {
        const cur = await sdk.Map.getZoomLevel();
        await sdk.Map.setMapCenter({ lonLat: { lon: e.mid[0], lat: e.mid[1] }, zoomLevel: clampZoom(Math.max(cur, state.zoomTo)) });
      } catch (err) { log.warn('setMapCenter failed', err); }
    }
    try {
      await drawHalo(e);
    } catch (err) { log.warn('halo failed', err); }
    if (state.selectOnJump) {
      await waitMapIdle();
      try { await sdk.Editing.setSelection({ selection: { ids: [e.id], objectType: 'segment' } }); }
      catch (err) { log.info('selection not applied', err && err.message); }
    }
    log.info(`go to #${e.id} ${e.vis.join(',')}`);
    await recheckOne(e.id);
    await refreshView();
    saveResultsSoon();
  }
  // A listed issue may have been fixed since the scan (even in an earlier session): re-check it when you open it.
  async function recheckOne(id) {
    try {
      await waitMapIdle(3000);
      const all = await getSegments();
      const ctx = await buildContext(all);
      const s = ctx.seg.get(id);
      if (!s) {                                       // gone if its place is on screen and loaded; otherwise leave the entry alone
        await dropGone(all);
        if (!state.store.has(id)) setStatus(`#${id} no longer exists (split, merged or deleted): removed from the list`);
        return;
      }
      const targets = new Map([[id, s]]);
      ends(s).forEach(n => at(ctx, n).forEach(t => targets.set(t.id, t)));
      const cands = [...targets.values()];
      const had = state.store.size;
      commit(cands, await evaluate(cands, ctx));
      if (!state.store.has(id)) { setStatus(`#${id} is already fixed: removed from the list`); state.currentId = null; }
      else if (state.store.size !== had) setStatus(`Re-checked #${id}: list updated`);
    } catch (err) { log.warn('re-check on open failed', err); }
  }
  function step(dir) {
    const v = state.view;
    if (!v.length) return;
    let i = v.findIndex(e => e.id === state.currentId);
    i = i === -1 ? (dir > 0 ? 0 : v.length - 1) : (i + dir + v.length) % v.length;
    state.revealCurrent = true;
    return goTo(v[i]);
  }
  async function clearHighlights() {
    state.store.clear(); state.visited.clear(); state.currentId = null; recent.clear(); liveBefore = null;
    await sdk.Map.removeAllFeaturesFromLayer({ layerName: HALO_LAYER });
    await refreshView();
    saveResults();
    setStatus('Highlights cleared');
  }

  // ------------------------------------- OPTIONAL, UNOFFICIAL: background map problems
  // The SDK only returns map problems that WME has already loaded for the screen. This optional scan instead asks the same
  // WME feature service WME itself uses (read-only GET, your own session) for each box of the chosen area, so the map never
  // has to move. It is undocumented and can break after any WME update; the SDK sweep above stays the supported route.
  const MP_LAYER = 'segment-validator-mp';
  const MP_TYPES = { 1: 'Crooked segment', 17: 'Segment without details', 50: 'Parking lot as point', 101: 'Driving direction mismatch',
    102: 'Missing junction', 103: 'Missing road', 104: 'Cross roads junction missing', 105: 'Road type mismatch',
    106: 'Restricted turn might be allowed', 200: 'Turn problem', 300: 'Road closure' };
  const bg = { path: null, running: false, cancel: false, points: new Map(), errors: 0, requests: 0 };
  const mpName = o => MP_TYPES[o.subType] || (o.type === 'turnProblem' ? 'Turn problem' : `Problem type ${o.subType ?? o.type ?? '?'}`);
  function featuresPathFromPerf() {                 // WME has already called its own service: reuse that exact path (it differs per region)
    try {
      for (const e of performance.getEntriesByType('resource').reverse()) {
        const m = /^https?:\/\/[^/]+(\/[^?#]*\/app\/Features)(?:[?#]|$)/i.exec(e.name);
        if (m) return m[1];
      }
    } catch (e) { /* ignore */ }
    return null;
  }
  async function bgFetch(path, bbox) {
    const url = `${location.origin}${path}?language=en&problemFilter=3%2C3&mapComments=false&bbox=${bbox.map(v => v.toFixed(6)).join('%2C')}`;
    bg.requests++;
    const r = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }
  async function resolveFeaturesPath() {
    if (bg.path) return bg.path;
    const cands = [...new Set([featuresPathFromPerf(), '/Descartes/app/Features', '/row-Descartes/app/Features', '/il-Descartes/app/Features'].filter(Boolean))];
    for (const c of cands) {
      try {
        const j = await bgFetch(c, [0, 0, 0.001, 0.001]);
        if (j && typeof j === 'object') { bg.path = c; log.info(`map problem service found: ${c}`); return c; }
      } catch (e) { log.info(`map problem service ${c} not usable: ${e.message}`); }
    }
    throw new Error('WME feature service not found');
  }
  function renderMpTypes() {
    if (!ui.mpTypes) return;
    const keys = [...new Set([...Object.keys(state.mpSeen), ...state.mpHidden])].sort();
    ui.mpTypes.textContent = '';
    if (!keys.length) ui.mpTypes.append(h('div', { textContent: 'Types appear here after the first scan that sees map problems.', style: 'font-size:12px;color:var(--wsv-muted)' }));
    for (const k of keys) {
      const cb = h('input', { type: 'checkbox', checked: !mpHide(k) });
      cb.onchange = () => { state.mpHidden = cb.checked ? state.mpHidden.filter(x => x !== k) : [...new Set([...state.mpHidden, k])]; persistSoon(); renderMp(); run(); };
      ui.mpTypes.append(h('label', { style: 'display:block;font-size:12px' }, cb, ' ' + k.charAt(0).toUpperCase() + k.slice(1)));
    }
  }
  async function renderMp() {
    const pts = [...bg.points.values()].filter(o => !mpHide(mpKey(mpName(o))));
    try {
      await sdk.Map.removeAllFeaturesFromLayer({ layerName: MP_LAYER });
      if (pts.length) await sdk.Map.addFeaturesToLayer({ layerName: MP_LAYER, features: pts.slice(0, 3000).map(o => ({
        type: 'Feature', id: `mp-${o.id}`, geometry: { type: 'Point', coordinates: [o.lon, o.lat] }, properties: { tip: `${mpName(o)} (#${o.id})` } })) });
    } catch (e) { warnOnce('mp-draw', e); }
    if (!ui.mpList) return;
    ui.mpList.textContent = '';
    const counts = {};
    pts.forEach(o => { const n = mpName(o); counts[n] = (counts[n] || 0) + 1; });
    ui.mpList.append(h('div', { style: 'padding:3px 4px;background:var(--wsv-sub);border-bottom:1px solid var(--wsv-line);font-size:11px', textContent:
      `${pts.length} open map problems` + (pts.length ? ': ' + Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ×${v}`).join(', ') : '') }));
    pts.sort((a, b) => String(mpName(a)).localeCompare(mpName(b)) || a.id - b.id).slice(0, 500).forEach(o => {
      const row = h('div', { textContent: `#${o.id}  ${mpName(o)}`, title: 'Click to go there',
        style: 'padding:3px 4px;border-left:6px solid #E00;border-bottom:1px solid var(--wsv-line);cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis' });
      row.onclick = async () => {
        if (state.highlightOnly) return;
        try {
          const cur = await sdk.Map.getZoomLevel();
          await sdk.Map.setMapCenter({ lonLat: { lon: o.lon, lat: o.lat }, zoomLevel: clampZoom(Math.max(cur, state.zoomTo)) });
        } catch (e) { log.warn('go to map problem', e); }
      };
      ui.mpList.append(row);
    });
  }
  async function bgScan() {
    if (bg.running) { bg.cancel = true; setBg('Stopping...'); return; }
    let areas = state.scope === 'area' ? areasForKey() : [];
    if (!areas.length) {                            // no area chosen: use what is on screen
      const e = await sdk.Map.getMapExtent();
      areas = [mkArea({ type: 'Polygon', coordinates: [[[e[0], e[1]], [e[2], e[1]], [e[2], e[3]], [e[0], e[3]], [e[0], e[1]]]] }, 'Screen')];
    }
    bg.running = true; bg.cancel = false; bg.errors = 0; bg.requests = 0; bg.points.clear();
    ui.bgBtn.textContent = 'Stop';
    const t0 = Date.now();
    const mmss = ms => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
    try {
      const path = await resolveFeaturesPath();
      const CELL = 0.05, queue = [];
      const bb = areas.reduce((b, a) => [Math.min(b[0], a.bbox[0]), Math.min(b[1], a.bbox[1]), Math.max(b[2], a.bbox[2]), Math.max(b[3], a.bbox[3])], [180, 90, -180, -90]);
      for (let y = bb[1]; y < bb[3]; y += CELL) for (let x = bb[0]; x < bb[2]; x += CELL) {
        const t = [x, y, x + CELL, y + CELL];
        if (areas.some(a => bboxHit(t, a.bbox) && tileTouches(t, a))) queue.push({ t, d: 0 });
      }
      let total = queue.length, done = 0;
      log.info(`background map problem scan: ${total} boxes`);
      if (total > 400 && !window.confirm(`This area needs about ${total} requests. Continue?`)) return;
      const worker = async () => {
        while (queue.length && !bg.cancel) {
          const { t, d } = queue.shift();
          try {
            const j = await bgFetch(path, t);
            const objs = (j && j.problems && j.problems.objects) || [];
            if (objs.length >= 500 && d < 4) {      // the service caps a reply at 500: split the box and ask again
              const mx = (t[0] + t[2]) / 2, my = (t[1] + t[3]) / 2;
              queue.unshift({ t: [t[0], t[1], mx, my], d: d + 1 }, { t: [mx, t[1], t[2], my], d: d + 1 },
                { t: [t[0], my, mx, t[3]], d: d + 1 }, { t: [mx, my, t[2], t[3]], d: d + 1 });
              total += 4;
            } else {
              if (objs.length >= 500) log.warn('map problem box still full at the smallest size: some may be missing');
              for (const o of objs) {
                const c = o && o.geometry && o.geometry.coordinates;
                if (!c || o.open === false) continue;
                if (areas.some(a => polygonContains(c, a.geometry))) { bg.points.set(o.id, { id: o.id, lon: c[0], lat: c[1], subType: o.subType, type: o.type }); mpSeenNote(mpKey(mpName(o))); }
              }
            }
          } catch (e) {
            if (++bg.errors >= 5) { bg.cancel = true; bg.failed = e.message; }
            log.warn(`map problem request failed (${e.message})`);
          }
          done++;
          const el = Date.now() - t0;
          ui.bgBar.firstChild.style.width = `${Math.min(100, Math.round(done / total * 100))}%`;
          setBg(`${done}/${total} boxes · elapsed ${mmss(el)} · about ${mmss(el / done * Math.max(0, total - done))} left · ${bg.points.size} open problems`);
          await sleep(150);
        }
      };
      await Promise.all([worker(), worker()]);
      await renderMp();
      const msg = bg.failed ? `Stopped: the service failed (${bg.failed}). Use "Sweep area" instead.` : `${bg.cancel ? 'Stopped' : 'Done'} in ${mmss(Date.now() - t0)} · ${bg.points.size} open problems · ${bg.requests} requests`;
      setBg(msg);
      log.info(`background map problem scan: ${msg}`);
      if (!bg.cancel) ui.bgBar.firstChild.style.width = '100%';
    } catch (e) {
      log.error('background map problem scan failed', e);
      setBg(`Failed: ${e.message}. Use "Sweep area" (official SDK) instead.`);
    } finally { bg.running = false; bg.cancel = false; bg.failed = null; ui.bgBtn.textContent = 'Scan map problems'; }
  }
  const setBg = t => { if (ui.bgStatus) ui.bgStatus.textContent = t; };

  // -------------------------------------------- export CSV and separate list window
  const roadTypeName = id => (state.roadTypeNames && state.roadTypeNames.get(id)) || String(id);
  function permalinkFor(lon, lat, segId) {
    const u = new URL(location.href), q = u.searchParams;
    q.set('lon', Number(lon).toFixed(6)); q.set('lat', Number(lat).toFixed(6)); q.set('zoomLevel', '19');
    if (segId != null) q.set('segments', String(segId)); else q.delete('segments');
    return `${u.origin}${u.pathname}?${q.toString()}`;
  }
  const exportRows = () => [
    ...state.view.map(e => ({ e, segment_id: e.id, severity: SEV_NAME[e.sev].replace(/s$/, ''), rule_ids: e.vis.join(' '),
      issues: e.vis.map(id => RULE_BY_ID[id].label).join('; '), road_type: roadTypeName(e.rt),
      lon: e.mid[0].toFixed(6), lat: e.mid[1].toFixed(6), link: permalinkFor(e.mid[0], e.mid[1], e.id),
      road_type_id: e.rt, geometry: JSON.stringify(e.geometry.coordinates.map(c => [+c[0].toFixed(6), +c[1].toFixed(6)])) })),
    ...[...bg.points.values()].map(o => ({ e: null, segment_id: '', severity: 'Map problem', rule_ids: 'MAP_PROBLEM', issues: `${mpName(o)} (#${o.id})`,
      road_type: '', lon: o.lon.toFixed(6), lat: o.lat.toFixed(6), link: permalinkFor(o.lon, o.lat, null) })),
  ];
  const CSV_COLS = ['segment_id', 'severity', 'rule_ids', 'issues', 'road_type', 'lon', 'lat', 'link', 'road_type_id', 'geometry'];
  function toCsv(rows) {
    const esc = v => { const t = String(v ?? ''); return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
    return '﻿' + [CSV_COLS.join(','), ...rows.map(r => CSV_COLS.map(c => esc(r[c])).join(','))].join('\r\n');   // BOM so Excel reads UTF-8
  }
  function exportCsv() {
    const rows = exportRows();
    if (!rows.length) return setStatus('Nothing to export.');
    const d = new Date(), p2 = n => String(n).padStart(2, '0');
    const name = `segment-validator-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}.csv`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([toCsv(rows)], { type: 'text/csv;charset=utf-8' }));
    a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    setStatus(`Exported ${rows.length} rows to ${name}`);
    log.info(`exported ${rows.length} rows to CSV (current filters applied)`);
  }
  let listWin = null, lwTimer = 0, lwFilter = '', lwSort = { key: 'severity', dir: 1 };
  const paintListWindowSoon = () => { if (!listWin || listWin.closed) return; clearTimeout(lwTimer); lwTimer = setTimeout(() => paintListWindow(), 800); };
  function openListWindow() {
    if (listWin && !listWin.closed) { listWin.focus(); return paintListWindow(true); }
    listWin = window.open('', 'wmesv-list', 'width=1100,height=760');
    if (!listWin) return setStatus('The browser blocked the pop-up. Allow pop-ups for this site, then press the button again.');
    paintListWindow(true);
  }
  function paintListWindow(rebuild) {
    const w = listWin;
    if (!w || w.closed) return;
    const d = w.document;
    const mk = (tag, props = {}, ...kids) => { const el = d.createElement(tag); Object.assign(el, props); el.append(...kids); return el; };
    if (rebuild || !d.getElementById('wmesv-root')) {
      d.title = 'Segment Validator list';
      d.head.textContent = ''; d.body.textContent = '';
      d.documentElement.className = 'wsv-win';
      d.documentElement.dataset.wsvTheme = themeName();
      d.head.append(mk('style', { textContent: THEME_CSS }));
      d.head.append(mk('style', { textContent: 'body{font:13px system-ui,sans-serif;margin:0}#bar{position:sticky;top:0;z-index:2;background:var(--wsv-card);padding:8px;border-bottom:1px solid var(--wsv-border);display:flex;gap:8px;align-items:center;flex-wrap:wrap}table{border-collapse:collapse;width:100%}th{position:sticky;top:46px;background:var(--wsv-sub);cursor:pointer;text-align:left;padding:4px 8px;border-bottom:1px solid var(--wsv-border);user-select:none}td{padding:3px 8px;border-bottom:1px solid var(--wsv-line)}tr.r{cursor:pointer}tr.r:hover{background:var(--wsv-hover)}.sev{display:inline-block;font-weight:bold;color:#fff;border-radius:3px;padding:1px 6px}input,button{background:var(--wsv-btn);color:var(--wsv-text);border:1px solid var(--wsv-border);border-radius:5px;padding:3px 8px}' }));
      const inp = mk('input', { placeholder: 'Filter text...', value: lwFilter });
      inp.style.width = '220px';
      inp.oninput = () => { lwFilter = inp.value.toLowerCase(); paintListWindow(); };
      const heads = [['severity', 'Severity'], ['segment_id', 'Segment'], ['issues', 'Issues'], ['road_type', 'Road type'], ['lon', 'Lon, lat']];
      const tr = mk('tr');
      heads.forEach(([k, t]) => { const th = mk('th', { textContent: t }); th.onclick = () => { lwSort = { key: k, dir: lwSort.key === k ? -lwSort.dir : 1 }; paintListWindow(); }; tr.append(th); });
      d.body.append(mk('div', { id: 'wmesv-root' },
        mk('div', { id: 'bar' }, mk('b', { id: 'wmesv-count' }), inp,
          mk('button', { textContent: 'Refresh', onclick: () => paintListWindow() }),
          mk('button', { textContent: 'Export CSV', onclick: exportCsv }),
          mk('span', { textContent: 'Click a row to jump to it in the editor. Updates after each scan.', style: 'color:var(--wsv-muted)' })),
        mk('table', {}, mk('thead', {}, tr), mk('tbody', { id: 'wmesv-body' }))));
    }
    const sevRank = r => (r.severity === 'Map problem' ? 0 : RANK[Object.keys(SEV_NAME).find(k => SEV_NAME[k].startsWith(r.severity))] || 0);
    let rows = exportRows().filter(r => !lwFilter || `${r.segment_id} ${r.severity} ${r.issues} ${r.road_type}`.toLowerCase().includes(lwFilter));
    const { key, dir } = lwSort;
    rows.sort((a, b) => dir * (key === 'severity' ? sevRank(b) - sevRank(a) || (a.segment_id || 0) - (b.segment_id || 0)
      : key === 'segment_id' || key === 'lon' ? Number(a[key] || 0) - Number(b[key] || 0) : String(a[key]).localeCompare(String(b[key]))));
    const total = rows.length;
    rows = rows.slice(0, 4000);
    d.getElementById('wmesv-count').textContent = `${total} items${total > rows.length ? ` (showing ${rows.length})` : ''}`;
    const body = d.getElementById('wmesv-body');
    body.textContent = '';
    const frag = d.createDocumentFragment();
    for (const r of rows) {
      const sevKey = Object.keys(SEV_NAME).find(k => SEV_NAME[k].startsWith(r.severity));
      const tr = mk('tr', { className: r.e ? 'r' : '' },
        mk('td', {}, mk('span', { className: 'sev', textContent: r.severity, style: `background:${sevKey ? PALETTE[sevKey] : '#E00'}` })),
        mk('td', { textContent: r.segment_id }), mk('td', { textContent: r.issues }), mk('td', { textContent: r.road_type }),
        mk('td', { textContent: `${r.lon}, ${r.lat}` }));
      if (r.e) tr.onclick = () => goTo(r.e);
      frag.append(tr);
    }
    body.append(frag);
  }

  // ------------------------------------------------------------ places: scan, list, map
  const PLACE_LAYER = 'segment-validator-places';
  const setPStatus = t => { if (ui.pStatus) ui.pStatus.textContent = t; };
  const addrCache = new Map();                      // venueId -> { t, a }: addresses are read one by one, so keep them for a while
  async function placeAddress(id) {
    const c = addrCache.get(id);
    if (c && Date.now() - c.t < 120000) return c.a;
    const a = await sdk.DataModel.Venues.getAddress({ venueId: String(id) });
    addrCache.set(id, { t: Date.now(), a });
    return a;
  }
  let ptoken = 0, extLogged = false;
  async function scanPlaces(extentArg) {
    if (!state.placesOn) return;
    const mine = ++ptoken;
    setPStatus('Scanning places...');
    try {
      const extent = extentArg || await sdk.Map.getMapExtent();
      const all = await sdk.DataModel.Venues.getAll();
      state.viewExt = extent;
      if (mine !== ptoken) return;
      if (!all.length) return setPStatus('No places loaded here. Zoom in or pan.');
      const inView = v => { const m = placeMid(v); return !!m && m[0] >= extent[0] && m[0] <= extent[2] && m[1] >= extent[1] && m[1] <= extent[3]; };
      let cands;
      if (state.scope === 'viewport') cands = all.filter(inView);
      else {
        const areas = areasForKey();
        const alsoView = state.alsoView && !state.sweeping;
        if (!areas.length && !alsoView) return setPStatus('That area is not available. Pick another, or import a polygon.');
        cands = (state.limitToViewport ? all.filter(inView) : all).filter(v => {
          const m = placeMid(v);
          return !!m && areas.some(a => m[0] >= a.bbox[0] && m[0] <= a.bbox[2] && m[1] >= a.bbox[1] && m[1] <= a.bbox[3] && polygonContains(m, a.geometry));
        });
        if (alsoView) {
          const seen = new Set(cands);
          all.forEach(v => { if (!seen.has(v) && inView(v)) cands.push(v); });
        }
      }
      const rules = allPRules().filter(r => state.pRules[r.id]);
      if (!rules.length) { state.pstore.clear(); await renderPlaces(); return setPStatus('No place rules ticked.'); }
      if (!state.accumulate) state.pstore.clear();
      if (!extLogged) { const w = all.find(v => (v.externalProviderIds || []).length); if (w) { extLogged = true; log.info(`place sample: externalProviderIds=${fmt(w.externalProviderIds).slice(0, 200)} images=${fmt((w.images || []).slice(0, 1)).slice(0, 200)}`); } }
      const addrs = new Map();
      if (rules.some(r => r.needAddr)) {
        await pool(cands, 8, async v => { try { addrs.set(v.id, await placeAddress(v.id)); } catch (e) { warnOnce('venue-address', e); } });
        if (mine !== ptoken) return;
      }
      const dupLink = new Set(), dupNear = new Set();
      if (state.pRules.P_DUP_LINK) {
        const by = new Map();
        for (const v of all) for (const e of v.externalProviderIds || []) { if (!by.has(e)) by.set(e, []); by.get(e).push(v.id); }
        for (const ids of by.values()) if (ids.length > 1) ids.forEach(i => dupLink.add(i));
      }
      if (state.pRules.P_DUP_NEAR) {
        const by = new Map();
        for (const v of all) { const n = normName(v.name); if (n && !v.isResidential) { if (!by.has(n)) by.set(n, []); by.get(n).push(v); } }
        for (const g of by.values()) {
          if (g.length < 2) continue;
          for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) {
            const a = placeMid(g[i]), b = placeMid(g[j]);
            if (a && b && distM({ lon: a[0], lat: a[1] }, b) < 30) { dupNear.add(g[i].id); dupNear.add(g[j].id); }
          }
        }
      }
      for (const v of cands) {
        const m = placeMid(v);
        if (!m) continue;
        const x = { addr: addrs.get(v.id), dupLink, dupNear };
        const hits = [];
        for (const r of rules) {
          if (r.needAddr && !x.addr) continue;
          try { if (r.test(v, x)) hits.push(r.id); } catch (e) { warnOnce(r.id, e); }
        }
        if (hits.length) state.pstore.set(v.id, { id: v.id, mid: m, name: (v.name || '').trim(), exts: v.externalProviderIds || [], hits });
        else state.pstore.delete(v.id);
      }
      try { googlePass(extent); } catch (e) { warnOnce('google-pass', e); }
      await renderPlaces();
      setPStatus(`Scanned ${cands.length} places · ${state.pview.length} with issues`);
    } catch (e) { log.error('place scan failed', e); setPStatus('Place scan error, copy the debug log'); }
  }
  // ---- Google places that WME itself has loaded (W.model.googlePlaces, the layer you see in WME). Read only, kept in memory,
  // never saved or sent anywhere. This is WME internals, not the SDK: it can stop working after a WME update (then it just does nothing).
  let gpLogged = false;
  function googlePass(extent) {
    for (const k of [...state.pstore.keys()]) if (String(k).startsWith('g:')) state.pstore.delete(k);
    if (!(state.pRules.G_CLOSED_LINKED || state.pRules.G_TEMP_LINKED || state.pRules.G_NOT_IN_WAZE)) return;
    const mdl = window.W && W.model && W.model.googlePlaces;
    if (!mdl || typeof mdl.getObjectArray !== 'function') return warnOnce('gp-missing', 'W.model.googlePlaces not found: Google place checks skipped');
    const A = o => (o && (o.attributes || (o.getAttributes && o.getAttributes()))) || o || {};
    const nameOf = a => {
      const d = a.displayNames;
      const t = x => (typeof x === 'string' ? x : x && (x.text || x.name || x.displayName)) || '';
      if (Array.isArray(d)) return t(d[0]);
      if (typeof d === 'string') return d;
      if (d && typeof d === 'object') return t(d) || t(Object.values(d)[0]);
      return '';
    };
    const arr = mdl.getObjectArray() || [];
    if (!gpLogged && arr.length) { gpLogged = true; const a0 = A(arr[0]); log.info(`google places in WME: ${arr.length}; fields: ${Object.keys(a0).join(',')}; businessStatus=${fmt(a0.businessStatus)} linked=${fmt(a0.linkedWazeVenueIds)} displayNames=${fmt(a0.displayNames).slice(0, 120)}`); }
    const areas = state.scope === 'viewport' ? null : areasForKey();
    // Google POI Checker says on the page what it covers. Absent (not installed or not started): we check as before.
    const gpc = state.deferGoogle ? String(document.documentElement.getAttribute('data-gpc-covers') || '').split(',') : [];
    let kept = 0;
    for (const o of arr) {
      const a = A(o), geo = a.geoJSONGeometry;
      const mid = geo && geo.coordinates ? placeMid({ geometry: geo }) : null;
      if (!mid) continue;
      if (areas) {
        const inExt = mid[0] >= extent[0] && mid[0] <= extent[2] && mid[1] >= extent[1] && mid[1] <= extent[3];
        const inArea = areas.some(ar => mid[0] >= ar.bbox[0] && mid[0] <= ar.bbox[2] && mid[1] >= ar.bbox[1] && mid[1] <= ar.bbox[3] && polygonContains(mid, ar.geometry));
        if (!(inArea && (!state.limitToViewport || inExt)) && !(state.alsoView && !state.sweeping && inExt)) continue;
      }
      else if (!(mid[0] >= extent[0] && mid[0] <= extent[2] && mid[1] >= extent[1] && mid[1] <= extent[3])) continue;
      const linked = Array.isArray(a.linkedWazeVenueIds) ? a.linkedWazeVenueIds : [];
      const st = String(a.businessStatus == null ? '' : a.businessStatus).toUpperCase();
      const perm = /PERMANENT/.test(st), temp = /TEMPOR/.test(st);
      const hits = [];
      if (linked.length && perm && state.pRules.G_CLOSED_LINKED && !gpc.includes('closed')) hits.push('G_CLOSED_LINKED');
      if (linked.length && temp && state.pRules.G_TEMP_LINKED && !gpc.includes('temp')) hits.push('G_TEMP_LINKED');
      if (!linked.length && !perm && !temp && state.pRules.G_NOT_IN_WAZE) hits.push('G_NOT_IN_WAZE');
      if (!hits.length) continue;
      const gid = String(a.id == null ? o.id : a.id);
      state.pstore.set(`g:${gid}`, { id: `g:${gid}`, isG: true, gid, linked, mid, name: `Google: ${nameOf(a) || '(no name)'}`, exts: [gid], hits });
      kept++;
    }
    if (kept) log.info(`google places flagged: ${kept} of ${arr.length} loaded by WME`);
  }
  function visiblePlaces(skipRule) {
    let a = [];
    for (const e of state.pstore.values()) {
      const vis = e.hits.filter(id => state.pRules[id] && PRULE_BY_ID[id]);
      if (!vis.length) continue;
      a.push({ ...e, vis, sev: vis.reduce((w, id) => (RANK[TIER[PRULE_BY_ID[id].sev]] > RANK[w] ? TIER[PRULE_BY_ID[id].sev] : w), 'note') });
    }
    if (state.scope === 'area') {
      const areas = areasForKey();
      const x = state.alsoView && !state.sweeping ? state.viewExt : null;
      a = a.filter(e => areas.some(ar => e.mid[0] >= ar.bbox[0] && e.mid[0] <= ar.bbox[2] && e.mid[1] >= ar.bbox[1] && e.mid[1] <= ar.bbox[3] && polygonContains(e.mid, ar.geometry))
        || (!!x && e.mid[0] >= x[0] && e.mid[0] <= x[2] && e.mid[1] >= x[1] && e.mid[1] <= x[3]));
    }
    if (state.pSev !== 'all') a = a.filter(e => e.sev === state.pSev);
    if (state.pMark === 'unmarked') a = a.filter(e => !state.placeTags[e.id]);
    else if (state.pMark !== 'all') a = a.filter(e => state.placeTags[e.id] === state.pMark);
    const q = (state.pQ || '').trim().toLowerCase();
    if (q) a = a.filter(e => `${e.name} ${e.id}`.toLowerCase().includes(q));
    if (!skipRule && state.pRuleF !== 'all') a = a.filter(e => e.vis.includes(state.pRuleF));
    if (state.pSort === 'name') a.sort((x, y) => String(x.name).localeCompare(String(y.name)));
    else if (state.pSort === 'issues') a.sort((x, y) => y.vis.length - x.vis.length || RANK[y.sev] - RANK[x.sev] || String(x.name).localeCompare(String(y.name)));
    else a.sort((x, y) => RANK[y.sev] - RANK[x.sev] || String(x.name).localeCompare(String(y.name)));
    return a;
  }
  function googleLinkFor(e) {                        // opens Google Maps so YOU can look at reviews and recent photos; nothing is copied
    const q = encodeURIComponent(e.name || `${e.mid[1]},${e.mid[0]}`);
    const m = (e.exts || []).join(' ').match(/ChIJ[\w-]{10,}/);
    if (m) return `https://www.google.com/maps/search/?api=1&query=${q}&query_place_id=${encodeURIComponent(m[0])}`;
    return `https://www.google.com/maps/search/${q}/@${e.mid[1].toFixed(6)},${e.mid[0].toFixed(6)},19z`;
  }
  const TAG_ORDER = [undefined, 'checked', 'closed', 'moved'];
  function cycleTag(id) {
    const cur = state.placeTags[id];
    const next = TAG_ORDER[(TAG_ORDER.indexOf(cur) + 1) % TAG_ORDER.length];
    if (next) state.placeTags[id] = next; else delete state.placeTags[id];
    kv.set(PTAGS_KEY, state.placeTags);
    return renderPlaces();
  }
  async function renderPlaces() {
    state.pview = visiblePlaces();
    try {
      await sdk.Map.removeAllFeaturesFromLayer({ layerName: PLACE_LAYER });
      if (state.placesOn && state.pview.length) await sdk.Map.addFeaturesToLayer({ layerName: PLACE_LAYER, features: state.pview.slice(0, 3000).map(e => ({
        type: 'Feature', id: `pl-${e.id}`, geometry: { type: 'Point', coordinates: e.mid },
        properties: { sev: e.sev, tag: state.placeTags[e.id] || '', cur: e.id === state.pCur, tip: `${e.name || '(no name)'}: ${e.vis.map(id => PRULE_BY_ID[id].label).join('; ')}` } })) });
    } catch (err) { warnOnce('place-draw', err); }
    renderPlaceList();
  }
  const SEVWORD = { error: 'Error', warning: 'Warning', note: 'Note' };
  const pOpen = new Set();                           // place ids whose issue tags are expanded
  let pAllOpen = false;
  function renderPlaceList() {
    if (!ui.pList) return;
    const v = state.pview, n = sev => v.filter(e => e.sev === sev).length;
    const marked = k => v.filter(e => state.placeTags[e.id] === k).length;
    ui.pPos.textContent = `${v.length} places shown · ${n('error')} errors · ${n('warning')} warnings · ${n('note')} notes · marked: ${marked('checked')} checked, ${marked('closed')} closed, ${marked('moved')} moved`;
    refreshPlaceRuleFilter();
    const keep = ui.pList.scrollTop;
    ui.pList.textContent = '';
    const icons = { checked: '✓', closed: '✗', moved: '→' };
    if (!v.length) ui.pList.append(h('div', { textContent: state.pstore.size ? 'Nothing matches the filters above.' : 'No issues found (or not scanned yet).', style: 'padding:8px;color:var(--wsv-muted)' }));
    for (const e of v.slice(0, 300)) {
      const tag = state.placeTags[e.id];
      const row = h('div', { style: `padding:4px 6px;border-left:6px solid ${tag ? '#9e9e9e' : PALETTE[e.sev]};border-bottom:1px solid var(--wsv-border);cursor:pointer;` + (e.id === state.pCur ? 'background:var(--wsv-sel);' : '') + (tag ? 'opacity:.65;' : '') });
      const head = h('div', { style: 'display:flex;gap:4px;align-items:center' });
      const open = state.verbose || pAllOpen || pOpen.has(e.id);
      const arrow = h('button', { textContent: `${open ? '▾' : '▸'} ${e.vis.length}`, title: open ? 'Hide the issue tags' : 'Show the issue tags', style: `font-size:11px;padding:0 5px;color:#fff;background:${PALETTE[e.sev]};border:0;border-radius:3px;cursor:pointer` });
      arrow.onclick = ev => { ev.stopPropagation(); if (pAllOpen) { pAllOpen = false; v.forEach(x => { if (x.id !== e.id) pOpen.add(x.id); }); pOpen.delete(e.id); } else if (pOpen.has(e.id)) pOpen.delete(e.id); else pOpen.add(e.id); renderPlaceList(); };
      head.append(h('span', { textContent: `${icons[tag] || ''} ${e.name || '(no name)'}`, style: 'flex:1;font-weight:bold;word-break:break-word' }), arrow);
      const g = h('button', { textContent: 'G', title: 'Open in Google Maps to check reviews and recent photos', style: 'padding:0 5px' });
      g.onclick = ev => { ev.stopPropagation(); window.open(googleLinkFor(e), '_blank', 'noopener'); };
      const t = h('button', { textContent: tag ? `⚑ ${tag}` : '⚑', title: 'Mark: checked, closed, moved, then clear', style: 'padding:0 5px' });
      t.onclick = ev => { ev.stopPropagation(); cycleTag(e.id); };
      head.append(g, t);
      const issues = h('div', { style: 'margin-top:2px;display:flex;flex-wrap:wrap;gap:3px' });
      if (state.verbose) { issues.style.flexDirection = 'column'; issues.style.gap = '1px'; }
      for (const id of e.vis) issues.append(h('span', { textContent: state.verbose ? `\u2022 ${PRULE_BY_ID[id].label}${HINTS[id] ? ' \u2014 ' + HINTS[id] : ''}` : PRULE_BY_ID[id].label, title: PRULE_BY_ID[id].custom ? 'Custom check' : id, style: `font-size:11px;border:1px solid ${PALETTE[TIER[PRULE_BY_ID[id].sev]]};border-radius:3px;padding:0 4px;background:#fff` }));
      row.append(head);
      if (open) row.append(issues);
      row.onclick = () => goToPlace(e);
      ui.pList.append(row);
    }
    if (v.length > 300) ui.pList.append(h('div', { textContent: `Showing the first 300 of ${v.length}. Narrow with the filters, or Export CSV for all.`, style: 'padding:4px;color:var(--wsv-muted)' }));
    ui.pList.scrollTop = keep;
  }
  function refreshPlaceRuleFilter() {                // rule dropdown with live counts (counts ignore the rule filter itself)
    const sel = ui.pRuleSel;
    if (!sel) return;
    const base = visiblePlaces(true), cnt = {};
    base.forEach(e => e.vis.forEach(id => { cnt[id] = (cnt[id] || 0) + 1; }));
    sel.textContent = '';
    sel.append(new Option(`All rules (${base.length})`, 'all'));
    for (const r of allPRules()) if (state.pRules[r.id]) sel.append(new Option(`${r.custom ? '★ ' : ''}${r.label} (${cnt[r.id] || 0})`, r.id));
    if (![...sel.options].some(o => o.value === state.pRuleF)) state.pRuleF = 'all';
    sel.value = state.pRuleF;
  }
  async function goToPlace(e) {
    state.pCur = e.id;
    if (!state.highlightOnly) {
      try {
        const cur = await sdk.Map.getZoomLevel();
        await sdk.Map.setMapCenter({ lonLat: { lon: e.mid[0], lat: e.mid[1] }, zoomLevel: clampZoom(Math.max(cur, state.zoomTo)) });
      } catch (err) { log.warn('go to place', err); }
    }
    if (state.selectOnJump && (!e.isG || (e.linked && e.linked.length))) {
      await waitMapIdle();
      try { await sdk.Editing.setSelection({ selection: { ids: [String(e.isG ? e.linked[0] : e.id)], objectType: 'venue' } }); }
      catch (err) { log.info('place selection not applied', err && err.message); }
    }
    await renderPlaces();
  }
  function exportPlacesCsv() {
    const rows = state.pview.map(e => {
      const u = new URL(permalinkFor(e.mid[0], e.mid[1], null)); if (!e.isG) u.searchParams.set('venues', String(e.id));
      return { place_id: e.id, name: e.name, severity: SEV_NAME[e.sev].replace(/s$/, ''), rule_ids: e.vis.join(' '), issues: e.vis.map(id => PRULE_BY_ID[id].label).join('; '),
        mark: state.placeTags[e.id] || '', lon: e.mid[0].toFixed(6), lat: e.mid[1].toFixed(6), google_link: googleLinkFor(e), editor_link: u.toString() };
    });
    if (!rows.length) return setPStatus('Nothing to export.');
    const cols = ['place_id', 'name', 'severity', 'rule_ids', 'issues', 'mark', 'lon', 'lat', 'google_link', 'editor_link'];
    const esc = v => { const t = String(v ?? ''); return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
    const d = new Date(), p2 = n => String(n).padStart(2, '0');
    const name = `place-validator-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}.csv`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['﻿' + [cols.join(','), ...rows.map(r => cols.map(c => esc(r[c])).join(','))].join('\r\n')], { type: 'text/csv;charset=utf-8' }));
    a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    setPStatus(`Exported ${rows.length} places to ${name}`);
  }
  async function probeSuggestions() {                // what does this editor's SDK give us for "edit suggestions"? (is anything Google-place related?)
    const ES = sdk.DataModel && sdk.DataModel.EditSuggestions;
    if (!ES || typeof ES.getAll !== 'function') { log.warn('probe: DataModel.EditSuggestions.getAll is missing'); return setPStatus('Probe: EditSuggestions is not available. See Debug log.'); }
    const all = await ES.getAll();
    const by = k => all.reduce((o, e) => { const t = String(e[k]); o[t] = (o[t] || 0) + 1; return o; }, {});
    log.info(`probe suggestions: total=${all.length} bySource=${JSON.stringify(by('source'))} byStatus=${JSON.stringify(by('status'))}`);
    const sample = all.find(e => e.source === 'GEO') || all[0];
    if (sample) {
      log.info(`probe sample (${sample.source}): ${fmt(sample).slice(0, 900)}`);
      try { log.info(`probe sample changes: ${fmt(await ES.getEditSuggestionChanges({ editSuggestionId: sample.id })).slice(0, 900)}`); } catch (e) { log.warn('probe changes failed', e); }
    }
    setPStatus(`Probe: ${all.length} edit suggestions. Open the Debug log (Roads tab) and copy it.`);
  }
  async function testCustom(c, out) {               // dry run on the places loaded in view; nothing is saved
    out.textContent = 'Testing...';
    let r;
    try { r = compileCustom(c); } catch (e) { out.textContent = `Bad pattern: ${e.message}`; return false; }
    const ext = await sdk.Map.getMapExtent();
    const all = (await sdk.DataModel.Venues.getAll()).filter(v => { const m = placeMid(v); return m && m[0] >= ext[0] && m[0] <= ext[2] && m[1] >= ext[1] && m[1] <= ext[3]; });
    const addrs = new Map();
    if (r.needAddr) await pool(all, 8, async v => { try { addrs.set(v.id, await placeAddress(v.id)); } catch (e) { warnOnce('venue-address', e); } });
    const hit = all.filter(v => { if (r.needAddr && !addrs.get(v.id)) return false; try { return r.test(v, { addr: addrs.get(v.id) }); } catch (e) { return false; } });
    out.textContent = `${hit.length} of ${all.length} places in view would be flagged` + (hit.length ? `: ${hit.slice(0, 5).map(v => v.name || '(no name)').join(' | ')}${hit.length > 5 ? ' ...' : ''}` : '');
    return true;
  }
  function buildPlacesUi() {
    ui.pStatus = h('div', { style: 'margin:4px 0;color:var(--wsv-muted);font-size:12px;min-height:18px' });
    ui.pPos = h('div', { style: 'font-size:12px;margin-top:4px;color:var(--wsv-text)' });
    ui.pList = h('div', { style: 'position:relative;height:380px;min-height:120px;resize:vertical;overflow:auto;font-size:12px;border:1px solid var(--wsv-border);margin-top:4px;background:var(--wsv-sub)' });
    const rulesBox = rememberOpen(h('details', { className: 'wsv-card' }, h('summary', { textContent: 'Place rules', style: 'cursor:pointer;font-weight:bold' })), 'places:rules', false);
    const rulesList = h('div');
    const fillRules = () => {
      rulesList.textContent = '';
      for (const r of allPRules()) {
        const cb = h('input', { type: 'checkbox', checked: !!state.pRules[r.id] });
        cb.onchange = () => { state.pRules[r.id] = cb.checked; persistSoon(); if (cb.checked) scanPlaces(); else renderPlaces(); };
        rulesList.append(h('label', { style: 'display:block;font-size:12px' }, cb, ' ', h('span', { textContent: '● ', className: `wsv-dot-${TIER[r.sev]}`, style: `color:${PALETTE[TIER[r.sev]]}` }), (r.custom ? '★ ' : '') + r.label));
        if (r.id === 'P_OLD_IMAGE') {
          const yrs = h('input', { type: 'number', min: 1, max: 30, step: 1, value: state.staleYears, style: 'width:44px' });
          yrs.onchange = () => { state.staleYears = Math.min(30, Math.max(1, Number(yrs.value) || 3)); yrs.value = state.staleYears; persistSoon(); if (state.pRules.P_OLD_IMAGE) scanPlaces(); };
          rulesList.append(h('div', { style: 'margin:2px 0 4px 18px;font-size:11px' }, 'Old after (years): ', yrs));
        }
      }
    };
    fillRules();
    rulesBox.append(rulesList);

    // ---- custom checks editor
    const cbox = rememberOpen(h('details', { className: 'wsv-card' }, h('summary', { textContent: 'Custom checks (regex)', style: 'cursor:pointer;font-weight:bold' })), 'places:custom', false);
    const clist = h('div', { style: 'margin:4px 0' });
    const fillCustom = () => {
      clist.textContent = '';
      if (!state.pCustom.length) clist.append(h('div', { textContent: 'None yet.', style: 'color:var(--wsv-muted);font-size:12px' }));
      for (const c of state.pCustom) {
        const del = h('button', { textContent: '✕', title: 'Delete this check', style: 'padding:0 5px;margin-left:4px' });
        del.onclick = () => {
          state.pCustom = state.pCustom.filter(x => x.id !== c.id); delete state.pRules[c.id];
          kv.set(PCUSTOM_KEY, state.pCustom); persistSoon(); rebuildCustom(); fillRules(); fillCustom();
          for (const e of state.pstore.values()) e.hits = e.hits.filter(id => id !== c.id);
          renderPlaces();
        };
        const fl = (CFIELDS.find(f => f[0] === c.field) || [, c.field])[1];
        clist.append(h('div', { style: 'font-size:12px;border-bottom:1px solid var(--wsv-line);padding:2px 0' },
          h('b', { textContent: `★ ${c.label}` }), del,
          h('div', { textContent: `${fl} ${(COPS.find(o => o[0] === c.op) || [, c.op])[1]}${c.pattern && (c.op === 'matches' || c.op === 'nomatch') ? ` /${c.pattern}/${c.caseSensitive ? '' : 'i'}` : ''} · ${SEVWORD[TIER[c.sev]]}`, style: 'color:var(--wsv-muted);font-size:11px;word-break:break-all' })));
      }
    };
    fillCustom();
    const fLabel = h('input', { type: 'text', placeholder: 'Name of the check (shown in the list)', style: 'width:100%;box-sizing:border-box' });
    const fField = mkSelect(CFIELDS, 'name', () => {});
    const fOp = mkSelect(COPS, 'matches', () => { fPat.disabled = !(fOp.value === 'matches' || fOp.value === 'nomatch'); });
    const fPat = h('input', { type: 'text', placeholder: 'Regex, e.g. ^\\d+[A-Z]?$', style: 'width:100%;box-sizing:border-box;font-family:monospace' });
    const fSev = mkSelect([['warning', 'Warning'], ['error', 'Error'], ['note', 'Note']], 'warning', () => {});
    const fCase = h('input', { type: 'checkbox' });
    const fOut = h('div', { style: 'font-size:12px;color:var(--wsv-muted);margin-top:3px;word-break:break-word;min-height:16px' });
    const fPre = mkSelect(CPRESETS.map((p, i) => [String(i), p[0]]), '0', i => {
      const p = CPRESETS[Number(i)];
      if (!p || !p[1]) return;
      fLabel.value = p[0]; fField.value = p[1]; fOp.value = p[2]; fPat.value = p[3]; fSev.value = p[4]; fPat.disabled = false; fOut.textContent = '';
      fPre.value = '0';
    });
    const readForm = () => ({ id: `C_${Date.now().toString(36)}`, label: fLabel.value.trim(), field: fField.value, op: fOp.value, pattern: fPat.value, sev: fSev.value, caseSensitive: fCase.checked, on: true });
    const validForm = c => {
      if (!c.label) { fOut.textContent = 'Give the check a name.'; return false; }
      if ((c.op === 'matches' || c.op === 'nomatch') && !c.pattern) { fOut.textContent = 'Enter a pattern.'; return false; }
      try { compileCustom(c); } catch (e) { fOut.textContent = `Bad pattern: ${e.message}`; return false; }
      return true;
    };
    cbox.append(clist,
      h('div', { textContent: 'Add a check', style: 'font-weight:bold;font-size:12px;margin-top:4px' }),
      fPre, h('div', { style: 'margin-top:3px' }, fLabel),
      h('div', { style: 'margin-top:3px;font-size:12px' }, 'If ', fField, ' ', fOp),
      h('div', { style: 'margin-top:3px' }, fPat),
      h('div', { style: 'margin-top:3px;font-size:12px' }, 'Severity ', fSev, ' ', h('label', {}, fCase, ' case sensitive')),
      h('div', { style: 'margin-top:4px' },
        mkBtn('Test on places in view', () => { const c = readForm(); if (!validForm(c)) return; testCustom(c, fOut).catch(e => { fOut.textContent = 'Test failed, see Debug log'; log.error('custom test', e); }); }), ' ',
        mkBtn('Add check', () => {
          const c = readForm();
          if (!validForm(c)) return;
          state.pCustom.push(c); state.pRules[c.id] = true;
          kv.set(PCUSTOM_KEY, state.pCustom); persistSoon(); rebuildCustom(); fillRules(); fillCustom();
          fOut.textContent = `Added "${c.label}".`; fLabel.value = ''; fPat.value = '';
          if (state.placesOn) scanPlaces(); else setPStatus('Check added. Tick "Check places" to use it.');
        }, { style: 'font-weight:bold' })),
      fOut,
      h('div', { textContent: 'Regex is JavaScript style. "Wrong format" ignores empty values; use "is empty" for missing ones. Custom checks run on the same scan and show with ★.', style: 'font-size:11px;color:var(--wsv-muted);margin-top:3px' }));
    fPat.disabled = false;

    // ---- filters
    const fl = (label, el) => h('label', { style: 'display:inline-block;font-size:12px;margin:2px 8px 2px 0' }, label + ' ', el);
    const sevSel = mkSelect([['all', 'All'], ['error', 'Errors'], ['warning', 'Warnings'], ['note', 'Notes']], state.pSev, v => { state.pSev = v; persistSoon(); renderPlaces(); });
    ui.pRuleSel = h('select', { style: 'max-width:100%' });
    ui.pRuleSel.onchange = () => { state.pRuleF = ui.pRuleSel.value; persistSoon(); renderPlaces(); };
    const markSel = mkSelect([['all', 'All'], ['unmarked', 'Not marked yet'], ['checked', '✓ Checked'], ['closed', '✗ Closed'], ['moved', '→ Moved']], state.pMark, v => { state.pMark = v; persistSoon(); renderPlaces(); });
    const sortSel = mkSelect([['sev', 'Severity'], ['name', 'Name A-Z'], ['issues', 'Most issues']], state.pSort, v => { state.pSort = v; persistSoon(); renderPlaces(); });
    const q = h('input', { type: 'search', placeholder: 'Search name or ID', value: state.pQ, style: 'width:140px' });
    let qt = 0; q.oninput = () => { clearTimeout(qt); qt = setTimeout(() => { state.pQ = q.value; renderPlaces(); }, 250); };
    const reset = mkBtn('Reset filters', () => {
      state.pSev = 'all'; state.pRuleF = 'all'; state.pMark = 'all'; state.pSort = 'sev'; state.pQ = '';
      sevSel.value = 'all'; markSel.value = 'all'; sortSel.value = 'sev'; q.value = ''; persistSoon(); renderPlaces();
    });
    const filters = h('div', { className: 'wsv-card' },
      h('div', { textContent: 'Filter the list (also filters the map dots)', style: 'font-weight:bold;font-size:12px' }),
      fl('Severity', sevSel), fl('Marked', markSel), fl('Sort', sortSel),
      h('div', {}, fl('Rule', ui.pRuleSel)), h('div', {}, q, ' ', reset, ' ',
        mkBtn('Expand all', () => { pAllOpen = true; renderPlaceList(); }), ' ', mkBtn('Collapse all', () => { pAllOpen = false; pOpen.clear(); renderPlaceList(); })));

    const placeCard = h('div', { className: 'wsv-card' },
      mkCheck('Check places (adds a place scan to every scan and sweep)', state.placesOn, async v => {
        state.placesOn = v;
        if (v) await scanPlaces(); else { await sdk.Map.removeAllFeaturesFromLayer({ layerName: PLACE_LAYER }); setPStatus('Place check off'); }
      }),
      h('div', { style: 'font-size:11px;color:var(--wsv-muted)' }, 'Uses the Area chosen in the Roads tab. G opens Google Maps for you to look at reviews and photos; ⚑ marks a place checked, closed or moved.'),
      mkCheck('Leave closed linked places to Google POI Checker (only when it is running; press its Scan Venues)', state.deferGoogle, v => { state.deferGoogle = v; persistSoon(); if (state.placesOn) scanPlaces().catch(e => log.warn('place scan', e)); }),
      h('div', { style: 'margin-top:6px' }, mkBtn('Scan places', () => { if (!state.placesOn) return setPStatus('Tick "Check places" first.'); scanPlaces(); }, { style: 'font-weight:bold' }), ' ',
        mkBtn('Export CSV', exportPlacesCsv), ' ', mkBtn('Probe suggestions', () => probeSuggestions().catch(e => log.error('probe failed', e)), { title: 'Logs what the SDK offers as edit suggestions, for checking whether Google place suggestions are included' })),
    );
    return h('div', {}, placeCard, rulesBox, cbox, filters, ui.pStatus, ui.pPos, ui.pList);
  }

  // ------------------------------------------------------------------ theme (day / dark)
  // All panel colours are CSS variables; switching theme only changes data-wsv-theme on our own elements.
  const THEME_SEL = ':is(.wsv, #wmesv-edit-box, .wsv-win)';
  const THEME_CSS = `
${THEME_SEL} { color-scheme: light;
  --wsv-bg:#fff; --wsv-card:#fff; --wsv-sub:#f7f8fa; --wsv-text:#1f2328; --wsv-muted:#656b73; --wsv-border:#d5d7db; --wsv-line:#eaecef;
  --wsv-btn:#fff; --wsv-hover:#eef4fc; --wsv-sel:#e3f2fd; --wsv-accent:#0b5cbd; --wsv-warn:#a35f00; --wsv-track:#e0e0e0; --wsv-group:#455a64; }
${THEME_SEL}[data-wsv-theme="dark"] { color-scheme: dark;
  --wsv-bg:#202124; --wsv-card:#292a2e; --wsv-sub:#242529; --wsv-text:#e8eaed; --wsv-muted:#a3a8b0; --wsv-border:#46494f; --wsv-line:#383a40;
  --wsv-btn:#34363b; --wsv-hover:#3f4248; --wsv-sel:#1d3b5c; --wsv-accent:#1565c0; --wsv-warn:#ffb74d; --wsv-track:#45474d; --wsv-group:#546e7a; }
.wsv { background:var(--wsv-bg); color:var(--wsv-text); font-family:Rubik, "Open Sans", system-ui, sans-serif; font-size:12px; border-radius:8px; padding:6px; }
.wsv-head { display:flex; justify-content:space-between; align-items:flex-start; gap:8px; background:var(--wsv-accent); color:#fff; border-radius:8px; padding:9px 10px 12px; font-size:13px; font-weight:bold; }
.wsv-ver { font-size:10px; font-weight:normal; opacity:.85; }
.wsv .wsv-card { background:var(--wsv-card); border:1px solid var(--wsv-border); border-radius:8px; padding:8px 10px; margin-top:8px; }
.wsv summary { color:var(--wsv-text); }
.wsv label { color:var(--wsv-text); font-weight:500; margin-bottom:2px; }
.wsv button { background:var(--wsv-btn); color:var(--wsv-text); border:1px solid var(--wsv-border); border-radius:5px; padding:3px 8px; margin-bottom:2px; font:inherit; cursor:pointer; }
.wsv button:hover:not(:disabled) { background:var(--wsv-hover); }
.wsv button:disabled { opacity:.5; cursor:default; }
.wsv :is(select, textarea, input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=color]):not([type=file])) { background:var(--wsv-btn); color:var(--wsv-text); border:1px solid var(--wsv-border); border-radius:5px; padding:2px 4px; font-weight:normal; }
.wsv input:is([type=checkbox], [type=radio], [type=range]) { accent-color:var(--wsv-accent); }
.wsv input:disabled { opacity:.5; }
.wsv-tabs { display:flex; gap:4px; margin-top:8px; }
.wsv .wsv-tabs button { flex:1; padding:4px 0; font-weight:bold; }
.wsv .wsv-tabs button.on { background:var(--wsv-accent); border-color:var(--wsv-accent); color:#fff; }
.wsv[data-wsv-theme="dark"] [class^="wsv-dot-"] { filter:brightness(1.35) drop-shadow(0 0 1px rgba(255,255,255,.7)); }
.wsv-win { background:var(--wsv-bg); color:var(--wsv-text); }
`;
  const darkMedia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function wantDark() {
    if (state.theme === 'dark') return true;
    if (state.theme === 'day') return false;
    if (state.theme === 'time') {
      const now = new Date().getHours(), a = state.darkFrom, b = state.darkTo;
      return a < b ? now >= a && now < b : a > b && (now >= a || now < b);     // the second form runs past midnight
    }
    // auto: WME's own theme (or a dark-mode script) wins; otherwise follow the device
    const wz = document.documentElement.getAttribute('wz-theme') || (document.body && document.body.getAttribute('wz-theme'));
    if (wz === 'dark' || wz === 'light') return wz === 'dark';
    return !!(darkMedia && darkMedia.matches);
  }
  const themeName = () => (wantDark() ? 'dark' : 'day');
  let panelRoot = null;
  function applyTheme() {
    const name = themeName();
    for (const el of [panelRoot, document.getElementById('wmesv-edit-box')]) if (el) el.dataset.wsvTheme = name;
    try { if (listWin && !listWin.closed) listWin.document.documentElement.dataset.wsvTheme = name; } catch (e) { warnOnce('theme-window', e); }
  }
  function initTheme() {
    if (!document.getElementById('wmesv-theme')) document.head.append(h('style', { id: 'wmesv-theme', textContent: THEME_CSS }));
    if (darkMedia && darkMedia.addEventListener) darkMedia.addEventListener('change', applyTheme);
    const watch = new MutationObserver(applyTheme);
    for (const el of [document.documentElement, document.body]) watch.observe(el, { attributes: true, attributeFilter: ['wz-theme'] });
    setInterval(applyTheme, 60000);                  // for the "by time of day" choice
    document.addEventListener('visibilitychange', () => { if (!document.hidden) applyTheme(); });
  }
  function buildThemeSetting() {
    const hour = key => {
      const sel = mkSelect(Array.from({ length: 24 }, (_, i) => [String(i), `${String(i).padStart(2, '0')}:00`]), String(state[key]),
        v => { state[key] = Number(v); persistSoon(); applyTheme(); });
      return sel;
    };
    const times = h('div', { style: 'margin-top:5px' }, 'Dark from ', hour('darkFrom'), ' to ', hour('darkTo'));
    const showTimes = () => { times.style.display = state.theme === 'time' ? '' : 'none'; };
    const pick = mkSelect([['auto', 'Auto (follow WME / device)'], ['time', 'Auto by time of day'], ['day', '☀ Day'], ['dark', '☾ Dark']], state.theme,
      v => { state.theme = v; persistSoon(); showTimes(); applyTheme(); });
    showTimes();
    return h('div', { style: 'margin-top:6px' }, h('label', { style: 'display:block' }, 'Theme: ', pick), times);
  }

  // ------------------------------------------------------------------- UI
  const setStatus = t => { if (ui.status) ui.status.textContent = t; };
  function h(tag, props = {}, ...kids) {
    const e = document.createElement(tag);
    Object.assign(e, props);
    e.append(...kids);
    return e;
  }
  const mkSelect = (opts, value, onchange) => {
    const sel = h('select');
    opts.forEach(([v, t]) => sel.append(new Option(t, v)));
    sel.value = value;
    sel.onchange = () => onchange(sel.value);
    return sel;
  };
  const mkCheck = (label, checked, onchange) => {
    const cb = h('input', { type: 'checkbox', checked });
    cb.onchange = () => onchange(cb.checked);
    return h('label', { style: 'display:block;font-size:12px' }, cb, ' ', label);
  };
  const mkBtn = (label, onclick, props = {}) => h('button', { textContent: label, onclick, ...props });
  const mkCopyBtn = (label, getText) => {
    const b = h('button', { textContent: label });
    b.onclick = async () => {
      const ok = await copyText(await getText());
      b.textContent = ok ? 'Copied!' : 'Copy failed';
      setTimeout(() => { b.textContent = label; }, 1500);
    };
    return b;
  };
  const section = (title, open, ...kids) => rememberOpen(h('details', { className: 'wsv-card' }, h('summary', { textContent: title, style: 'cursor:pointer;font-weight:bold' }), ...kids), `sec:${title}`, open);

  function onRuleChange(changed) {                  // instant re-render from cache; slow rules need a fresh scan
    if (changed.some(id => state.rules[id])) {       // a newly ticked rule has no stored results yet: check what is loaded again
      setStatus('Rule switched on: scanning...');
      scan().catch(onScanError);
    } else refreshView();
  }
  function buildCategories() {
    const wrap = h('div');
    for (const [cat, title] of CATS) {
      const rules = RULES.filter(r => r.cat === cat);
      const boxes = [];
      const all = h('input', { type: 'checkbox' });
      const sync = () => {
        const n = rules.filter(r => state.rules[r.id]).length;
        all.checked = n === rules.length; all.indeterminate = n > 0 && n < rules.length;
      };
      all.onclick = e => e.stopPropagation();
      all.onchange = () => {
        rules.forEach((r, i) => { state.rules[r.id] = all.checked; boxes[i].checked = all.checked; });
        onRuleChange(rules.map(r => r.id));
      };
      const body = h('div', { style: 'margin-left:4px' });
      rules.forEach((r, i) => {
        const cb = h('input', { type: 'checkbox', checked: state.rules[r.id] });
        cb.onchange = () => { state.rules[r.id] = cb.checked; sync(); onRuleChange([r.id]); };
        boxes.push(cb);
        ruleBoxes[r.id] = cb;
        body.append(h('label', { style: 'display:block;font-size:12px' }, cb, ' ',
          h('span', { textContent: '\u25CF ', className: `wsv-dot-${TIER[r.sev]}`, style: `color:${PALETTE[TIER[r.sev]]}` }), r.label + (r.slow ? ' (slow)' : '')));
        if (r.id === 'NEAR_MISS') {
          const nm = h('input', { type: 'number', min: 1, max: 30, step: 1, value: state.nearMissM, style: 'width:48px' });
          nm.onchange = () => { state.nearMissM = Math.min(30, Math.max(1, Number(nm.value) || 5)); nm.value = state.nearMissM; nmLogged.clear(); if (state.rules.NEAR_MISS) run(); };
          body.append(h('div', { style: 'margin:2px 0 4px 18px;font-size:11px' }, 'Distance (m): ', nm, ' (1-30)'));
        }
        if (r.id === 'ABBREV') {
          const inp = h('input', { type: 'text', value: state.abbrevPattern, style: 'width:95%;font:11px monospace;margin:2px 0 4px 18px' });
          inp.onchange = () => { state.abbrevPattern = inp.value; run(); };
          body.append(inp);
        }
      });
      sync();
      wrap.append(rememberOpen(h('details', { style: 'margin-top:4px' },
        h('summary', { style: 'cursor:pointer' }, all, ' ', h('b', { textContent: title })), body), `cat:${cat}`, cat === 'info'));
    }
    return wrap;
  }

  async function ensureMpLayer() {
    try {
      if (!(await sdk.Map.isLayerVisible({ layerName: 'mapProblems' }))) {
        await sdk.Map.setLayerVisibility({ layerName: 'mapProblems', visibility: true });
        log.info('Map Problems layer switched on (WME only loads them while it is visible)');
      }
    } catch (e) { warnOnce('mp-layer', e); }
  }
  let useLightSettings = () => {};
  const switches = {}, ruleBoxes = {};              // checkboxes the "light settings" button changes
  const keep = (key, label) => { switches[key] = label.querySelector('input'); return label; };
  function buildUi(root) {
    ui.area = h('select', { style: 'max-width:100%' });
    ui.area.onchange = () => chooseArea(ui.area.value, true).catch(e => log.warn('area select', e));
    ui.scopeNote = h('div', { style: 'font-size:11px;color:var(--wsv-warn)' });
    ui.gapNote = h('div', { style: 'font-size:11px;color:var(--wsv-warn);margin:4px 0;display:none' });
    ui.here = h('div', { style: 'font-size:12px;font-weight:bold;margin-top:4px' });
    const drawBtn = mkBtn('Draw', async () => {
      setStatus('Draw the polygon on the map...');
      try {
        const poly = await sdk.Map.drawPolygon();
        if (!poly) return setStatus('Invalid polygon, try again.');
        state.polygons.push(mkArea(poly, `Drawn polygon ${state.polygons.length + 1}`));
        persistPolygons();
        buildAreaSelect();
        await chooseArea(`custom:${state.polygons.length - 1}`, false);
      } catch (e) { log.info('drawPolygon ended', e); setStatus('Drawing cancelled.'); }
    });
    ui.file = h('input', { type: 'file', accept: '.zip,.json,.geojson,.wkt,.txt,.csv', multiple: true, style: 'display:none' });
    ui.file.onchange = async () => {
      const files = [...(ui.file.files || [])];
      ui.file.value = '';
      if (!files.length) return;
      const before = state.polygons.length;
      let marked = 0, summary = '';
      for (const f of files) {
        try {
          if (await isResultsCsv(f)) {
            const r = await importResultsCsv(f);
            await refreshView(); saveResults();
            setStatus(`Restored ${r.added} issue(s) from ${f.name}${r.skipped ? ` (${r.skipped} rows skipped)` : ''}. Click an item to re-check it.`);
            continue;
          }
          setStatus(`Importing ${f.name}...`);
          const r = await importFile(f);
          marked += r.swept; summary = r.text;
        }
        catch (e) { log.error('import failed', f.name, e); setStatus(`Import failed: ${e.message}`); }
      }
      const added = state.polygons.length - before;
      if (added > 0) { persistPolygons(); buildAreaSelect(); await chooseArea(added === 1 ? `custom:${before}` : 'custom:all', true); }
      if (marked) await drawScopeOutline();
      if (added > 0 || marked) saveResults();
      if (summary) setStatus(summary);
    };
    const importBtn = mkBtn('Import', () => ui.file.click());
    ui.splitKm = h('input', { type: 'number', min: 1, max: 100, step: 1, value: 5, style: 'width:48px' });
    ui.splitReplace = h('input', { type: 'checkbox', checked: true });
    const splitBtn = mkBtn('Split area', async () => {
      const km = Math.max(1, Number(ui.splitKm.value) || 5);
      const parents = areasForKey().filter(a => a && a.geometry && a.geometry.coordinates && a.geometry.coordinates[0]);
      if (!parents.length) return setStatus('Pick an area that has a border first (Imported / drawn).');
      let editable = [];
      try { editable = await editablePolygons(); } catch (e) { log.warn('editable area', e); }
      const kids = [];
      parents.forEach(a => kids.push(...splitArea(a, km, editable).kids));
      if (!kids.length) return setStatus(editable.length ? 'No part of this area is inside your editable area: nothing to split.' : 'Nothing to split. Try a smaller size.');
      if (kids.length > 150 && !window.confirm(`This makes ${kids.length} cells. Continue?`)) return;
      const names = new Set(state.polygons.map(a => a.name));
      kids.forEach(k => { let n = k.name, i = 2; while (names.has(n)) n = `${k.name} (${i++})`; k.name = n; names.add(n); });
      if (ui.splitReplace.checked) state.polygons = state.polygons.filter(a => !parents.includes(a));
      const first = state.polygons.length;
      state.polygons.push(...kids);
      persistPolygons(); buildAreaSelect();
      await chooseArea(`custom:${first}`, true);
      setStatus(`Split into ${kids.length} cells of about ${km} km ${editable.length ? 'inside your editable area' : '(your editable area could not be read, so only the original border is used)'}. Pick a cell or "All" in the Area list to sweep.`);
    });
    const exportBtn = mkBtn('Export', exportPolygons, { title: 'Save your polygons as a GeoJSON file. Pick one in Area to export only that one.' });
    const clearPolyBtn = mkBtn('Clear', async () => {
      state.polygons = [];
      persistPolygons();
      buildAreaSelect();
      if (String(state.areaKey).startsWith('custom')) await chooseArea('viewport', false); else await drawScopeOutline();
    });
    ui.zoomSweep = h('input', { type: 'number', min: 12, max: 17, value: state.sweepZoom, style: 'width:44px' });
    ui.zoomSweep.onchange = () => { state.sweepZoom = Number(ui.zoomSweep.value) || 14; };
    ui.sweepBtn = mkBtn('Sweep area', () => toggleSweep().catch(e => { log.error('sweep failed', e); endSweep(); }));

    ui.sweepBtn2 = mkBtn('Sweep area', () => toggleSweep({ again: true }).catch(e => { log.error('sweep failed', e); endSweep(); }), { title: 'Visit the whole selected area screen by screen and check it again, even if it was swept before.' });
    ui.secLbl = h('span', { style: 'font-size:12px;margin:0 6px' });
    ui.pauseBtn = mkBtn('Pause', () => {
      if (!state.sweeping) return;
      state.sweepPaused = !state.sweepPaused;
      ui.pauseBtn.textContent = state.sweepPaused ? 'Resume' : 'Pause';
      if (state.sweepPaused) setStatus('Pausing after the current screen...');
    }, { disabled: true });
    ui.nudgeBtn = mkBtn('Refresh map', () => nudgeMap('button'));
    ui.sweepBar = h('div', { style: 'height:6px;background:var(--wsv-track);border-radius:3px;margin:4px 0;overflow:hidden' }, h('div', { style: 'height:6px;width:0;background:var(--wsv-accent)' }));
    ui.scanBtn = mkBtn('Scan Now', () => (state.scanWhole && state.scope === 'area' && areasForKey().length && !state.sweeping
      ? toggleSweep({ again: true }).catch(e => { log.error('sweep failed', e); endSweep(); })
      : scan({ force: true }).catch(onScanError)), { style: 'font-weight:bold;padding:3px 10px' });
    ui.recheckBtn = mkBtn('Re-check list', () => recheckList().catch(e => { log.error('re-check failed', e); setStatus('Re-check error, copy the debug log'); }),
      { title: 'Visit every listed issue and check it again. Fixed ones are removed, the rest stay.' });
    ui.status = h('div', { style: 'margin:6px 0;color:var(--wsv-muted);font-size:12px;min-height:30px' });

    ui.pos = h('span', { style: 'font-size:12px;margin:0 6px' });
    ui.list = h('div', { style: 'position:relative;height:360px;overflow:auto;font-size:12px;border:1px solid var(--wsv-border);margin-top:4px' });   // fixed height: the panel below never shifts
    const zoomInput = h('input', { type: 'number', min: 1, max: 30, value: state.zoomTo, style: 'width:48px' });
    zoomInput.onchange = () => { state.zoomTo = Number(zoomInput.value) || 17; };
    const filters = h('div', { style: 'margin-top:4px' },
      mkSelect([['severity', 'Sort: severity'], ['distance', 'Sort: distance'], ['id', 'Sort: segment id']], state.sortBy,
        v => { state.sortBy = v; refreshView(); }));
    ui.listOptSum = h('summary', { textContent: 'List options', style: 'cursor:pointer;font-size:12px' });
    const listOptions = rememberOpen(h('details', { style: 'margin-top:4px' }, ui.listOptSum,
      filters,
      mkCheck('Show issues under the address of the selected segment / place', state.editBox, v => { state.editBox = v; persistSoon(); paintEditBox(); }),
      mkCheck('Hide visited', state.hideVisited, v => { state.hideVisited = v; refreshView(); }),
      mkCheck('Detailed issues (one per line, with a hint)', state.verbose, v => { state.verbose = v; persistSoon(); refreshView(); if (typeof renderPlaceList === 'function') renderPlaceList(); }),
      h('div', { style: 'margin-top:4px;font-size:12px' }, 'Zoom to level ', zoomInput, ' (never zooms out)'),
      mkCheck('Select segment when jumping (hides this tab while selected)', state.selectOnJump, v => { state.selectOnJump = v; })), 'list:options', false);
    const results = section('Error list', true,
      listOptions,
      (ui.sevBox = h('div', { style: 'margin-top:4px' })),
      (ui.ruleBox = h('div', { style: 'margin-top:2px;max-height:96px;overflow:auto' })),
      h('div', { style: 'margin-top:4px' }, mkBtn('\u25C0 Prev', () => step(-1)), ui.pos, mkBtn('Next \u25B6', () => step(1))),
      ui.list,
      h('div', { style: 'margin-top:4px' },
        mkCopyBtn('Copy list', () => 'id\tseverity\trules\tlon\tlat\n' + state.view.map(e =>
          [e.id, e.sev, e.vis.join('|'), e.mid[0].toFixed(6), e.mid[1].toFixed(6)].join('\t')).join('\n')),
        ' ', mkBtn('Export CSV', exportCsv), ' ', mkBtn('Open in new tab', openListWindow)));

    const look = h('div');                         // highlight preferences, so they can be kept apart from other scripts' highlights
    const applyLook = async () => {
      try {
        applyColours(); persistSoon();
        for (const k of ['error', 'warning', 'note']) root.querySelectorAll(`.wsv-dot-${k}`).forEach(d => { d.style.color = PALETTE[k]; });
        await placeHighlights();
        await sdk.Map.setLayerOpacity({ layerName: LAYER, opacity: state.layerOpacity });
        await redrawShapes();
        for (const layerName of [LAYER, HALO_LAYER, PLACE_LAYER]) await sdk.Map.redrawLayer({ layerName });
        await refreshView();
        if (typeof renderPlaceList === 'function') renderPlaceList();
        paintEditBoxSoon();
      } catch (e) { warnOnce('apply-look', e); }
    };
    const row = (label, control) => h('div', { style: 'font-size:12px;margin-top:3px' }, label, ' ', control);
    const pick = (label, key, opts) => row(label, mkSelect(opts, String(state[key]), v => { state[key] = key === 'hlAbove' ? v === 'true' : v; applyLook(); }));
    const num = (label, key, min, max) => {
      const i = h('input', { type: 'number', min, max, value: state[key], style: 'width:48px' });
      i.onchange = () => { state[key] = Math.min(max, Math.max(min, Number(i.value) || 0)); i.value = state[key]; applyLook(); };
      return row(label, i);
    };
    const colour = (label, key) => {
      const i = h('input', { type: 'color', value: state[key], style: 'width:34px;height:22px;padding:0;vertical-align:middle' });
      i.onchange = () => { state[key] = i.value; applyLook(); };
      return h('label', { style: 'display:inline-block;margin:0 8px 3px 0' }, i, ' ', label);
    };
    const buildLook = () => {
      const opacity = h('input', { type: 'range', min: 0.2, max: 1, step: 0.05, value: state.layerOpacity, style: 'vertical-align:middle' });
      opacity.oninput = () => { state.layerOpacity = Number(opacity.value); sdk.Map.setLayerOpacity({ layerName: LAYER, opacity: state.layerOpacity }); };
      look.textContent = '';
      look.append(
        pick('Highlight style', 'hlStyle', [['outline', 'Outline (road stays visible)'], ['filled', 'Whole road'], ['none', 'None, only the issue I jump to']]),
        pick('Line pattern', 'hlPattern', [['solid', 'Solid'], ['dash', 'Dashed'], ['dot', 'Dotted']]),
        num('Outline thickness (px)', 'lineWidth', 1, 8),
        num('Extra width (px)', 'extraWidth', 0, 20),
        row('Opacity', opacity),
        pick('Draw', 'hlAbove', [['false', 'Below the roads'], ['true', 'Above the roads']]),
        h('div', { style: 'font-size:12px;margin-top:5px' }, colour('Errors', 'colError'), colour('Warnings', 'colWarning'), colour('Notes', 'colNote'), colour('Current issue', 'colCurrent')),
        h('div', { style: 'margin-top:3px' }, mkBtn('Reset appearance', () => { Object.assign(state, LOOK_DEFAULTS); buildLook(); applyLook(); })));
    };
    buildLook();
    useLightSettings = () => {
      if (!window.confirm('Switch to light settings?\n\n'
        + '\u2022 Highlight style: whole road, solid, below the roads (colours stay)\n'
        + '\u2022 Off: section borders, Waze map problems, background map problem scan\n'
        + '\u2022 Off: console capture in the debug log\n'
        + '\u2022 Off: the slow rules "Loose end close to another road" and "Overlapping segments"')) return;
      for (const cb of [...Object.values(switches), ruleBoxes.NEAR_MISS, ruleBoxes.OVERLAP]) if (cb && cb.checked) cb.click();   // runs each box's own handler
      for (const k of ['hlStyle', 'hlPattern', 'extraWidth', 'hlAbove']) state[k] = LOOK_DEFAULTS[k];
      buildLook(); applyLook(); persistSoon();
      setStatus('Light settings on');
    };
    const appearance = section('Appearance', false, look);

    ui.log = h('textarea', { readOnly: true, rows: 8, style: 'width:100%;box-sizing:border-box;font:11px monospace;white-space:pre' });
    ui.log.value = logBuf.join('\n');
    const debugBox = section('Debug log (copy instead of F12)', false,
      keep('capOn', mkCheck('Capture console warnings and errors', cap.on, v => { cap.on = v; applyCapture(); log.info(`capture warnings/errors: ${v}`); })),
      keep('capVerbose', mkCheck('...also log/info/debug (very noisy)', cap.verbose, v => { cap.verbose = v; applyCapture(); log.info(`capture verbose: ${v}`); })),
      ui.log,
      mkCopyBtn('Copy log', () => logBuf.join('\n')), ' ',
      mkCopyBtn('Copy diagnostics', diagnostics), ' ',
      mkBtn('Clear', () => { logBuf.length = 0; ui.log.value = ''; }), ' ',
      mkBtn('Reset saved settings', () => { kv.del(SETTINGS_KEY); kv.del(POLY_KEY); kv.del(RESULTS_KEY); clearTimeout(persistTimer); persistTimer = 0; state.areasReady = false; setStatus('Saved settings cleared. Reload the page to start from defaults.'); }));

    ui.bgBtn = mkBtn('Scan map problems', () => bgScan().catch(e => { log.error('bgScan', e); bg.running = false; }), { disabled: !state.bgEnabled });
    ui.bgBar = h('div', { style: 'height:6px;background:var(--wsv-track);border-radius:3px;margin:4px 0;overflow:hidden' }, h('div', { style: 'height:6px;width:0;background:#E00' }));
    ui.bgStatus = h('div', { style: 'font-size:12px;color:var(--wsv-muted)' });
    ui.mpList = h('div', { style: 'position:relative;max-height:260px;overflow:auto;font-size:12px;border:1px solid var(--wsv-border);margin-top:4px' });
    const mpSection = section('Map problems, background (unofficial)', false,
      h('div', { style: 'font-size:11px;color:var(--wsv-warn)' }, 'Uses WME\'s own feature service, not the SDK. It can stop working after any WME update. The map does not move.'),
      keep('bgEnabled', mkCheck('Enable this unofficial scan', state.bgEnabled, v => { state.bgEnabled = v; ui.bgBtn.disabled = !v; })),
      h('div', { style: 'margin-top:4px' }, ui.bgBtn, ' (uses the selected area, or the screen)'), ui.bgBar, ui.bgStatus, ui.mpList);
    debugBox.addEventListener('toggle', paintLog);
    root.addEventListener('change', persistSoon);
    root.addEventListener('input', persistSoon);
    ui.sweepCtl = h('div', { style: 'margin-top:4px' }, ui.sweepBtn, ' ', ui.pauseBtn, ' ', ui.nudgeBtn, ' zoom ', ui.zoomSweep, ui.sweepBar);
    ui.sweepHome = h('div', {}, ui.sweepCtl);
    ui.sweepSlot = h('div');                       // holds the sweep controls while a sweep runs
    const areaBox = section('Area and sweep', false,
      h('div', { style: 'margin-top:4px' }, 'Area: ', ui.area),
      h('div', { style: 'margin-top:4px' }, drawBtn, ' ', importBtn, ' ', exportBtn, ' ', clearPolyBtn), ui.sweepHome, ui.file,
      mkCheck('Export with swept marks', state.exportSwept, v => { state.exportSwept = v; persistSoon(); }),
      h('div', { style: 'margin-top:4px;font-size:12px' }, 'Split the selected area into cells of ', ui.splitKm, ' km ', splitBtn, ' ', h('label', {}, ui.splitReplace, ' replace the original')),
      h('div', { style: 'margin-top:4px' }, mkBtn('Fit area', () => fitAreas(areasForKey(), false)), ' ', mkBtn('Go to corner', () => fitAreas(areasForKey(), true)), ' ',
        mkBtn('Mark all unswept', async () => { [...state.polygons, ...state.managedAreas, ...(state.driveAreas || [])].forEach(a => { a.done = false; }); await drawScopeOutline(); saveResults(); })),
      ui.here,
      keep('showSections', mkCheck('Show section borders and names on the map', state.showSections, async v => { state.showSections = v; await drawBoundaries(); })),
      mkCheck('Show the editable area the script reads (cyan outline)', state.showEditable, async v => { state.showEditable = v; persistSoon(); await drawBoundaries(); }),
      mkCheck('Skip sections already swept', state.skipDone, v => { state.skipDone = v; }),
    );
    const scanBox = section('Scan options and triggers', false,
      mkCheck('Limit to screen viewport (area scopes)', state.limitToViewport, v => { state.limitToViewport = v; run(); }),
      mkCheck('Show the "area is missing many segments" notice from Road Assistant', state.showGap, v => { state.showGap = v; showGapNote(); }),
      mkCheck('Also check the screen while an area is selected (panning and editing outside it still show issues)', state.alsoView, v => { state.alsoView = v; run(); }),
      keep('loadMP', mkCheck('Include Waze map problems (shows WME\'s Map Problems layer so they load)', state.loadMP, async v => {
        state.loadMP = v;
        if (v) await ensureMpLayer();
        run();
      })),
      (() => {
        ui.mpTypes = h('div');
        const box = rememberOpen(h('details', { style: 'margin:2px 0 4px 16px' }, h('summary', { textContent: 'Map problem types (tick = show)', style: 'cursor:pointer;font-size:12px' })), 'mp:types', false);
        box.append(h('div', { style: 'margin:3px 0' },
          mkBtn('Hide place-related', () => { const ks = Object.keys(state.mpSeen).filter(k => /place|venue|poi/.test(k)); state.mpHidden = [...new Set([...state.mpHidden, ...ks])]; persistSoon(); renderMpTypes(); renderMp(); run(); }), ' ',
          mkBtn('Show all', () => { state.mpHidden = []; persistSoon(); renderMpTypes(); renderMp(); run(); })), ui.mpTypes);
        renderMpTypes();
        return box;
      })(),
      h('div', { style: 'margin-top:6px;font-weight:bold;font-size:12px' }, 'Triggers'),
      mkCheck('Highlight only (no auto-pan)', state.highlightOnly, v => { state.highlightOnly = v; }),
      mkCheck('Auto-scan on map move / zoom', state.autoMove, v => { state.autoMove = v; if (v) run(); }),
      mkCheck('Auto-scan on save \u26A1', state.autoSave, v => { state.autoSave = v; }),
      mkCheck('Keep results from earlier scans', state.accumulate, v => { state.accumulate = v; }),
      mkCheck('While editing, check only the roads you change (and those affected)', state.editFocus, v => { state.editFocus = v; }),
      h('div', { style: 'margin-top:4px' }, mkBtn('Use light settings (less lag)', () => useLightSettings())),
    );
    const checksBox = section('Checks (issue tick boxes)', false, buildCategories());
    const roadsPane = h('div');
    const mainCard = h('div', { className: 'wsv-card' },
      mkCheck('Enabled', state.enabled, async v => {
        state.enabled = v;
        for (const layerName of [LAYER, HALO_LAYER, SCOPE_LAYER, BORDER_LAYER, MP_LAYER, PLACE_LAYER]) await sdk.Map.setLayerVisibility({ layerName, visibility: v });
        if (v) run();
      }),
      h('div', { style: 'margin-top:8px' }, ui.scanBtn, ' ', ui.recheckBtn, ' ', ui.sweepBtn2, ' ', mkBtn('Clear Highlights', () => clearHighlights())),
      h('div', { style: 'margin-top:4px' }, mkBtn('\u25C0 Section', () => stepArea(-1)), ui.secLbl, mkBtn('Section \u25B6', () => stepArea(1))),
      mkCheck('Scan Now checks the whole selected area (sweeps it)', state.scanWhole, v => { state.scanWhole = v; }),
      mkCheck('When a sweep finishes, go to the next section', state.autoNext, v => { state.autoNext = v; }),
      mkCheck('...and sweep it too (skips swept ones if "Skip sections already swept" is on)', state.autoNextSweep, v => { state.autoNextSweep = v; }),
      ui.sweepSlot,
    );
    roadsPane.append(mainCard, ui.status, ui.scopeNote, ui.gapNote, results, areaBox, scanBox, checksBox, mpSection, appearance, debugBox);
    const placesPane = buildPlacesUi();
    const tabs = h('div', { className: 'wsv-tabs' });
    const tabBtns = {};
    const setTab = id => {
      state.uiTab = id;
      roadsPane.style.display = id === 'roads' ? '' : 'none';
      placesPane.style.display = id === 'places' ? '' : 'none';
      for (const k of Object.keys(tabBtns)) tabBtns[k].classList.toggle('on', k === id);
      persistSoon();
    };
    for (const [id, label] of [['roads', 'Roads'], ['places', 'Places']]) { tabBtns[id] = h('button', { textContent: label }); tabBtns[id].onclick = () => setTab(id); tabs.append(tabBtns[id]); }
    panelRoot = root;
    root.classList.add('wsv');
    root.append(h('div', { className: 'wsv-head' }, h('span', { textContent: NAME }), h('span', { className: 'wsv-ver', textContent: `v${VERSION}` })),
      tabs, roadsPane, placesPane, section('Settings', false, buildThemeSetting()));
    setTab(state.uiTab);
    applyTheme();
  }
  function floatingRoot() {
    const box = h('div', { style: 'position:fixed;bottom:40px;left:10px;z-index:9999;max-height:85vh;overflow:auto;border:1px solid #888;border-radius:6px;padding:8px;font:12px sans-serif;width:320px' });
    document.body.append(box);
    return box;
  }

  // ------------------------------------------- issues box inside WME's own edit panel (selected segment / place)
  // WME's panel markup is not part of the SDK, so the box is placed by looking for the "Alternate addresses" heading. If that is not found it
  // goes to the top of the panel. A MutationObserver puts it back when WME redraws the panel.
  const BOX_ID = 'wmesv-edit-box';
  let boxData = null, boxObs = null, boxSeq = 0;
  function boxAnchor(panel) {
    const w = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) { if (/^\s*Alternate (addresses|names)\s*$/i.test(n.nodeValue) && n.parentElement) return n.parentElement; }
    return null;
  }
  function placeBox() {
    const panel = document.querySelector('#edit-panel');
    const old = document.getElementById(BOX_ID);
    if (!boxData || !panel) { if (old) old.remove(); return; }
    if (old && panel.contains(old) && old.dataset.key === boxData.key) return;
    if (old) old.remove();
    const box = document.createElement('div');
    box.id = BOX_ID; box.dataset.key = boxData.key;
    box.dataset.wsvTheme = themeName();
    box.style.cssText = 'margin:6px 0;padding:6px 8px;border:1px solid var(--wsv-border);border-left:5px solid ' + boxData.color + ';border-radius:6px;background:var(--wsv-card);color:var(--wsv-text);font-size:12px;line-height:1.4';
    const t = document.createElement('div');
    t.textContent = boxData.title; t.style.cssText = 'font-weight:bold;margin-bottom:2px';
    box.append(t);
    for (const it of boxData.items) {
      const r = document.createElement('div');
      r.style.cssText = 'margin-top:2px';
      const dot = document.createElement('span');
      dot.textContent = '\u25CF '; dot.style.color = it.color;
      const b = document.createElement('b'); b.textContent = it.label;
      r.append(dot, b);
      if (it.hint) { const hs = document.createElement('span'); hs.textContent = ' \u2014 ' + it.hint; r.append(hs); }
      box.append(r);
    }
    const a = boxAnchor(panel);
    if (a) a.parentElement.insertBefore(box, a);
    else { const host = panel.querySelector('.tab-content, wz-tab-content, [role="tabpanel"]') || panel; host.prepend(box); }
  }
  function ensureBoxObserver() {
    if (boxObs) return;
    const panel = document.querySelector('#edit-panel');
    if (!panel) return;
    let t = 0;
    boxObs = new MutationObserver(() => { clearTimeout(t); t = setTimeout(() => { try { placeBox(); } catch (e) { warnOnce('edit-box', e); } }, 250); });
    boxObs.observe(panel, { childList: true, subtree: true });
  }
  let lastWhy = '';
  async function paintEditBox() {
    const seq = ++boxSeq;
    try {
      if (!state.enabled || !state.editBox) { boxData = null; return placeBox(); }
      const sel = await sdk.Editing.getSelection();
      if (seq !== boxSeq) return;
      if (!sel || !sel.ids || sel.ids.length !== 1) { boxData = null; return placeBox(); }
      const id = sel.ids[0], type = String(sel.objectType || '');
      let items = null, title = '';
      if (type === 'segment') {
        const all = await getSegments();
        const seg = all.find(x => String(x.id) === String(id));
        if (!seg) { boxData = null; return placeBox(); }
        let ctx = await buildContext(all, [seg]);
        const targets = new Map([[seg.id, seg]]);
        ends(seg).forEach(n => at(ctx, n).forEach(t => targets.set(t.id, t)));
        ctx = await buildContext(all, [...targets.values()]);
        const out = await evaluate([...targets.values()], ctx);
        if (seq !== boxSeq) return;
        const before = JSON.stringify((state.store.get(seg.id) || {}).hits || []);
        commit([seg], out);                          // same result in this box and in the list
        const hits = ((state.store.get(seg.id) || {}).hits || []).filter(h => state.rules[h]);
        if (JSON.stringify((state.store.get(seg.id) || {}).hits || []) !== before) { await refreshView(); saveResultsSoon(); }
        const vs = (state.store.get(seg.id) || {}).vs || {};
        const why = `selected #${seg.id}: hits=${hits.map(h => (vs[h] != null ? `${h}(against #${vs[h]})` : h)).join(' ') || 'none'} neighboursLoaded=${neighboursLoaded(seg, ctx)}`;
        if (why !== lastWhy) { lastWhy = why; log.info(why); }
        items = hits.map(h => ({ label: RULE_BY_ID[h].label, hint: HINTS[h] || '', sev: TIER[RULE_BY_ID[h].sev] }));
        title = `Segment Validator: ${items.length ? items.length + ' issue' + (items.length > 1 ? 's' : '') : 'no issues found'}`;
      } else if (type === 'venue') {
        const e = state.pstore.get(String(id)) || state.pstore.get(id);
        if (!e) { boxData = null; return placeBox(); }
        const vis = e.hits.filter(h => state.pRules[h] && PRULE_BY_ID[h]);
        items = vis.map(h => ({ label: PRULE_BY_ID[h].label, hint: HINTS[h] || '', sev: TIER[PRULE_BY_ID[h].sev] }));
        title = `Place Validator: ${items.length ? items.length + ' issue' + (items.length > 1 ? 's' : '') + ' (last scan)' : 'no issues in last scan'}`;
      } else { boxData = null; return placeBox(); }
      if (seq !== boxSeq) return;
      const worstSev = items.reduce((w, i) => (RANK[i.sev] > RANK[w] ? i.sev : w), 'note');
      boxData = { key: `${type}:${id}:${items.map(i => i.label).join('|')}`, title, color: items.length ? PALETTE[worstSev] : '#4caf50',
        items: items.map(i => ({ label: i.label, hint: i.hint, color: PALETTE[i.sev] })) };
      ensureBoxObserver();
      placeBox();
    } catch (e) { warnOnce('edit-box-paint', e); }
  }
  let boxTimer = 0;
  const paintEditBoxSoon = () => { clearTimeout(boxTimer); boxTimer = setTimeout(() => paintEditBox(), 350); };

  // ----------------------------------------------------------------- boot
  const debounce = (fn, ms) => { let t; return () => { clearTimeout(t); t = setTimeout(fn, ms); }; };
  const onScanError = e => { log.error('scan failed', e); setStatus('Scan error, copy the debug log'); };
  let run = () => {};
  const on = (eventName, eventHandler) => { const off = sdk.Events.on({ eventName, eventHandler }); if (typeof off === 'function') offs.push(off); };

  // After a laptop sleep / tab switch WME can leave the map blank until the view moves. A tiny pan-and-back makes it refetch tiles.
  // Automatic runs never leave the place you are working at: they only do a small local pan, and only when the map really is blank.
  // The jump to the selected area is kept for the manual "Refresh map" button, and only when you are standing inside that area.
  const nearSame = (a, b, ext) => Math.abs(a.lon - b.lon) < Math.abs(ext[2] - ext[0]) * 0.02 && Math.abs(a.lat - b.lat) < Math.abs(ext[3] - ext[1]) * 0.02;
  let nudging = false;
  async function nudgeMap(why) {
    if (nudging) return;
    if (googleTabOpen()) return log.info('map nudge skipped: Google Places tab is open');
    nudging = true;
    try {
      const auto = why !== 'button';
      const [c, z, ext] = await Promise.all([sdk.Map.getMapCenter(), sdk.Map.getZoomLevel(), sdk.Map.getMapExtent()]);
      if (auto) {                                      // wait a moment: WME often redraws by itself when the tab comes back
        await sleep(1500);
        let loaded = 0;
        try { loaded = (await sdk.DataModel.Segments.getAll()).length; } catch (e) { /* treat as blank */ }
        if (loaded > 0 && !(await sdk.State.isMapLoading())) return log.info(`no map nudge needed (${why}): ${loaded} segments already loaded`);
      }
      const area = !auto ? areasForKey()[0] : null;
      const inside = !!area && polygonContains([c.lon, c.lat], area.geometry);
      const w = Array.isArray(ext) ? Math.abs(ext[2] - ext[0]) : 0.01;
      const away = inside ? areaCenter(area) : { lon: c.lon + w * 0.3, lat: c.lat };
      await sdk.Map.setMapCenter({ lonLat: away, zoomLevel: auto ? z : Math.max(z, 13) });
      const t0 = Date.now();
      await sleep(500);
      while (Date.now() - t0 < 8000 && await sdk.State.isMapLoading()) await sleep(200);
      const now = await sdk.Map.getMapCenter();         // if you moved the map yourself in the meantime, leave it where you put it
      if (nearSame(now, away, ext)) await sdk.Map.setMapCenter({ lonLat: { lon: c.lon, lat: c.lat }, zoomLevel: z });
      else log.info('map nudge: you moved the map meanwhile, not restoring the old view');
      log.info(`map nudged (${why}) via ${inside ? 'area centre' : 'small local pan'}, ${Date.now() - t0}ms`);
    } catch (e) { log.warn('map nudge failed', e); }
    finally { nudging = false; }
  }
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (hiddenAt && Date.now() - hiddenAt > 20000 && !state.sweeping || (hiddenAt && state.sweepPaused)) nudgeMap('page visible again');
  });

  async function placeHighlights() {
    const names = [];
    for (const holder of [window.WME_LAYER_NAMES, sdk.Map && sdk.Map.WME_LAYER_NAMES]) if (holder && holder.SEGMENTS) names.push(holder.SEGMENTS);
    names.push('segments', 'roads');
    for (const layerName of names) {
      try {
        const z = await sdk.Map.getLayerZIndex({ layerName });
        const at = state.hlAbove ? z + 1 : z - 1, side = state.hlAbove ? 'above' : 'below';
        for (const own of [LAYER, HALO_LAYER]) await sdk.Map.setLayerZIndex({ layerName: own, zIndex: at });
        for (const own of [BORDER_LAYER, SCOPE_LAYER]) { try { await sdk.Map.setLayerZIndex({ layerName: own, zIndex: z + 2 }); } catch (e2) { warnOnce('border-z', e2); } }   // borders above the roads so they are never hidden
        state.underRoads = `${state.hlAbove ? 'no, drawn' : 'yes,'} ${side} "${layerName}" (z=${at})`;
        return log.info(`highlight layers placed ${side} "${layerName}" (z=${z})`);
      } catch (e) { /* try next candidate */ }
    }
    state.underRoads = 'no (native segments layer name not found)';
    log.warn('could not position highlights against the native segments layer; they will draw at the default z-index');
  }
  const widthFor = (zoom, rt) => Math.max(5, (zoom - 8) * 1.1) * (WIDTH_FACTOR[rt] || 1) + state.extraWidth;
  function applyColours() { Object.assign(PALETTE, { error: state.colError, warning: state.colWarning, note: state.colNote }); }
  function outlineRing(coords, halfM) {             // closed line running halfM metres either side of the road
    const [lon0, lat0] = coords[0], kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110540;
    const p = coords.map(c => [(c[0] - lon0) * kx, (c[1] - lat0) * ky])
      .filter((q, i, a) => !i || Math.hypot(q[0] - a[i - 1][0], q[1] - a[i - 1][1]) > 0.01);
    if (p.length < 2) return null;
    const nrm = i => { const dx = p[i + 1][0] - p[i][0], dy = p[i + 1][1] - p[i][1], l = Math.hypot(dx, dy); return [-dy / l, dx / l]; };
    const left = [], right = [];
    p.forEach((q, i) => {
      const a = nrm(Math.max(0, i - 1)), b = nrm(Math.min(p.length - 2, i));
      let mx = a[0] + b[0], my = a[1] + b[1];
      const l = Math.hypot(mx, my);
      if (l < 1e-6) { mx = a[0]; my = a[1]; } else { mx /= l; my /= l; }
      const k = halfM / Math.max(0.35, mx * a[0] + my * a[1]);     // keep corners parallel, without long spikes on sharp bends
      left.push([q[0] + mx * k, q[1] + my * k]);
      right.push([q[0] - mx * k, q[1] - my * k]);
    });
    return [...left, ...right.reverse(), left[0]].map(q => [lon0 + q[0] / kx, lat0 + q[1] / ky]);
  }
  async function shaper(extraPx = 0) {              // geometry to draw for a listed road, at the present zoom
    if (state.hlStyle === 'filled') return e => e.geometry;
    const zoom = await sdk.Map.getZoomLevel();
    return e => {
      const mPerPx = 156543.03392 * Math.cos(e.mid[1] * Math.PI / 180) / Math.pow(2, zoom);
      const ring = outlineRing(e.geometry.coordinates, (widthFor(zoom, e.rt) / 2 + extraPx) * mPerPx);
      return ring ? { type: 'LineString', coordinates: ring } : e.geometry;
    };
  }
  async function drawHighlights() {
    const shape = await shaper();
    await sdk.Map.removeAllFeaturesFromLayer({ layerName: LAYER });
    const features = (state.hlStyle === 'none' ? [] : state.view.slice(0, MAX_DRAWN)).sort((a, b) => RANK[a.sev] - RANK[b.sev]).map(e => ({   // worst last = drawn on top
      type: 'Feature', id: e.id, geometry: shape(e),
      properties: { sev: e.sev, rt: e.rt, tip: `${SEV_NAME[e.sev]} #${e.id}: ${e.vis.map(id => RULE_BY_ID[id].label).join('; ')}` } }));
    if (features.length) await sdk.Map.addFeaturesToLayer({ layerName: LAYER, features });
  }
  async function drawHalo(e) {                      // marks the issue you jumped to
    const shape = await shaper(state.lineWidth + 1);
    await sdk.Map.removeAllFeaturesFromLayer({ layerName: HALO_LAYER });
    await sdk.Map.addFeatureToLayer({ layerName: HALO_LAYER, feature: { type: 'Feature', id: `cur-${e.id}`, geometry: shape(e), properties: { rt: e.rt } } });
  }
  async function redrawShapes() {                   // outlines are measured in screen pixels, so they follow the zoom
    try {
      if (!state.enabled) return;
      await drawHighlights();
      const cur = state.currentId != null && state.store.get(state.currentId);
      if (cur) await drawHalo(cur);
    } catch (e) { warnOnce('redraw-shapes', e); }
  }
  async function init() {
    await sdk.Map.addLayer({
      layerName: BORDER_LAYER,
      styleContext: {
        getColor: ({ feature }) => (feature && feature.properties && feature.properties.color) || '#e65100',
        getLabel: ({ feature }) => (feature && feature.properties && feature.properties.label) || '',
      },
      styleRules: [{ style: { strokeColor: '${getColor}', strokeOpacity: 0.9, strokeWidth: 2, strokeDashstyle: 'dash', fillOpacity: 0,
        label: '${getLabel}', labelAlign: 'cm', fontSize: '18px', fontWeight: 'bold', fontColor: '${getColor}', labelOutlineColor: '#ffffff', labelOutlineWidth: 4 } }],
    });
    await sdk.Map.addLayer({
      layerName: SCOPE_LAYER,
      styleContext: {
        getColor: ({ feature }) => (feature && feature.properties && feature.properties.color) || '#3949ab',
      },
      styleRules: [{ style: { strokeColor: '${getColor}', strokeWidth: 3, fillOpacity: 0 } }],
    });
    await sdk.Map.addLayer({
      layerName: MP_LAYER,
      styleContext: { getTip: ({ feature }) => (feature && feature.properties && feature.properties.tip) || '' },
      styleRules: [{ style: { pointRadius: 9, fillColor: '#E00', fillOpacity: 0.85, strokeColor: '#ffffff', strokeWidth: 2, title: '${getTip}' } }],
    });
    await sdk.Map.addLayer({
      layerName: PLACE_LAYER,
      styleContext: {
        getColor: ({ feature }) => { const p = (feature && feature.properties) || {}; return p.tag ? '#9e9e9e' : (PALETTE[p.sev] || PALETTE.note); },
        getRadius: ({ feature }) => (feature && feature.properties && feature.properties.cur ? 12 : 8),
        getTip: ({ feature }) => (feature && feature.properties && feature.properties.tip) || '',
      },
      styleRules: [{ style: { pointRadius: '${getRadius}', fillColor: '${getColor}', fillOpacity: 0.9, strokeColor: '#ffffff', strokeWidth: 2, title: '${getTip}' } }],
    });
    await sdk.Map.addLayer({
      layerName: HALO_LAYER,
      styleContext: {
        getWidth: ({ feature, zoomLevel }) => (state.hlStyle === 'filled' ? widthFor(zoomLevel, feature && feature.properties && feature.properties.rt) + 6 : state.lineWidth),
        getColor: () => state.colCurrent,
      },
      styleRules: [{ style: { strokeColor: '${getColor}', strokeOpacity: 0.7, strokeWidth: '${getWidth}', strokeLinecap: 'round' } }],
    });
    await sdk.Map.addLayer({
      layerName: LAYER,
      styleContext: {
        getWidth: ({ feature, zoomLevel }) => (state.hlStyle === 'filled' ? widthFor(zoomLevel, feature && feature.properties && feature.properties.rt) : state.lineWidth),
        getColor: ({ feature }) => PALETTE[feature && feature.properties && feature.properties.sev] || PALETTE.note,
        getDash: () => state.hlPattern,
        getCap: () => (state.hlPattern === 'solid' ? 'round' : 'butt'),
        getTip: ({ feature }) => (feature && feature.properties && feature.properties.tip) || '',
      },
      styleRules: [
        { style: { strokeColor: '${getColor}', strokeOpacity: 0.8, strokeWidth: '${getWidth}', strokeLinecap: '${getCap}', strokeDashstyle: '${getDash}', fill: false, title: '${getTip}', graphicZIndex: 10 } },
        { predicate: p => p.sev === 'warning', style: { graphicZIndex: 20 } },
        { predicate: p => p.sev === 'error', style: { graphicZIndex: 30 } },
      ],
    });
    await placeHighlights();
    try {
      await sdk.Map.setLayerOpacity({ layerName: LAYER, opacity: state.layerOpacity });
      if (!state.enabled) for (const layerName of [LAYER, HALO_LAYER, SCOPE_LAYER, BORDER_LAYER, MP_LAYER, PLACE_LAYER]) await sdk.Map.setLayerVisibility({ layerName, visibility: false });
    } catch (e) { warnOnce('restore-layers', e); }
    applyCapture();
    try {
      const rts = await sdk.DataModel.Segments.getRoadTypes();
      state.roadTypeNames = new Map(rts.map(r => [r.id, r.localizedName || r.name]));
    } catch (e) { warnOnce('road-types', e); }

    let root;
    try {
      const tab = await sdk.Sidebar.registerScriptTab();
      tab.tabLabel.textContent = 'Validator';
      root = tab.tabPane;
    } catch (e) { log.warn('sidebar tab unavailable, using floating panel', e); root = floatingRoot(); }
    initTheme();
    buildUi(root);
    if (state.placesOn) scanPlaces().catch(e => log.warn('place scan', e));

    run = debounce(() => {
      if (state.sweeping) return;
      if (!state.autoMove) return setStatus('Settings changed. Press Scan Now.');
      if (svraBusy()) { setStatus(SVRA_WAIT); run(); return; }   // try again until it has finished
      scan().catch(onScanError);
    }, 500);
    setInterval(publishBusy, 250);
    // Notice from Road Assistant: a scanned area is missing many segments. Shown while the map is still near that area.
    const showGapNote = () => {
      let g = null;
      try { g = JSON.parse(document.documentElement.getAttribute('data-svra-gap') || 'null'); } catch (e) {}
      let ok = !!(g && g.text && state.showGap);
      if (ok && g.bbox && state.viewExt) {
        const b = g.bbox, e = state.viewExt;
        ok = !(e[2] < b[0] || e[0] > b[2] || e[3] < b[1] || e[1] > b[3]);
      }
      const shown = ok ? g.text : '';
      if (shown !== ui.gapNote.textContent) log.info(shown ? `gap notice shown: ${shown}` : `gap notice hidden (${g && g.text ? (state.showGap ? 'map is away from the scanned area' : 'switched off') : 'no notice from Road Assistant'})`);
      ui.gapNote.textContent = shown;
      ui.gapNote.style.display = ok ? '' : 'none';
    };
    setInterval(showGapNote, 1500);
    ['wme-map-data-loaded', 'wme-map-zoom-changed', 'wme-map-move-end'].forEach(n => on(n, run));
    on('wme-after-edit', collectEdited);
    on('wme-selection-changed', paintEditBoxSoon);
    on('wme-after-edit', paintEditBoxSoon);
    on('wme-save-finished', paintEditBoxSoon);
    ['wme-after-undo', 'wme-after-redo'].forEach(n => { try { on(n, collectEdited); } catch (e) { log.info(`event ${n} not available`); } });
    on('wme-save-finished', p => onSaveFinished(p).catch(e => log.error('save handler failed', e)));
    on('wme-map-move-end', updateHere);
    on('wme-map-zoom-changed', updateHere);
    on('wme-map-zoom-changed', debounce(() => { if (state.hlStyle !== 'filled' && !state.sweeping) redrawShapes(); }, 150));
    on('wme-map-move-end', async () => {
      if (state.sortBy !== 'distance') return;
      try { state.center = await sdk.Map.getMapCenter(); await refreshView(); } catch (e) { log.warn('distance refresh', e); }
    });
    // Never tear anything down here: "beforeunload" also fires when the reload or close is then cancelled (unsaved
    // changes prompt), and the page removes layers and listeners by itself when it really goes.
    window.addEventListener('beforeunload', () => log.info('page asked to close or reload'));

    if (state.restored) log.info(`restored from last session: ${state.restored.done} swept section(s), ${state.restored.issues} issue(s)${state.restored.partial ? ' (marks only: issue list was too big to save)' : ''}`);
    buildAreaSelect();
    drawBoundaries().then(updateHere);
    ensureMpLayer();
    loadAreas().catch(e => log.warn('loadAreas', e)).finally(() => { state.areasReady = true; persistSoon(); });
    run();
  }

  if (!window.SDK_INITIALIZED) { log.warn('SDK_INITIALIZED missing: not running in WME?'); return; }
  window.SDK_INITIALIZED.then(() => {
    sdk = getWmeSdk({ scriptId: ID, scriptName: NAME, mode: 'async' });     // async mode: every module method returns a Promise
    return sdk.Events.once({ eventName: 'wme-ready' });
  }).then(init).catch(e => log.error('init failed', e));
})();
