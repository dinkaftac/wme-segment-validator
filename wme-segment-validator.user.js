// ==UserScript==
// @name         WME Street View Road Assistant
// @namespace    https://github.com/dinkaftac/wme-sv-road-assistant
// @version      1.0.13-beta
// @description  Manual assistance for editors: proposes draft segments over Street View coverage gaps. Every draft must be reviewed, aligned to the road centerline and checked against current imagery before the editor saves in WME. Nothing is saved automatically and no existing road is modified.
// @author       dinkaftac (https://github.com/dinkaftac)
// @license      MIT
// @homepageURL  https://github.com/dinkaftac/wme-sv-road-assistant
// @supportURL   https://github.com/dinkaftac/wme-sv-road-assistant/issues
// @copyright    2026, dinkaftac
// @match        https://www.waze.com/editor*
// @match        https://www.waze.com/*/editor*
// @match        https://beta.waze.com/editor*
// @match        https://beta.waze.com/*/editor*
// @exclude      https://www.waze.com/editor/sdk*
// @exclude      https://www.waze.com/*/editor/sdk*
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      mts0.google.com
// @connect      mts1.google.com
// @connect      mts2.google.com
// @connect      mts3.google.com
// @run-at       document-end
// @updateURL    https://raw.githubusercontent.com/dinkaftac/wme-sv-road-assistant/main/wme-sv-road-assistant.user.js
// @downloadURL  https://raw.githubusercontent.com/dinkaftac/wme-sv-road-assistant/main/wme-sv-road-assistant.user.js
// ==/UserScript==

/* global GM_xmlhttpRequest, unsafeWindow */

(function () {
    'use strict';

    const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const SCRIPT_ID = 'wme-sv-road-assistant';
    const SCRIPT_NAME = 'WME Street View Road Assistant';
    const VERSION = '1.0.13-beta';
    const LAYER_COVERAGE = 'Street View Coverage';
    const LAYER_CANDIDATE = 'SV Candidate Roads';
    const LAYER_WME_SUGGESTIONS = 'editSuggestions';

    const TILE_FILE = 'mapslt?lyrs=svv&x=${x}&y=${y}&z=${z}&w=256&h=256&style=40';
    const TILE_SERVERS = ['https://mts0.google.com', 'https://mts1.google.com', 'https://mts2.google.com', 'https://mts3.google.com'];
    const CELL_PX = 2;
    const MAX_TILES = 40;
    const TILE_CONCURRENCY = 6;
    const PRESETS = [{
            key: 'street',
            label: 'Street',
            roadType: 1
        }, {
            key: 'primary',
            label: 'Primary Street',
            roadType: 2
        }, {
            key: 'minor',
            label: 'Minor Highway',
            roadType: 7
        }, {
            key: 'major',
            label: 'Major Highway',
            roadType: 6
        }, {
            key: 'private',
            label: 'Private Road',
            roadType: 17
        }, {
            key: 'parking',
            label: 'Parking Road',
            roadType: 20
        }
    ];

    const NEVER_CONNECT = [5, 10, 15, 16, 18, 19];
    const SAFE_PENDING_LIMIT = 30;
    const FINAL_VIEW_PAUSE_MS = 2000;
    const RESPONSIBILITY_COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000;
    const ORIENT_REACH = 6;
    const ROAD_TYPE_NAMES = {
        1: 'Street',
        2: 'Primary Street',
        3: 'Freeway',
        4: 'Ramp',
        5: 'Walking Trail',
        6: 'Major Highway',
        7: 'Minor Highway',
        8: 'Off-road',
        10: 'Pedestrian Boardwalk',
        15: 'Ferry',
        16: 'Stairway',
        17: 'Private Road',
        18: 'Railroad',
        19: 'Runway/Taxiway',
        20: 'Parking Lot Road',
        22: 'Alley'
    };
    const roadTypeName = (rt) => ROAD_TYPE_NAMES[rt] || (rt === undefined ? '?' : `type ${rt}`);

    const DEFAULT_SETTINGS = {
        detectionRadius: 20,
        minCandidateLength: 30,
        maxCandidatesStorage: 1000,
        maxDraftCreationBatch: 1,
        maxConvertPerClick: 10,
        maxPendingEdits: 30,
        unverifiedSoftStopPct: 0,
        batchPauseMs: 2000,
        convertDelayMs: 300,
        tileSettleMs: 1500,
        convertZoom: 14,
        minScanZoom: 16,
        focusZoom: 18,
        settingsRev: 17,
        highLockBuffer: 5,
        roadPreset: 'street',
        autoCoverage: true,
        splitAtJunctions: true,
        autoSampleZoom: true,
        sampleZoom: 17,
        maxSampleTiles: 40,
        cellPx: 2,
        showGuide: false,
        responsibilityAcknowledged: false,
        responsibilityAcknowledgedAt: 0,
        workflowMode: 'direct', // 'direct' | 'gated'
        forceResetConvert: false,
        debug: false, // NEW: verbose logging
        theme: 'auto', // 'auto' (follow WME / device) | 'time' | 'day' | 'dark'
        darkFrom: 19, // hours used when theme = 'time'
        darkTo: 7
    };
    let sdk = null;
    const Log = {
        _debug: (() => {
            try {
                return localStorage.getItem('wme-svra-debug') === '1';
            } catch (e) {
                return false;
            }
        })(),
        _ring: [],
        _push(level, a) {
            let line;
            try {
                line = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
            } catch (e) {
                line = a.map((x) => String(x)).join(' ');
            }
            this._ring.push(`${new Date().toISOString()} [${level}] ${line}`);
            if (this._ring.length > 200)
                this._ring.shift();
        },
        get debug() {
            return !!Settings.get('debug') || this._debug;
        },
        d(...a) {
            this._push('D', a);
            if (this.debug)
                console.debug(`[${SCRIPT_NAME}]`, ...a);
        },
        i(...a) {
            this._push('I', a);
            console.info(`[${SCRIPT_NAME}]`, ...a);
        },
        w(...a) {
            this._push('W', a);
            console.warn(`[${SCRIPT_NAME}]`, ...a);
        },
        e(...a) {
            this._push('E', a);
            console.error(`[${SCRIPT_NAME}]`, ...a);
        },
        dump() {
            return this._ring.join('\n');
        }
    };
    function safe(label, fn, fallback) {
        try {
            return fn();
        } catch (err) {
            Log.e(`${label} failed`, err);
            return fallback;
        }
    }
    function isPromise(v) {
        return v && typeof v.then === 'function';
    }
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    /* ===== GEOMETRY ===== */
    const Geo = {
        R: 6378137,
        rad: (d) => (d * Math.PI) / 180,
        deg: (r) => (r * 180) / Math.PI,
        haversine(a, b) {
            const dLat = Geo.rad(b[1] - a[1]);
            const dLon = Geo.rad(b[0] - a[0]);
            const s = Math.sin(dLat / 2) ** 2 + Math.cos(Geo.rad(a[1])) * Math.cos(Geo.rad(b[1])) * Math.sin(dLon / 2) ** 2;
            return 2 * Geo.R * Math.asin(Math.min(1, Math.sqrt(s)));
        },
        length(coords) {
            let sum = 0;
            for (let i = 1; i < coords.length; i++)
                sum += Geo.haversine(coords[i - 1], coords[i]);
            return sum;
        },
        xy(c, refLat) {
            return [c[0] * 111320 * Math.cos(Geo.rad(refLat)), c[1] * 110540];
        },
        ll(p, refLat) {
            return [p[0] / (111320 * Math.cos(Geo.rad(refLat))), p[1] / 110540];
        },
        nearestOnSeg(p, a, b) {
            const dx = b[0] - a[0],
            dy = b[1] - a[1];
            const len2 = dx * dx + dy * dy;
            let t = len2 === 0 ? 0 : ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
            t = Math.max(0, Math.min(1, t));
            const q = [a[0] + t * dx, a[1] + t * dy];
            return {
                t,
                q,
                d: Math.hypot(p[0] - q[0], p[1] - q[1])
            };
        },
        nearestOnLine(coord, line) {
            const ref = coord[1];
            const p = Geo.xy(coord, ref);
            let best = null;
            for (let i = 1; i < line.length; i++) {
                const r = Geo.nearestOnSeg(p, Geo.xy(line[i - 1], ref), Geo.xy(line[i], ref));
                if (!best || r.d < best.dist)
                    best = {
                        dist: r.d,
                        point: Geo.ll(r.q, ref),
                        index: i - 1,
                        t: r.t
                    };
            }
            return best;
        },
        bbox(coords) {
            let w = 180,
            s = 90,
            e = -180,
            n = -90;
            for (const c of coords) {
                if (c[0] < w)
                    w = c[0];
                if (c[0] > e)
                    e = c[0];
                if (c[1] < s)
                    s = c[1];
                if (c[1] > n)
                    n = c[1];
            }
            return [w, s, e, n];
        },
        bboxOverlap(a, b) {
            return !(a[0] > b[2] || a[2] < b[0] || a[1] > b[3] || a[3] < b[1]);
        },
        bboxPad(b, m) {
            const dLat = m / 110540;
            const dLon = m / (111320 * Math.cos(Geo.rad((b[1] + b[3]) / 2)));
            return [b[0] - dLon, b[1] - dLat, b[2] + dLon, b[3] + dLat];
        },
        simplify(coords, eps) {
            if (coords.length < 3)
                return coords.slice();
            const ref = coords[0][1];
            const pts = coords.map((c) => Geo.xy(c, ref));
            const keep = new Array(pts.length).fill(false);
            keep[0] = keep[pts.length - 1] = true;
            const stack = [[0, pts.length - 1]];
            while (stack.length) {
                const [s, e] = stack.pop();
                let maxD = 0,
                idx = -1;
                for (let i = s + 1; i < e; i++) {
                    const d = Geo.nearestOnSeg(pts[i], pts[s], pts[e]).d;
                    if (d > maxD) {
                        maxD = d;
                        idx = i;
                    }
                }
                if (idx !== -1 && maxD > eps) {
                    keep[idx] = true;
                    stack.push([s, idx], [idx, e]);
                }
            }
            return coords.filter((_, i) => keep[i]);
        },
        densify(coords, step) {
            const out = [coords[0]];
            for (let i = 1; i < coords.length; i++) {
                const a = coords[i - 1],
                b = coords[i];
                const n = Math.max(1, Math.ceil(Geo.haversine(a, b) / step));
                for (let k = 1; k <= n; k++) {
                    const t = k / n;
                    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
                }
            }
            return out;
        },
        mercY: (lat) => Math.log(Math.tan(Math.PI / 4 + Geo.rad(lat) / 2)),
        invMercY: (y) => Geo.deg(2 * Math.atan(Math.exp(y)) - Math.PI / 2),
        pixelToLonLat(px, py, z) {
            const size = 256 * 2 ** z;
            return [(px / size) * 360 - 180, Geo.deg(Math.atan(Math.sinh(Math.PI * (1 - (2 * py) / size))))];
        },
        lonLatToTile(lon, lat, z) {
            const n = 2 ** z;
            const x = Math.floor(((lon + 180) / 360) * n);
            const y = Math.floor(((1 - Math.asinh(Math.tan(Geo.rad(lat))) / Math.PI) / 2) * n);
            return [x, y];
        }
    };

    /* ===== FAST ROAD PROXIMITY INDEX ===== */
    function buildRoadIndex(segs, ref, bucket) {
        const kx = 111320 * Math.cos(Geo.rad(ref[1])),
        ky = 110540;
        const K = 1 << 20,
        OFF = 524288;
        const key = (i, j) => (i + OFF) * K + (j + OFF);
        const grid = new Map();
        const edges = [];
        const edgeOwner = []; // FIX #3: owner id per edge
        for (const s of segs) {
            const c = s.coords;
            for (let i = 1; i < c.length; i++) {
                const ax = (c[i - 1][0] - ref[0]) * kx,
                ay = (c[i - 1][1] - ref[1]) * ky;
                const bx = (c[i][0] - ref[0]) * kx,
                by = (c[i][1] - ref[1]) * ky;
                const e = edges.length / 4;
                edges.push(ax, ay, bx, by);
                edgeOwner.push(s.id ?? null); // FIX #3: owner id per edge
                const i0 = Math.floor(Math.min(ax, bx) / bucket),
                i1 = Math.floor(Math.max(ax, bx) / bucket);
                const j0 = Math.floor(Math.min(ay, by) / bucket),
                j1 = Math.floor(Math.max(ay, by) / bucket);
                for (let gi = i0; gi <= i1; gi++)
                    for (let gj = j0; gj <= j1; gj++) {
                        const k = key(gi, gj);
                        let a = grid.get(k);
                        if (!a) {
                            a = [];
                            grid.set(k, a);
                        }
                        a.push(e);
                    }
            }
        }
        return {
            near(lon, lat, r) {
                const px = (lon - ref[0]) * kx,
                py = (lat - ref[1]) * ky;
                const gi = Math.floor(px / bucket),
                gj = Math.floor(py / bucket);
                const r2 = r * r;
                for (let di = -1; di <= 1; di++)
                    for (let dj = -1; dj <= 1; dj++) {
                        const a = grid.get(key(gi + di, gj + dj));
                        if (!a)
                            continue;
                        for (let q = 0; q < a.length; q++) {
                            const o = a[q] * 4;
                            const ax = edges[o],
                            ay = edges[o + 1],
                            dx = edges[o + 2] - ax,
                            dy = edges[o + 3] - ay;
                            const l2 = dx * dx + dy * dy;
                            let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
                            t = t < 0 ? 0 : t > 1 ? 1 : t;
                            const ex = ax + t * dx - px,
                            ey = ay + t * dy - py;
                            if (ex * ex + ey * ey <= r2)
                                return true;
                        }
                    }
                return false;
            },

            // FIX #3: same as near(), but returns the owner id of the first matching
            // edge (or null). Uses the `id` field on each input segment if present.
            nearMatch(lon, lat, r) {
                const px = (lon - ref[0]) * kx,
                py = (lat - ref[1]) * ky;
                const gi = Math.floor(px / bucket),
                gj = Math.floor(py / bucket);
                const r2 = r * r;
                for (let di = -1; di <= 1; di++)
                    for (let dj = -1; dj <= 1; dj++) {
                        const a = grid.get(key(gi + di, gj + dj));
                        if (!a)
                            continue;
                        for (let q = 0; q < a.length; q++) {
                            const o = a[q] * 4;
                            const ax = edges[o],
                            ay = edges[o + 1],
                            dx = edges[o + 2] - ax,
                            dy = edges[o + 3] - ay;
                            const l2 = dx * dx + dy * dy;
                            let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
                            t = t < 0 ? 0 : t > 1 ? 1 : t;
                            const ex = ax + t * dx - px,
                            ey = ay + t * dy - py;
                            if (ex * ex + ey * ey <= r2) {
                                return edgeOwner[a[q]] ?? null;
                            }
                        }
                    }
                return null;
            }
        };
    }
    /* ===== TILE FETCH + CACHE ===== */
    function fetchTile(x, y, z) {
        const url = `${TILE_SERVERS[x % TILE_SERVERS.length]}/${TILE_FILE}`.replace('${x}', x).replace('${y}', y).replace('${z}', z);
        return new Promise((resolve, reject) => {
            if (typeof GM_xmlhttpRequest === 'function') {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url,
                    responseType: 'blob',
                    timeout: 6000,
                    onload: (r) => (r.status >= 200 && r.status < 300 && r.response && r.response.size
                         ? createImageBitmap(r.response).then(resolve, reject)
                         : reject(new Error(`empty/HTTP ${r.status}`))),
                    onerror: () => reject(new Error('network error')),
                    ontimeout: () => reject(new Error('timeout'))
                });
            } else {
                const img = new Image();
                img.crossOrigin = 'anonymous';
                img.onload = () => resolve(img);
                img.onerror = () => reject(new Error('image load failed'));
                img.src = url;
            }
        });
    }

    const TILE_CACHE = new Map();
    const TILE_CACHE_MAX = 100;
    function closeBitmapLater(p) {
        p.then((b) => {
            try {
                if (b && typeof b.close === 'function')
                    b.close();
            } catch (e) {}
        }).catch(() => {});
    }
    function fetchTileCached(x, y, z) {
        const key = `${z}/${x}/${y}`;
        const hit = TILE_CACHE.get(key);
        if (hit)
            return hit;
        // FIX #5: don't retry automatically. A failed tile just means "unknown coverage"
        // for that cell, which is safe; the old auto-retry doubled the worst-case wait.
        const p = fetchTile(x, y, z);
        TILE_CACHE.set(key, p);
        p.catch(() => {
            if (TILE_CACHE.get(key) === p)
                TILE_CACHE.delete(key);
        });
        if (TILE_CACHE.size > Math.max(TILE_CACHE_MAX, (Settings.get('maxSampleTiles') || MAX_TILES) + 20)) {
            const oldKey = TILE_CACHE.keys().next().value;
            const old = TILE_CACHE.get(oldKey);
            TILE_CACHE.delete(oldKey);
            if (old)
                closeBitmapLater(old);
        }
        return p;
    }

    /* ===== SCAN PLAN ===== */
    function pickSampleZoom(extent, maxTiles) {
        const [w, s, e, n] = extent;
        for (let z = 20; z >= 16; z--) {
            const [x0, y1] = Geo.lonLatToTile(w, s, z);
            const [x1, y0] = Geo.lonLatToTile(e, n, z);
            const tiles = (x1 - x0 + 1) * (y1 - y0 + 1);
            if (tiles <= maxTiles)
                return {
                    zoom: z,
                    tiles
                };
        }
        return {
            zoom: 16,
            tiles: Infinity
        };
    }

    function planScan(extent) {
        const maxTiles = Settings.get('maxSampleTiles') || MAX_TILES;
        const auto = !!Settings.get('autoSampleZoom');
        const zoom = auto ? pickSampleZoom(extent, maxTiles).zoom : Math.max(16, Math.min(20, Settings.get('sampleZoom') || 17));
        let [w, s, e, n] = extent;
        let x0,
        x1,
        y0,
        y1,
        shrunk = false;
        for (let i = 0; i < 80; i++) {
            [x0, y1] = Geo.lonLatToTile(w, s, zoom);
            [x1, y0] = Geo.lonLatToTile(e, n, zoom);
            if ((x1 - x0 + 1) * (y1 - y0 + 1) <= maxTiles)
                break;
            const cx = (w + e) / 2,
            cy = (s + n) / 2,
            hw = ((e - w) / 2) * 0.93,
            hh = ((n - s) / 2) * 0.93;
            w = cx - hw;
            e = cx + hw;
            s = cy - hh;
            n = cy + hh;
            shrunk = true;
        }
        return {
            zoom,
            auto,
            extent: [w, s, e, n],
            x0,
            x1,
            y0,
            y1,
            tiles: (x1 - x0 + 1) * (y1 - y0 + 1),
            shrunk,
            maxTiles
        };
    }
    /* ===== SCAN FRAME / GUIDE OVERLAY ===== */
    const SCAN_FRAME_LAYER = 'SVRA.ScanFrame';
    let scanFrameLayerReady = false;

    function ensureScanFrameLayer() {
        if (scanFrameLayerReady)
            return;
        try {
            sdk.Map.addLayer({
                layerName: SCAN_FRAME_LAYER,
                zIndexing: true,
                styleRules: [{
                        predicate: (p) => p.featureType === 'scanFrame',
                        style: {
                            strokeColor: '#00c853',
                            strokeWidth: 3,
                            strokeDashstyle: 'dash',
                            strokeOpacity: 1,
                            fillColor: '#00c853',
                            fillOpacity: 0.08
                        }
                    }, {
                        predicate: (p) => p.featureType === 'scanGuide',
                        style: {
                            strokeColor: '#ff9800',
                            strokeWidth: 3,
                            strokeDashstyle: 'dash',
                            strokeOpacity: 1,
                            fillColor: '#ff9800',
                            fillOpacity: 0.06
                        }
                    }, {
                        predicate: (p) => p.featureType === 'scanTile',
                        style: {
                            strokeColor: '#1a73e8',
                            strokeWidth: 1,
                            strokeDashstyle: 'dot',
                            strokeOpacity: 0.6,
                            fillOpacity: 0
                        }
                    }
                ]
            });
            scanFrameLayerReady = true;
        } catch (e) {
            Log.w('scan frame layer already exists', e.message);
            scanFrameLayerReady = true;
        }
    }

    function showScanFrame(extent, tileInfo, kind = 'scanFrame') {
        if (!extent)
            return;
        ensureScanFrameLayer();
        try {
            sdk.Map.removeAllFeaturesFromLayer({
                layerName: SCAN_FRAME_LAYER
            });
        } catch (e) {}
        const [w, s, e, n] = extent;
        const features = [{
                type: 'Feature',
                id: `svra-${kind}`,
                geometry: {
                    type: 'Polygon',
                    coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]]
                },
                properties: {
                    featureType: kind
                }
            }
        ];
        if (Log.debug && tileInfo && typeof tileInfo === 'object') {
            const { x0, x1, y0, y1, zoom } = tileInfo;
            const n2 = 2 ** zoom;
            const tileLon = (px) => (px / n2) * 360 - 180;
            const tileLat = (py) => Geo.deg(Math.atan(Math.sinh(Math.PI * (1 - (2 * py) / n2))));
            for (let tx = x0; tx <= x1; tx++) {
                for (let ty = y0; ty <= y1; ty++) {
                    const tw = tileLon(tx),
                    te = tileLon(tx + 1);
                    const tn = tileLat(ty),
                    ts = tileLat(ty + 1);
                    features.push({
                        type: 'Feature',
                        id: `svra-tile-${tx}-${ty}`,
                        geometry: {
                            type: 'Polygon',
                            coordinates: [[[tw, ts], [te, ts], [te, tn], [tw, tn], [tw, ts]]]
                        },
                        properties: {
                            featureType: 'scanTile'
                        }
                    });
                }
            }
        }
        try {
            sdk.Map.addFeaturesToLayer({
                layerName: SCAN_FRAME_LAYER,
                features
            });
        } catch (err) {
            Log.w('showScanFrame add failed', err);
        }
    }

    function clearScanFrame() {
        if (!scanFrameLayerReady)
            return;
        try {
            sdk.Map.removeAllFeaturesFromLayer({
                layerName: SCAN_FRAME_LAYER
            });
        } catch (e) {}
    }

    /* ===== TRACE PROFILES ===== */
    const TRACE_PROFILES = {
        coarse: {
            label: 'Coarse - straight, fewest nodes',
            straightenTol: 3.0,
            simplifyTol: 3.0,
            maxNodes: 40
        },
        balanced: {
            label: 'Balanced (default)',
            straightenTol: 1.5,
            simplifyTol: 1.5,
            maxNodes: 90
        },
        sharp: {
            label: 'Sharp - keeps gentle curves',
            straightenTol: 0.8,
            simplifyTol: 1.0,
            maxNodes: 160
        },
        precise: {
            label: 'Precise - smooth winding roads',
            straightenTol: 0.4,
            simplifyTol: 0.6,
            maxNodes: 250
        }
    };
    const DEFAULT_TRACE_PROFILE = 'balanced';
    function traceOpts() {
        const p = TRACE_PROFILES[DEFAULT_TRACE_PROFILE];
        return {
            straightenTol: p.straightenTol,
            simplifyTol: p.simplifyTol,
            maxNodes: p.maxNodes
        };
    }

    // Removes backtracking spikes and short side-steps (usually left by joining two traces).
    function deJerk(coords) {
        if (!coords || coords.length < 3)
            return coords;
        const ref = coords[0][1];
        const pts = coords.map((c) => ({
                    c,
                    p: Geo.xy(c, ref)
                }));
        const leg = (i) => Math.hypot(pts[i + 1].p[0] - pts[i].p[0], pts[i + 1].p[1] - pts[i].p[1]);
        const turn = (i) => { // signed heading change at node i, in degrees
            const a = pts[i - 1].p,
            b = pts[i].p,
            c = pts[i + 1].p;
            const ux = b[0] - a[0],
            uy = b[1] - a[1],
            vx = c[0] - b[0],
            vy = c[1] - b[1];
            return Geo.deg(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy));
        };
        for (let changed = true; changed && pts.length > 2; ) {
            changed = false;
            for (let i = 1; i < pts.length - 1; i++) {
                if (Math.min(leg(i - 1), leg(i)) < 15 && (Math.abs(turn(i)) > 110 || Math.min(leg(i - 1), leg(i)) < 0.5)) {
                    pts.splice(i, 1); // spike or doubled node
                    changed = true;
                    break;
                }
                if (i < pts.length - 2 && leg(i) < 10) {
                    const t1 = turn(i),
                    t2 = turn(i + 1);
                    if (t1 * t2 < 0 && Math.abs(t1) > 35 && Math.abs(t2) > 35) {
                        const m = [(pts[i].c[0] + pts[i + 1].c[0]) / 2, (pts[i].c[1] + pts[i + 1].c[1]) / 2];
                        pts.splice(i, 2, {
                            c: m,
                            p: Geo.xy(m, ref)
                        });
                        changed = true;
                        break;
                    }
                }
            }
        }
        return pts.map((x) => x.c);
    }

    // true when two line ends point away from each other, i.e. one line continues the other
    function continues(a, aEnd, b, bEnd) {
        const heading = (line, end) => {
            const l = end ? line.slice().reverse() : line;
            let i = 1;
            while (i < l.length - 1 && Geo.haversine(l[0], l[i]) < 12)
                i++;
            const p = Geo.xy(l[0], l[0][1]),
            q = Geo.xy(l[i], l[0][1]);
            return Geo.deg(Math.atan2(p[1] - q[1], p[0] - q[0]));
        };
        let diff = Math.abs(heading(a, aEnd) - heading(b, bEnd));
        if (diff > 180)
            diff = 360 - diff;
        return diff >= 120;
    }

    function shapeLine(coords, o) {
        coords = deJerk(coords);
        if (!coords || coords.length < 3)
            return coords ? coords.map((c) => c.slice()) : coords;
        const opt = o || traceOpts();
        const straightTol = opt.straightenTol ?? 1.5;
        const simpTol = opt.simplifyTol ?? 1.5;
        const maxNodes = Math.max(2, opt.maxNodes ?? 90);
        const first = coords[0].slice(),
        last = coords[coords.length - 1].slice();
        const total = Geo.length(coords);
        if (total < 6)
            return [first, last];
        const ref = first[1];
        const P = coords.map((c) => Geo.xy(c, ref));
        const step = 2;
        const cum = [0];
        for (let i = 1; i < P.length; i++)
            cum.push(cum[i - 1] + Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]));
        const n = Math.max(2, Math.round(cum[cum.length - 1] / step));
        const R = [];
        for (let k = 0, j = 1; k <= n; k++) {
            const t = (k / n) * cum[cum.length - 1];
            while (j < P.length - 1 && cum[j] < t)
                j++;
            const f = (t - cum[j - 1]) / ((cum[j] - cum[j - 1]) || 1);
            R.push([P[j - 1][0] + (P[j][0] - P[j - 1][0]) * f, P[j - 1][1] + (P[j][1] - P[j - 1][1]) * f]);
        }
        let S = R;
        for (let pass = 0; pass < 2; pass++) {
            S = S.map((p, i) => {
                if (i === 0 || i === S.length - 1)
                    return p;
                const a = Math.max(0, i - 2),
                b = Math.min(S.length - 1, i + 2);
                let sx = 0,
                sy = 0,
                c = 0;
                for (let q = a; q <= b; q++) {
                    sx += S[q][0];
                    sy += S[q][1];
                    c++;
                }
                return [sx / c, sy / c];
            });
        }
        S[0] = P[0];
        S[S.length - 1] = P[P.length - 1];
        const A = S[0],
        B = S[S.length - 1];
        let maxDev = 0;
        for (const p of S)
            maxDev = Math.max(maxDev, Geo.nearestOnSeg(p, A, B).d);
        if (maxDev <= straightTol)
            return [first, last];
        const dp = (tol) => {
            const keep = new Array(S.length).fill(false);
            keep[0] = keep[S.length - 1] = true;
            const st = [[0, S.length - 1]];
            while (st.length) {
                const [s, e] = st.pop();
                let md = 0,
                ix = -1;
                for (let i = s + 1; i < e; i++) {
                    const d = Geo.nearestOnSeg(S[i], S[s], S[e]).d;
                    if (d > md) {
                        md = d;
                        ix = i;
                    }
                }
                if (ix !== -1 && md > tol) {
                    keep[ix] = true;
                    st.push([s, ix], [ix, e]);
                }
            }
            return S.filter((_, i) => keep[i]); // smoothed positions, so jitter is not copied
        };
        let tol = Math.max(0.3, simpTol),
        out = dp(tol);
        for (let g = 0; out.length > maxNodes && g < 40; g++) {
            tol *= 1.25;
            out = dp(tol);
        }
        const res = out.map((p) => Geo.ll(p, ref));
        res[0] = first;
        res[res.length - 1] = last;
        return res;
    }

    const fmtLen = (m) => (m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`);

    /* ===== FLOW HELPERS ===== */
    function alongLine(line, pt) {
        const r = Geo.nearestOnLine(pt, line);
        if (!r)
            return 0;
        let d = 0;
        for (let i = 1; i <= r.index; i++)
            d += Geo.haversine(line[i - 1], line[i]);
        return d + r.t * Geo.haversine(line[r.index], line[r.index + 1]);
    }
    function matchFlow(joined, ref) {
        const a = alongLine(joined, ref[0]),
        b = alongLine(joined, ref[ref.length - 1]);
        return b < a ? joined.slice().reverse() : joined;
    }
    function flowChevron(coords) {
        const total = Geo.length(coords);
        if (total < 8)
            return null;
        const ref = coords[0][1];
        const target = total * 0.5;
        let cum = 0;
        for (let i = 1; i < coords.length; i++) {
            const seg = Geo.haversine(coords[i - 1], coords[i]);
            if (cum + seg >= target && seg > 0) {
                const a = Geo.xy(coords[i - 1], ref),
                b = Geo.xy(coords[i], ref);
                const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
                const ux = (b[0] - a[0]) / len,
                uy = (b[1] - a[1]) / len;
                const f = (target - cum) / seg;
                const tip = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
                const L = Math.max(4, Math.min(9, total * 0.15));
                const th = Geo.rad(28);
                const wing = (s) => {
                    const bx = -ux,
                    by = -uy;
                    return [tip[0] + L * (bx * Math.cos(s * th) - by * Math.sin(s * th)), tip[1] + L * (bx * Math.sin(s * th) + by * Math.cos(s * th))];
                };
                return [Geo.ll(wing(1), ref), Geo.ll(tip, ref), Geo.ll(wing(-1), ref)];
            }
            cum += seg;
        }
        return null;
    }
    function isConnectable(rt) {
        if (NEVER_CONNECT.includes(rt))
            return false;
        try {
            return !!sdk.DataModel.Segments.isRoadTypeDrivable({
                roadType: rt
            });
        } catch (e) {
            return true;
        }
    }
    const lockOf = (s) => (typeof s.lockRank === 'number' ? s.lockRank : (typeof s.rank === 'number' ? s.rank : 0));
    const lockLabel = (r) => `L${r + 1}`;

    /* ===== EDITABLE AREA ===== */
    // WME rejects segments drawn outside the editor's managed / drive areas.
    const EditArea = {
        polys: null, // null = unknown, so nothing is filtered
        async load() {
            try {
                let info = sdk.State.getUserInfo();
                if (isPromise(info))
                    info = await info;
                const polys = ((info && info.editableAreas) || [])
                .map((a) => a && a.geometry && a.geometry.coordinates)
                .filter((rings) => rings && rings[0] && rings[0].length > 2);
                polys.forEach((rings) => { rings.bbox = Geo.bbox(rings[0]); }); // quick rejection
                this.polys = polys.length ? polys : null;
            } catch (err) {
                this.polys = null;
                Log.w('could not read the editable area', err);
            }
            Log.i(this.polys ? `editable area: ${this.polys.length} polygon(s)` : 'editable area unknown: candidates are not limited to it');
            return !!this.polys;
        },
        _inRing([x, y], ring) {
            let inside = false;
            for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
                const [xi, yi] = ring[i],
                [xj, yj] = ring[j];
                if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
                    inside = !inside;
            }
            return inside;
        },
        contains(p) {
            return this.polys.some((rings) => p[0] >= rings.bbox[0] && p[0] <= rings.bbox[2] && p[1] >= rings.bbox[1] && p[1] <= rings.bbox[3]
                 && this._inRing(p, rings[0]) && !rings.slice(1).some((hole) => this._inRing(p, hole)));
        },
        // inside, and at least marginM away from the boundary
        _safe(p, marginM) {
            const dy = marginM / 110540,
            dx = marginM / (111320 * Math.cos(Geo.rad(p[1])));
            return [[0, 0], [dx, 0], [-dx, 0], [0, dy], [0, -dy]].every(([a, b]) => this.contains([p[0] + a, p[1] + b]));
        },
        allows(coords) {
            return !this.polys || Geo.densify(coords, 3).every((p) => this._safe(p, 3));
        },
        // Parts of a line that lie inside. Returns the same array object when nothing is cut.
        clip(coords) {
            if (this.allows(coords))
                return [coords];
            const runs = [[]];
            for (const p of Geo.densify(coords, 3)) {
                if (this._safe(p, 5))
                    runs[runs.length - 1].push(p);
                else if (runs[runs.length - 1].length)
                    runs.push([]);
            }
            return runs.filter((r) => r.length > 1).map((r) => Geo.simplify(r, 1));
        }
    };

    /* ===== OVERLAP WITH MAPPED ROADS ===== */
    function runsAlongRoad(pts, pool, maxM, minRunM = 25) {
        const axis = (a, b) => Geo.deg(Math.atan2(b[1] - a[1], (b[0] - a[0]) * Math.cos(Geo.rad(a[1]))));
        const parallel = pts.map((p, i) => {
            const hit = WazeData.nearest(p, maxM, pool);
            if (!hit)
                return false;
            const mine = axis(pts[Math.max(0, i - 2)], pts[Math.min(pts.length - 1, i + 2)]);
            const road = axis(hit.seg.coords[hit.index], hit.seg.coords[hit.index + 1]);
            const diff = Math.abs(mine - road) % 180;
            return Math.min(diff, 180 - diff) <= 30;
        });
        const out = pts.map(() => false);
        for (let i = 0; i < pts.length; i++) {
            if (!parallel[i])
                continue;
            let j = i;
            while (j + 1 < pts.length && parallel[j + 1])
                j++;
            if (Geo.length(pts.slice(i, j + 1)) >= minRunM)
                out.fill(true, i, j + 1);
            i = j;
        }
        return out;
    }

    /* ===== END EXTENSION ===== */
    function extendToRoads(coords, pool) {
        if (!coords || coords.length < 2 || !pool || !pool.length)
            return coords;
        const maxGap = Candidates.radiusFor() + 8;
        const out = coords.slice();
        const tryEnd = (atStart) => {
            const idx = atStart ? 0 : out.length - 1;
            const end = out[idx];
            const hit = WazeData.nearest(end, maxGap, pool);
            if (!hit || hit.dist < 2)
                return;
            const t = hit.seg;
            if (!t.connectable || NEVER_CONNECT.includes(t.roadType))
                return;
            if (lockOf(t) > State.editorRank)
                return;
            let back = atStart ? 1 : out.length - 2;
            while (back > 0 && back < out.length - 1 && Geo.haversine(end, out[back]) < 8)
                back += atStart ? 1 : -1;
            back = Math.max(1, Math.min(out.length - 2, back));
            const ref = end[1];
            const pe = Geo.xy(end, ref),
            pb = Geo.xy(out[back], ref),
            ph = Geo.xy(hit.point, ref);
            const dir = [pe[0] - pb[0], pe[1] - pb[1]],
            to = [ph[0] - pe[0], ph[1] - pe[1]];
            const ld = Math.hypot(dir[0], dir[1]),
            lt = Math.hypot(to[0], to[1]);
            if (!ld || !lt)
                return;
            if ((dir[0] * to[0] + dir[1] * to[1]) / (ld * lt) < 0.5)
                return;
            let target = hit.point;
            const nodes = [t.coords[0], t.coords[t.coords.length - 1]];
            for (const n of nodes)
                if (Geo.haversine(n, hit.point) <= 5) {
                    target = n;
                    break;
                }
            if (atStart)
                out.unshift(target);
            else
                out.push(target);
        };
        tryEnd(true);
        tryEnd(false);
        return out;
    }

    /* ===== JUNCTIONS ===== */
    const Junctions = {
        detect(coords, pool, cutRadius) {
            if (!Settings.get('splitAtJunctions') || !coords || coords.length < 3)
                return [];
            const cuts = new Set();
            const reach = Math.max(3, cutRadius || Settings.get('detectionRadius') || 20);
            const pts = Geo.densify(coords, 3);
            if (pool && pool.length) {
                for (let i = 1; i < pts.length - 1; i++) {
                    const p = pts[i];
                    const hit = WazeData.nearest(p, reach, pool);
                    if (!hit)
                        continue;
                    const t = hit.seg;
                    const atFirst = Geo.haversine(hit.point, t.coords[0]) <= 3;
                    const atLast = Geo.haversine(hit.point, t.coords[t.coords.length - 1]) <= 3;
                    if (atFirst !== atLast) {
                        cuts.add(this._nearestIndex(coords, hit.point));
                    } else if (hit.dist <= 3) {
                        cuts.add(this._nearestIndex(coords, hit.point));
                    }
                }
            }
            const angles = [];
            for (let i = 1; i < coords.length - 1; i++) {
                const a = coords[i - 1],
                b = coords[i],
                c = coords[i + 1];
                const ref = b[1];
                const pa = Geo.xy(a, ref),
                pb = Geo.xy(b, ref),
                pc = Geo.xy(c, ref);
                const v1 = [pb[0] - pa[0], pb[1] - pa[1]],
                v2 = [pc[0] - pb[0], pc[1] - pb[1]];
                const l1 = Math.hypot(v1[0], v1[1]) || 1,
                l2 = Math.hypot(v2[0], v2[1]) || 1;
                const dot = (v1[0] * v2[0] + v1[1] * v2[1]) / (l1 * l2);
                angles.push({
                    i,
                    dev: Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI
                });
            }
            for (const { i, dev } of angles) {
                    if (dev < 70)
                        continue;
                    const before = Geo.haversine(coords[Math.max(0, i - 2)], coords[i]);
                    const after = Geo.haversine(coords[i], coords[Math.min(coords.length - 1, i + 2)]);
                    if (before >= 8 && after >= 8)
                        cuts.add(i);
                }
                return [...cuts].filter((i) => i > 0 && i < coords.length - 1).sort((x, y) => x - y);
            },
            _nearestIndex(coords, pt) {
                let best = 0,
                bd = Infinity;
                for (let i = 0; i < coords.length; i++) {
                    const d = Geo.haversine(coords[i], pt);
                    if (d < bd) {
                        bd = d;
                        best = i;
                    }
                }
                return best;
            },
            split(coords, cuts) {
                if (!cuts || !cuts.length)
                    return [{
                            coords,
                            jStart: false,
                            jEnd: false
                        }
                    ];
                const out = [];
                let prev = 0;
                let jStart = false;
                for (const c of[...cuts, coords.length - 1]) {
                    const piece = coords.slice(prev, c + 1);
                    if (piece.length >= 2)
                        out.push({
                            coords: piece,
                            jStart,
                            jEnd: false
                        });
                    prev = c;
                    jStart = true;
                }
                if (out.length) {
                    out.forEach((p, i) => {
                        p.jStart = i > 0;
                        p.jEnd = i < out.length - 1;
                    });
                }
                return out.length ? out : [{
                        coords,
                        jStart: false,
                        jEnd: false
                    }
                ];
            }
        };

        /* ===== CHAIN BOUNDARY / LINKS ===== */
        const Chain = {
            boundary(pieces, pool) {
                if (!pieces.length)
                    return [];
                const reach = ORIENT_REACH;
                const out = [];
                const first = pieces[0],
                last = pieces[pieces.length - 1];
                for (const [which, idx, piece] of[['start', 0, first], ['end', last.coords.length - 1, last]]) {
                    const pt = piece.coords[idx];
                    const hit = WazeData.nearest(pt, reach, pool);
                    if (!hit)
                        continue;
                    const t = hit.seg;
                    const atFirst = Geo.haversine(hit.point, t.coords[0]) <= 3;
                    const atLast = Geo.haversine(hit.point, t.coords[t.coords.length - 1]) <= 3;
                    if (atFirst === atLast)
                        continue;
                    if (!t.connectable || NEVER_CONNECT.includes(t.roadType))
                        continue;
                    if (lockOf(t) > State.editorRank)
                        continue;
                    const oldNode = atFirst ? 'A' : 'B';
                    const wantNode = oldNode === 'A' ? 'B' : 'A';
                    out.push({
                        which,
                        segId: t.id,
                        segDir: atFirst ? 'A>B' : 'B>A',
                        oldNode,
                        wantNode,
                        lock: lockOf(t),
                        roadType: t.roadType
                    });
                }
                return out;
            },
            strength(c) {
                return (c.lock || 0) * 100 + (c.roadType || 0);
            },
            solve(coords, pool) {
                const cons = this.boundary([{
                                coords
                            }
                        ], pool);
                if (!cons.length)
                    return {
                        flipped: false,
                        cons,
                        breaks: {}
                    };
                const evaluate = (flipped) => {
                    let n = 0,
                    weight = 0;
                    const breaks = {};
                    for (const c of cons) {
                        const present = c.which === 'start' ? (flipped ? 'B' : 'A') : (flipped ? 'A' : 'B');
                        if (present === c.wantNode) {
                            n++;
                            weight += this.strength(c);
                        } else
                            breaks[c.which] = c;
                    }
                    return {
                        n,
                        weight,
                        breaks
                    };
                };
                const normal = evaluate(false),
                flip = evaluate(true);
                const useFlip = flip.n > normal.n || (flip.n === normal.n && flip.weight > normal.weight);
                return {
                    flipped: useFlip,
                    cons,
                    breaks: (useFlip ? flip : normal).breaks
                };
            },
            links(cand) {
                const reach = 3;
                const out = [];
                const ends = [cand.coords[0], cand.coords[cand.coords.length - 1]];
                for (const other of State.candidates.values()) {
                    if (other === cand || other.status !== 'Candidate')
                        continue;
                    const oe = [other.coords[0], other.coords[other.coords.length - 1]];
                    const linked = ends.some((a) => oe.some((b) => Geo.haversine(a, b) <= reach));
                    if (linked)
                        out.push(other);
                }
                return out;
            }
        };
        /* ===== SETTINGS ===== */
        const Settings = {
            data: {
                ...DEFAULT_SETTINGS
            },
            load() {
                try {
                    const saved = JSON.parse(localStorage.getItem('wme-svra-settings') || '{}');
                    Object.assign(this.data, saved);
                    if (saved.settingsRev !== DEFAULT_SETTINGS.settingsRev) {
                        ['minScanZoom', 'focusZoom', 'maxDraftCreationBatch', 'convertDelayMs', 'splitAtJunctions', 'maxPendingEdits', 'unverifiedSoftStopPct', 'settingsRev']
                        .forEach((k) => {
                            this.data[k] = DEFAULT_SETTINGS[k];
                        });
                    }
                    if (this.data.roadPreset === 'service')
                        this.data.roadPreset = 'street';
                    ['traceProfile', 'smoothStraightenTol', 'smoothSimplifyTol', 'smoothMaxNodes']
                    .forEach((k) => {
                        delete this.data[k];
                    });
                    if (saved.responsibilityAcknowledged === true) {
                        const ackedAt = saved.responsibilityAcknowledgedAt || 0;
                        const age = Date.now() - ackedAt;
                        if (ackedAt === 0 || age < RESPONSIBILITY_COOLDOWN_MS) {
                            this.data.responsibilityAcknowledged = true;
                            this.data.responsibilityAcknowledgedAt = ackedAt;
                        } else {
                            this.data.responsibilityAcknowledged = false;
                            this.data.responsibilityAcknowledgedAt = 0;
                        }
                    }
                    if (!['auto', 'time', 'day', 'dark'].includes(this.data.theme))
                        this.data.theme = 'auto';
                    ['darkFrom', 'darkTo'].forEach((k) => {
                        const h = this.data[k];
                        if (!Number.isInteger(h) || h < 0 || h > 23)
                            this.data[k] = DEFAULT_SETTINGS[k];
                    });
                    this.save();
                } catch (e) { /* keep defaults */
                }
            },
            save() {
                try {
                    localStorage.setItem('wme-svra-settings', JSON.stringify(this.data));
                } catch (e) {}
            },
            get(k) {
                return this.data[k];
            },
            set(k, v) {
                this.data[k] = v;
                this.save();
            },
            async roadTypeFor(key) {
                const preset = PRESETS.find((p) => p.key === key) || PRESETS[0];

                let types = [];
                try {
                    types = sdk.DataModel.Segments.getRoadTypes();
                    if (isPromise(types))
                        types = await types;
                } catch (err) {
                    Log.w('roadTypeFor: getRoadTypes failed; using the preset directly', err);
                    return preset.roadType;
                }
                types = Array.isArray(types) ? types : [];

                const known = types.some((t) => t && (t.id === preset.roadType || t.roadType === preset.roadType));

                if (types.length && !known) {
                    Log.w(`roadTypeFor: ${preset.roadType} (${preset.label}) not in getRoadTypes(); falling back to Street.`);
                    return 1;
                }
                return preset.roadType;
            }
        };
        /* ===== STATE ===== */
        const State = {
            candidates: new Map(),
            generated: new Map(),
            counters: {
                C: 0,
                S: 0,
                seq: 0
            },
            trash: [],
            scanning: false,
            editorRank: 0,
            gatedUntilSaved: false // NEW — set after a Convert pass in 'gated' mode
        };
        const nextId = (p) => `${p}-${String(++State.counters[p]).padStart(3, '0')}`;
        const idNum = (id) => parseInt(String(id).split('-')[1], 10) || 0;

        /* ===== SEGMENT CACHE ===== */
        const SEG_CACHE = new Map();
        const SEG_CACHE_MAX = 200;

        /* ===== WAZE DATA ===== */
        const WazeData = {
            cache: null,
            cacheAt: 0,
            refreshing: null,
            CACHE_TTL_MS: 2 * 60 * 1000,

            all() {
                return this.cache || [];
            },
            invalidate() {
                this.cache = null;
                this.cacheAt = 0;
                SEG_CACHE.clear();
            },
            stale(ttlMs = 1500) {
                return !this.cache || (Date.now() - this.cacheAt) >= ttlMs;
            },

            async refresh(force = false) {
                if (!force && this.cache && this.cache.length && (Date.now() - this.cacheAt) < this.CACHE_TTL_MS)
                    return;
                if (this.refreshing)
                    return this.refreshing;
                this.refreshing = (async() => {
                    try {
                        await null;
                        let segs = sdk.DataModel.Segments.getAll();
                        if (isPromise(segs))
                            segs = await segs;
                        const ownDraftIds = new Set();
                        State.generated.forEach((g) => {
                            if (!g.saved && g.allIds && g.allIds.length)
                                g.allIds.forEach((id) => ownDraftIds.add(id));
                        });
                        this.cache = (segs || [])
                        .filter((s) => s && s.geometry && s.geometry.coordinates && s.geometry.coordinates.length > 1 && !ownDraftIds.has(s.id))
                        .map((s) => ({
                                id: s.id,
                                roadType: s.roadType,
                                lockRank: (typeof s.lockRank === 'number' ? s.lockRank : (typeof s.rank === 'number' ? s.rank : 0)),
                                connectable: isConnectable(s.roadType),
                                isBtoA: !!s.isBtoA,
                                coords: s.geometry.coordinates,
                                bbox: Geo.bbox(s.geometry.coordinates)
                            }));
                        this.cacheAt = Date.now();
                    } catch (err) {
                        Log.e('WazeData.refresh failed', err);
                    } finally {
                        this.refreshing = null;
                    }
                })();
                return this.refreshing;
            },
            inBox(box) {
                return this.all().filter((s) => Geo.bboxOverlap(s.bbox, box));
            },

            nearest(coord, maxM, pool) {
                const box = Geo.bboxPad([coord[0], coord[1], coord[0], coord[1]], maxM);
                let best = null;
                for (const s of pool || this.inBox(box)) {
                    if (!Geo.bboxOverlap(s.bbox, box))
                        continue;
                    const r = Geo.nearestOnLine(coord, s.coords);
                    if (r && r.dist <= maxM && (!best || r.dist < best.dist))
                        best = {
                            seg: s,
                            dist: r.dist,
                            point: r.point,
                            index: r.index
                        };
                }
                return best;
            }
        };

        /* ===== MAP HELPERS ===== */
        const MapUtil = {
            async extent() {
                let e = sdk.Map.getMapExtent();
                if (isPromise(e))
                    e = await e;
                let a = Array.isArray(e) ? e : [e.left ?? e.west ?? e.minX, e.bottom ?? e.south ?? e.minY, e.right ?? e.east ?? e.maxX, e.top ?? e.north ?? e.maxY];
                if (a[0] > a[2])
                    a = [a[2], a[1], a[0], a[3]];
                if (a[1] > a[3])
                    a = [a[0], a[3], a[2], a[1]];
                return a;
            },
            viewportEl() {
                return safe('getMapViewportElement', () => sdk.Map.getMapViewportElement()) || document.querySelector('#WazeMap, .olMap');
            },
            async centerNow() {
                try {
                    let c = sdk.Map.getMapCenter();
                    if (isPromise(c))
                        c = await c;
                    return c && typeof c.lon === 'number' && typeof c.lat === 'number' ? c : null;
                } catch (err) {
                    Log.w('getMapCenter failed', err);
                    return null;
                }
            },
            async zoom() {
                try {
                    let z = sdk.Map.getZoomLevel();
                    if (isPromise(z))
                        z = await z;
                    return typeof z === 'number' ? z : null;
                } catch (err) {
                    Log.w('getZoomLevel failed', err);
                    return null;
                }
            },
            async focus(coord, zoomLevel) {
                const z = zoomLevel ?? Settings.get('focusZoom');
                try {
                    await sdk.Map.setMapCenter({
                        lonLat: {
                            lon: coord[0],
                            lat: coord[1]
                        },
                        zoomLevel: z
                    });
                    return;
                } catch (err) {
                    Log.w('setMapCenter with zoomLevel failed, trying separately', err);
                }
                await this.center(coord);
                try {
                    await sdk.Map.setZoomLevel({
                        zoomLevel: z
                    });
                } catch (err) {
                    Log.w('setZoomLevel failed', err);
                }
            },
            async center(coord) {
                try {
                    await sdk.Map.setMapCenter({
                        lonLat: {
                            lon: coord[0],
                            lat: coord[1]
                        }
                    });
                } catch (err) {
                    Log.e('setMapCenter failed', err);
                }
            }
        };
        /* ===== COVERAGE LAYER ===== */
        const Coverage = {
            visible: false,
            created: false,
            manual: false,
            init() {
                try {
                    sdk.Map.addTileLayer({
                        layerName: LAYER_COVERAGE,
                        layerOptions: {
                            tileHeight: 256,
                            tileWidth: 256,
                            url: {
                                fileName: TILE_FILE,
                                servers: TILE_SERVERS
                            }
                        }
                    });
                    this.created = true;
                } catch (err) {
                    Log.e('coverage tile layer', err);
                }
                safe('coverage checkbox', () => sdk.LayerSwitcher.addLayerCheckbox({
                        isChecked: false,
                        name: LAYER_COVERAGE
                    }));
                this.setVisible(false);
            },
            setVisible(v) {
                this.visible = v;
                if (this.created)
                    safe('cov vis', () => sdk.Map.setLayerVisibility({
                            layerName: LAYER_COVERAGE,
                            visibility: v
                        }));
                safe('cov cb', () => sdk.LayerSwitcher.setLayerCheckboxChecked({
                        isChecked: v,
                        name: LAYER_COVERAGE
                    }));
            },
            toggle() {
                this.manual = !this.visible;
                this.setVisible(!this.visible);
            },
            watchStreetView() {
                const show = () => {
                    if (Settings.get('autoCoverage'))
                        this.setVisible(true);
                };
                const hide = () => {
                    if (!Settings.get('autoCoverage') || this.manual)
                        return;
                    if (safe('svActive', () => (sdk.StreetView && typeof sdk.StreetView.isActive === 'function' ? sdk.StreetView.isActive() : sdk.Map.isStreetViewActive()), false))
                        return;
                    this.setVisible(false);
                };
                safe('sv-activated', () => sdk.Events.on({
                        eventName: 'wme-street-view-button-activated',
                        eventHandler: show
                    }));
                safe('sv-deactivated', () => sdk.Events.on({
                        eventName: 'wme-street-view-button-deactivated',
                        eventHandler: hide
                    }));
                safe('sv-visibility', () => sdk.Events.on({
                        eventName: 'wme-street-view-panel-visibility-changed',
                        eventHandler: (a) => (a.isVisible ? show() : hide())
                    }));
            }
        };

        /* ===== WME SUGGESTION (TASK) LAYER: ON during import, OFF afterwards ===== */
        const SuggestionLayer = {
            visible: false,
            active: 0,
            didWeEnableIt: false, // true when this pass switched something ON (import then waits for data)
            offBefore: new Set(), // Layer Switcher boxes that were unticked before the import
            unsupported: false, // true when the SDK rejects the call

            _toggles() {
                return [...document.querySelectorAll('[id^="layer-switcher-"]')]
                .filter((el) => typeof el.checked === 'boolean');
            },
            // boxes (e.g. the parent "Tasks" group) that were off before and are ticked now
            _turnedOn() {
                return this._toggles().filter((el) => this.offBefore.has(el.id) && el.checked && !el.disabled);
            },

            async begin() {
                if (this.active++ > 0)
                    return;
                this.offBefore = new Set(this._toggles().filter((el) => !el.checked).map((el) => el.id));
                const before = await this._read();
                // Always call it: showing the layer also switches on its parent group.
                const ok = await this._setOnce(true);
                const t0 = Date.now();
                while (ok && Date.now() - t0 < 3000) {
                    if ((await this._read()) === true)
                        break;
                    await sleep(150);
                }
                this.didWeEnableIt = ok && (before !== true || this._turnedOn().length > 0);
                Log.i(`suggestion layer before import: ${before}; switched on by script: ${this.didWeEnableIt}`);
            },

            async end() {
                this.active = Math.max(0, this.active - 1);
                if (this.active > 0)
                    return;
                this.didWeEnableIt = false;
                for (let i = 0; i < 4; i++) {
                    await this._setOnce(false); // 1. suggestion layer off
                    await sleep(400);
                    this._turnedOn().forEach((el) => { // 2. parent group back off
                        Log.i(`unticking ${el.id}`);
                        el.click();
                    });
                    await sleep(1500); // WME may re-show it when data reloads
                    if ((await this._read()) !== true && !this._turnedOn().length) {
                        Log.i('suggestion/task layer disabled after import');
                        return;
                    }
                    Log.w(`layer still ON after attempt ${i + 1}; retrying`);
                }
                UI.notify('Could not turn the task layer off. Please untick it in the layer menu.', 'warn');
            },

            async _read() {
                try {
                    let v = sdk.LayerSwitcher.getWMELayerVisibility({
                        layerName: LAYER_WME_SUGGESTIONS
                    });
                    if (isPromise(v))
                        v = await v;
                    return typeof v === 'boolean' ? v : null;
                } catch (err) {
                    this.unsupported = true;
                    Log.e('sugg layer read failed', err);
                    return null;
                }
            },

            // The SDK runs in 'async' mode, so the call must be awaited,
            // otherwise a rejection escapes try/catch.
            async _setOnce(want) {
                try {
                    await sdk.LayerSwitcher.setWMELayerVisibility({
                        layerName: LAYER_WME_SUGGESTIONS,
                        isVisible: want
                    });
                } catch (err) {
                    this.unsupported = true;
                    Log.e('sugg layer visibility change failed', err);
                    return false;
                }
                this.visible = want;
                Log.i(`WME suggestion layer ${want ? 'enabled' : 'disabled'}`);
                return true;
            },

            async init() {
                this.visible = (await this._read()) === true;
            }
        };
        /* ===== CELL / PATH EXTRACTION ===== */
        const CELL_KEY = 16777216;
        const cellKey = (gx, gy) => gx * CELL_KEY + gy;
        const cellXY = (k) => {
            const gy = k % CELL_KEY;
            return [(k - gy) / CELL_KEY, gy];
        };

        function components(set) {
            const seen = new Set(),
            out = [];
            for (const k of set) {
                if (seen.has(k))
                    continue;
                const comp = new Set();
                const stack = [k];
                seen.add(k);
                while (stack.length) {
                    const c = stack.pop();
                    comp.add(c);
                    const [gx, gy] = cellXY(c);
                    for (let dx = -1; dx <= 1; dx++)
                        for (let dy = -1; dy <= 1; dy++) {
                            const nk = cellKey(gx + dx, gy + dy);
                            if (set.has(nk) && !seen.has(nk)) {
                                seen.add(nk);
                                stack.push(nk);
                            }
                        }
                }
                out.push(comp);
            }
            return out;
        }

        // Neighbour offsets, clockwise from north.
        const RING = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];

        // Zhang-Suen thinning: shrink the coverage band to a one-cell centre line.
        function thin(cells) {
            const set = new Set(cells);
            for (let changed = true; changed; ) {
                changed = false;
                for (const step of[0, 1]) {
                    const drop = [];
                    for (const k of set) {
                        const [x, y] = cellXY(k);
                        const p = RING.map(([dx, dy]) => (set.has(cellKey(x + dx, y + dy)) ? 1 : 0));
                        const count = p.reduce((s, v) => s + v, 0);
                        if (count < 2 || count > 6)
                            continue;
                        let rises = 0;
                        for (let i = 0; i < 8; i++)
                            if (!p[i] && p[(i + 1) % 8])
                                rises++;
                        if (rises !== 1)
                            continue;
                        const [n, , e, , so, , w] = p;
                        if (step === 0 ? (n && e && so) || (e && so && w) : (n && e && w) || (n && so && w))
                            continue;
                        drop.push(k);
                    }
                    drop.forEach((k) => set.delete(k));
                    if (drop.length)
                        changed = true;
                }
            }
            return set;
        }

        // Turns a centre line into junctions (nodes) and the stretches between them (edges).
        function lineGraph(skel) {
            const links = new Map();
            for (const k of skel) {
                const [x, y] = cellXY(k);
                const has = (dx, dy) => skel.has(cellKey(x + dx, y + dy));
                links.set(k, RING.filter(([dx, dy]) => has(dx, dy) && !(dx && dy && (has(dx, 0) || has(0, dy))))
                    .map(([dx, dy]) => cellKey(x + dx, y + dy)));
            }
            const nodeOf = new Map(),
            nodes = [];
            const addNode = (members) => {
                const xy = members.map(cellXY);
                members.forEach((m) => nodeOf.set(m, nodes.length));
                nodes.push({
                    members,
                    p: [xy.reduce((s, q) => s + q[0], 0) / xy.length, xy.reduce((s, q) => s + q[1], 0) / xy.length]
                });
            };
            for (const [k, l] of links) {
                if (nodeOf.has(k) || l.length === 2 || !l.length)
                    continue;
                const members = [k];
                if (l.length > 2) {
                    const seen = new Set(members);
                    for (let h = 0; h < members.length; h++)
                        for (const n of links.get(members[h]))
                            if (!seen.has(n) && links.get(n).length > 2) {
                                seen.add(n);
                                members.push(n);
                            }
                }
                addNode(members);
            }
            const edges = [],
            used = new Set();
            const walk = (from, next) => {
                const a = nodeOf.get(from);
                const pts = [nodes[a].p];
                let prev = from,
                cur = next;
                while (!nodeOf.has(cur)) {
                    used.add(cur);
                    pts.push(cellXY(cur));
                    const n = links.get(cur).find((x) => x !== prev);
                    prev = cur;
                    cur = n;
                }
                const b = nodeOf.get(cur);
                pts.push(nodes[b].p);
                edges.push({
                    a,
                    b,
                    pts
                });
            };
            const direct = new Set();
            const fromNode = (node) => {
                for (const m of node.members)
                    for (const n of links.get(m)) {
                        if (!nodeOf.has(n)) {
                            if (!used.has(n))
                                walk(m, n);
                        } else if (nodeOf.get(n) !== nodeOf.get(m)) {
                            const key = [nodeOf.get(m), nodeOf.get(n)].sort().join('-');
                            if (!direct.has(key)) {
                                direct.add(key);
                                walk(m, n);
                            }
                        }
                    }
            };
            nodes.slice().forEach(fromNode);
            for (const [k, l] of links) // closed loops with no junction on them
                if (l.length === 2 && !used.has(k) && !nodeOf.has(k)) {
                    addNode([k]);
                    fromNode(nodes[nodes.length - 1]);
                }
            return {
                nodes,
                edges
            };
        }

        const runLength = (pts) => pts.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0);

        // Chains edges into whole streets: at each junction the straightest pair continues.
        function chainStreets({ nodes, edges }, width) {
            const degree = () => {
                const d = new Map();
                edges.forEach((e) => [e.a, e.b].forEach((n) => d.set(n, (d.get(n) || 0) + 1)));
                return d;
            };
            const deg = degree();
            // thinning leaves small whiskers on the sides of a band
            edges = edges.filter((e) => {
                const tail = (deg.get(e.a) === 1 && deg.get(e.b) > 2) || (deg.get(e.b) === 1 && deg.get(e.a) > 2);
                return !(tail && runLength(e.pts) < width * 1.5 + 2);
            });
            // a crossroads often thins to two junctions a few cells apart: join them
            const root = nodes.map((_, i) => i);
            const find = (i) => (root[i] === i ? i : (root[i] = find(root[i])));
            const d2 = degree();
            edges = edges.filter((e) => {
                if (d2.get(e.a) > 2 && d2.get(e.b) > 2 && runLength(e.pts) < width + 2) {
                    root[find(e.a)] = find(e.b);
                    return false;
                }
                return true;
            });
            const groups = new Map();
            nodes.forEach((n, i) => {
                const r = find(i);
                if (!groups.has(r))
                    groups.set(r, []);
                groups.get(r).push(n.p);
            });
            edges.forEach((e) => {
                e.a = find(e.a);
                e.b = find(e.b);
                const mid = (n) => {
                    const g = groups.get(n);
                    return [g.reduce((s, p) => s + p[0], 0) / g.length, g.reduce((s, p) => s + p[1], 0) / g.length];
                };
                e.pts = [mid(e.a), ...e.pts.slice(1, -1), mid(e.b)];
            });
            const ends = new Map(); // node -> edge ends touching it
            edges.forEach((e, i) => [0, 1].forEach((side) => {
                    const n = side ? e.b : e.a;
                    const pts = side ? e.pts.slice().reverse() : e.pts;
                    const look = pts[Math.min(pts.length - 1, Math.round(width) + 6)];
                    if (!ends.has(n))
                        ends.set(n, []);
                    ends.get(n).push({
                        key: i * 2 + side,
                        angle: Math.atan2(look[1] - pts[0][1], look[0] - pts[0][0])
                    });
                }));
            const partner = new Map();
            for (const list of ends.values()) {
                const options = [];
                for (let i = 0; i < list.length; i++)
                    for (let j = i + 1; j < list.length; j++) {
                        let gap = Math.abs(list[i].angle - list[j].angle);
                        if (gap > Math.PI)
                            gap = 2 * Math.PI - gap;
                        const bend = 180 - Geo.deg(gap);
                        if (list.length === 2 || bend <= 45)
                            options.push([bend, list[i].key, list[j].key]);
                    }
                for (const [, x, y] of options.sort((p, q) => p[0] - q[0]))
                    if (!partner.has(x) && !partner.has(y)) {
                        partner.set(x, y);
                        partner.set(y, x);
                    }
            }
            const done = new Set(),
            streets = [];
            const follow = (key) => {
                let pts = [];
                for (let k = key; k !== undefined; k = partner.get(k ^ 1)) {
                    const i = k >> 1;
                    if (done.has(i))
                        break;
                    done.add(i);
                    const part = k & 1 ? edges[i].pts.slice().reverse() : edges[i].pts;
                    pts = pts.concat(pts.length ? part.slice(1) : part);
                }
                if (pts.length > 1)
                    streets.push(pts);
            };
            for (let k = 0; k < edges.length * 2; k++)
                if (!partner.has(k) && !done.has(k >> 1))
                    follow(k);
            for (let k = 0; k < edges.length * 2; k += 2) // loops
                if (!done.has(k >> 1))
                    follow(k);
            return streets;
        }

        function smoothTrace(pts) {
            const last = pts.length - 1;
            let out = pts;
            for (let pass = 0; pass < 2; pass++) {
                out = out.map((p, i) => {
                    const h = Math.min(2, i, last - i);
                    if (!h)
                        return p;
                    const win = out.slice(i - h, i + h + 1);
                    return [win.reduce((s, q) => s + q[0], 0) / win.length, win.reduce((s, q) => s + q[1], 0) / win.length];
                });
            }
            return out;
        }

        // One path per street (cell coordinates), longest first.
        function extractPaths(cells, minCells) {
            const paths = [];
            for (const comp of components(cells)) {
                if (comp.size < minCells)
                    continue;
                const skel = thin(comp);
                const width = Math.min(12, comp.size / Math.max(1, skel.size));
                for (const street of chainStreets(lineGraph(skel), width))
                    if (runLength(street) >= minCells - 1)
                        paths.push(smoothTrace(street));
            }
            return paths.sort((p, q) => runLength(q) - runLength(p));
        }

        /* ===== MAP-LOAD WAITER ===== */
        const MapLoad = {
            waiters: new Set(),
            lastAt: 0,
            async settle(quietMs = 900, maxMs = 8000) {
                const end = Date.now() + maxMs;
                while (Date.now() < end) {
                    if (Date.now() - this.lastAt >= quietMs)
                        return true;
                    await sleep(150);
                }
                return false;
            },
            notify() {
                this.lastAt = Date.now();
                this.waiters.forEach((w) => w());
            },
            wait({
                timeoutMs = 10000,
                quietMs = 600
            } = {}) {
                return new Promise((resolve) => {
                    let quiet = null,
                    hard = null,
                    done = false;
                    const finish = (v) => {
                        if (done)
                            return;
                        done = true;
                        clearTimeout(quiet);
                        clearTimeout(hard);
                        this.waiters.delete(onEvt);
                        resolve(v);
                    };
                    const onEvt = () => {
                        clearTimeout(quiet);
                        quiet = setTimeout(() => finish(true), quietMs);
                    };
                    hard = setTimeout(() => finish(false), timeoutMs);
                    this.waiters.add(onEvt);
                });
            }
        };
        /* ===== CANDIDATES ===== */
        const CITY_ZOOM = 17; // from this map zoom, Scan and Import SUG use tighter distances
        const Candidates = {
            _pass: null, // limits for the scan or import in progress
            limits(mapZoom) {
                const radius = Settings.get('detectionRadius'),
                minLen = Settings.get('minCandidateLength');
                return mapZoom >= CITY_ZOOM ? {
                    city: true,
                    radius: Math.min(radius, 8),
                    minLen: Math.min(minLen, 20),
                    cover: 6,
                    spacing: 10
                } : {
                    city: false,
                    radius,
                    minLen,
                    cover: 12,
                    spacing: Math.max(radius, 25)
                };
            },
            // each candidate keeps the radius it was created with, so later checks do not delete it
            radiusFor(c) {
                return (c && c.radius) || (this._pass ? this._pass.radius : Settings.get('detectionRadius'));
            },
            minLen() {
                return this._pass ? this._pass.minLen : Settings.get('minCandidateLength');
            },
            _canvas: null,
            _ctx: null,
            _getCanvas() {
                if (!this._canvas) {
                    this._canvas = document.createElement('canvas');
                    this._canvas.width = this._canvas.height = 256;
                    this._ctx = this._canvas.getContext('2d', {
                        willReadFrequently: true
                    });
                }
                return this._ctx;
            },

            // FIX #2: small canvas for cheap alpha readback at cell resolution.
            _getSmallCanvas(cpt) {
                if (!this._small) {
                    this._small = document.createElement('canvas');
                    this._smallCtx = this._small.getContext('2d', {
                        willReadFrequently: true,
                        alpha: true
                    });
                }
                if (this._small.width !== cpt) {
                    this._small.width = this._small.height = cpt;
                }
                return this._smallCtx;
            },
            async sampleCoverage(plan) {
                const { zoom: SAMPLE_ZOOM, x0, x1, y0, y1 } = plan;
                const CPT = 256 / CELL_PX;
                this._origin = [x0 * CPT - 16, y0 * CPT - 16];
                Log.i(`scan plan: z${SAMPLE_ZOOM}, ${plan.tiles} tiles (budget ${plan.maxTiles})${plan.shrunk ? ', centre area only' : ''}`);
                if (plan.shrunk)
                    UI.notify('Viewport large: scanning the framed centre area only.', 'info');

                showScanFrame(plan.extent, {
                    x0,
                    x1,
                    y0,
                    y1,
                    zoom: SAMPLE_ZOOM
                }, 'scanFrame');
                const cells = new Set();
                let ok = 0,
                attempted = 0,
                firstFail = null;
                const queue = [];
                for (let tx = x0; tx <= x1; tx++)
                    for (let ty = y0; ty <= y1; ty++)
                        queue.push([tx, ty]);
                const tStart = performance.now();

                const worker = async() => {
                    // FIX: Each worker gets its own private small canvas to prevent drawing collisions
                    const localCanvas = document.createElement('canvas');
                    localCanvas.width = localCanvas.height = CPT;
                    const sctx = localCanvas.getContext('2d', {
                        willReadFrequently: true,
                        alpha: true
                    });
                    sctx.imageSmoothingEnabled = false;

                    while (queue.length) {
                        const [tx, ty] = queue.pop();
                        attempted++;
                        let bmp;
                        try {
                            bmp = await fetchTileCached(tx, ty, SAMPLE_ZOOM);
                        } catch (err) {
                            if (!firstFail)
                                firstFail = `tile ${tx},${ty},${SAMPLE_ZOOM}: ${err.message}`;
                            Log.w('tile FAIL', tx, ty, SAMPLE_ZOOM, err.message);
                            continue;
                        }
                        let data;
                        try {
                            sctx.clearRect(0, 0, CPT, CPT);
                            sctx.drawImage(bmp, 0, 0, 256, 256, 0, 0, CPT, CPT);
                            data = sctx.getImageData(0, 0, CPT, CPT).data;
                        } catch (err) {
                            TILE_CACHE.delete(`${SAMPLE_ZOOM}/${tx}/${ty}`);
                            if (err && err.name === 'SecurityError')
                                throw new Error('Canvas tainted (CORS). Coverage cannot be sampled.');
                            continue;
                        }
                        ok++;
                        for (let cy = 0; cy < CPT; cy++) {
                            for (let cx = 0; cx < CPT; cx++) {
                                const i = (cy * CPT + cx) * 4;
                                if (data[i + 3] > 40) {
                                    cells.add(cellKey(tx * CPT + cx - this._origin[0], ty * CPT + cy - this._origin[1]));
                                }
                            }
                        }
                    }
                };
                await Promise.all(Array.from({
                        length: TILE_CONCURRENCY
                    }, worker));
                this._scanTiming = {
                    fetchMs: Math.round(performance.now() - tStart),
                    tiles: ok
                };
                if (!ok) {
                    throw new Error(
                        `No coverage tiles loaded. Attempted ${attempted} tiles at z${SAMPLE_ZOOM} ` +
`(x ${x0}-${x1}, y ${y0}-${y1}). First failure: ${firstFail || 'none reported'}`);
                }
                Log.i(`tiles loaded: ${ok}/${attempted}`);
                return cells;
            },

            async waitForRoads() {
                UI.setBusy(true, 'Waiting for WME to finish loading the roads...');
                let prevN = -1,
                stable = 0;
                const t0w = Date.now();
                let giveUp = t0w + 3000;
                while (Date.now() < giveUp) {
                    await WazeData.refresh(true);
                    const n = WazeData.inBox(await MapUtil.extent()).length;
                    if (n === 0)
                        giveUp = Math.max(giveUp, t0w + 12000); // no roads yet: WME is probably still loading them, so wait longer
                    let loading = false;
                    try {
                        let l = sdk.State.isMapLoading();
                        if (isPromise(l))
                            l = await l;
                        loading = !!l;
                    } catch (e) { /* older WME: ignore */ }
                    const quiet = Date.now() - MapLoad.lastAt >= 900 && !loading;
                    const need = (n === 0 && WazeData.all().length === 0) ? 6 : 2;
                    if (n === prevN && quiet) {
                        if (++stable >= need)
                            break;
                    } else
                        stable = 0;
                    prevN = n;
                    await sleep(500);
                }
                if (Date.now() >= giveUp)
                    Log.w('road data was still changing; continuing with what is loaded');
            },

            // Cut candidates back to the editable area; delete those entirely outside it.
            trimToEditArea() {
                const result = {
                    removed: 0,
                    trimmed: 0
                };
                for (const c of[...State.candidates.values()]) {
                    if (c.status !== 'Candidate')
                        continue;
                    const pieces = EditArea.clip(c.coords);
                    if (pieces.length === 1 && pieces[0] === c.coords)
                        continue;
                    const minLen = Math.min(this.minLen(), c.radius && c.radius < Settings.get('detectionRadius') ? 20 : Infinity);
                    const good = pieces.filter((piece) => Geo.length(piece) >= minLen);
                    if (!good.length) {
                        State.candidates.delete(c.id);
                        result.removed++;
                        continue;
                    }
                    good.forEach((coords, i) => {
                        const part = i ? {
                            ...c,
                            id: nextId('C')
                        } : c;
                        part.coords = coords;
                        part.length = Geo.length(coords);
                        part.origStart = part.origEnd = null;
                        part.jStart = part.jEnd = false;
                        this.restampSeams(part);
                        State.candidates.set(part.id, part);
                    });
                    result.trimmed++;
                }
                return result;
            },
            areaNote(r) {
                if (!EditArea.polys)
                    return ' Your editable area could not be read, so check candidates near its edge.';
                return r.removed || r.trimmed ? ` Editable area: ${r.removed} outside removed, ${r.trimmed} trimmed at the edge.` : '';
            },

            async scan() {
                if (State.scanning) {
                    UI.notify('A scan or import is already running.', 'warn');
                    return 0;
                }
                if (Generated.busy || Generated._waiting) {
                    UI.notify('A conversion batch is running. Let it finish (or stop it) before scanning again.', 'warn');
                    return 0;
                }
                State.scanning = true;
                UI.setBusy(true, 'Scanning viewport...');
                const t0 = performance.now();
                try {
                    await WazeData.refresh(true);
                    let zoom = await MapUtil.zoom();
                    if (zoom !== null && zoom < Settings.get('minScanZoom')) {
                        const need = Settings.get('minScanZoom');
                        const ext0 = await MapUtil.extent();
                        const cx = (ext0[0] + ext0[2]) / 2,
                        cy = (ext0[1] + ext0[3]) / 2;
                        Log.i(`auto-zoom from ${zoom} to ${need} to bring every street into view`);
                        UI.setBusy(true, 'Zooming in and waiting for WME to load the roads...');
                        const loadedAfterZoom = MapLoad.wait({
                            timeoutMs: 3000,
                            quietMs: 700
                        });
                        await MapUtil.focus([cx, cy], need);
                        if (!(await loadedAfterZoom))
                            Log.d('no map-data event after the auto-zoom; checking the road count instead');
                        await WazeData.refresh(true);
                        zoom = await MapUtil.zoom();
                        if (zoom !== null && zoom < need) {
                            throw new Error(`Still at zoom ${zoom} (needed ${need}); WME refused to zoom. Zoom in manually and Scan again.`);
                        }
                    }
                    await this.waitForRoads();
                    let extent = await MapUtil.extent();
                    if (!WazeData.all().length) {
                        await sleep(700);
                        await WazeData.refresh(true);
                    }
                    const inView = WazeData.inBox(extent).length;
                    Log.i(`scan: ${WazeData.all().length} roads known to the script, ${inView} in view, zoom ${await MapUtil.zoom()}`);
                    if (State.candidates.size) {
                        const pruned = Candidates.pruneMapped();
                        if (pruned.removed > 0)
                            Log.i(`Removed ${pruned.removed} invalid candidate(s).`);
                    }

                    const mapZoom = await MapUtil.zoom();
                    this._pass = this.limits(mapZoom);
                    const detection = this._pass.radius;
                    const plan = planScan(extent);
                    const cells = await this.sampleCoverage(plan);
                    extent = plan.extent;
                    // Rescan: snapshot, then drop live candidates that lie fully inside the scan frame
                    // (ticked or not). They are rebuilt below from the current map.
                    const inFrame = (p) => p[0] >= extent[0] && p[0] <= extent[2] && p[1] >= extent[1] && p[1] <= extent[3];
                    const previous = [];
                    for (const old of[...State.candidates.values()]) {
                        if (old.status !== 'Candidate')
                            continue;
                        if (old.source === 'google')
                            continue;
                        // Candidates crossing the frame edge are left alone (they can't be rebuilt completely).
                        if (!old.coords.every(inFrame))
                            continue;
                        previous.push({
                            coords: old.coords,
                            selected: !!old.selected,
                            oneWay: !!old.oneWay,
                            flowLocked: !!old.flowLocked
                        });
                        State.candidates.delete(old.id);
                    }
                    const cleared = previous.length;
                    if (cleared)
                        Log.i(`rescan: cleared ${cleared} old candidate(s) in the scan area`);
                    const SAMPLE_ZOOM = plan.zoom;
                    const wazeSegs = WazeData.inBox(Geo.bboxPad(extent, detection + 50));
                    const toLonLat = ([gx, gy]) => Geo.pixelToLonLat((gx + this._origin[0] + 0.5) * CELL_PX, (gy + this._origin[1] + 0.5) * CELL_PX, SAMPLE_ZOOM);
                    const cellCenter = (k) => toLonLat(cellXY(k));
                    const midLat = (extent[1] + extent[3]) / 2;
                    const index = wazeSegs.length ? buildRoadIndex(wazeSegs, [(extent[0] + extent[2]) / 2, midLat], Math.max(detection, 10)) : null;
                    const free = new Set();

                    const candSegs = [];
                    for (const c of State.candidates.values()) {
                        if (c.status === 'Candidate' || c.status === 'Drafted') {
                            for (let i = 1; i < c.coords.length; i++)
                                candSegs.push([c.coords[i - 1], c.coords[i]]);
                        }
                    }
                    const candIndex = candSegs.length ? buildRoadIndex(candSegs.map((e) => ({
                                    coords: e
                                })), [(extent[0] + extent[2]) / 2, midLat], this._pass.spacing) : null;

                    for (const k of cells) {
                        const c = cellCenter(k);
                        if (c[0] < extent[0] || c[0] > extent[2] || c[1] < extent[1] || c[1] > extent[3])
                            continue;
                        if (index && index.near(c[0], c[1], detection))
                            continue;
                        if (candIndex && candIndex.near(c[0], c[1], this._pass.spacing))
                            continue;
                        free.add(k);
                    }
                    const cellM = (CELL_PX * 156543.03392 * Math.cos(Geo.rad(midLat))) / 2 ** SAMPLE_ZOOM;
                    const minCells = Math.max(4, Math.ceil(this._pass.minLen / cellM));
                    const paths = extractPaths(free, minCells);
                    const stats = {
                        added: 0,
                        merged: 0,
                        duplicate: 0,
                        full: 0,
                        split: 0
                    };
                    for (const path of paths) {
                        const coords = Geo.simplify(path.map(toLonLat), 1);
                        if (coords.length < 2 || Geo.length(coords) < this._pass.minLen)
                            continue;
                        this.absorb(extendToRoads(coords, wazeSegs), stats, wazeSegs);
                    }

                    // NEW: Merge continuations before pruning
                    this.mergeCandidates();
                    this.pruneMapped(); // Run prune here so the UI reflects true state before notifying
                    await EditArea.load();
                    const area = this.trimToEditArea();
                    // Carry ticks / 1W / flow over to rebuilt candidates that still match an old one.
                    const kept = this.carryOver(previous);

                    const t = this._scanTiming || {};
                    Log.i(`scan timings: total ${Math.round(performance.now() - t0)} ms, fetch+decode ${t.fetchMs ?? '?'} ms for ${t.tiles ?? '?'} tiles, ` +
`candidates: ${stats.added} new / ${stats.merged} merged / ${stats.split} split / ${stats.duplicate} dup`);
                    UI.notify(`${this._pass.city ? 'City mode. ' : ''}Rescan: ${cleared} old refreshed (${kept} kept ticks/settings), +${stats.added} new, ${stats.merged} continued, ${stats.split} split, ${stats.duplicate} dup. Candidates: ${this.liveCount()}.${this.areaNote(area)}${inView ? '' : ' WARNING: no mapped roads were loaded in view, so the existing-road check could not run. New candidates may lie on top of mapped roads. Wait for the roads to draw, then Scan again.'}}`,
                        !inView ? 'warn' : (stats.added || stats.merged ? 'ok' : 'info'));
                    UI.changed();
                    return stats.added + stats.merged;
                } catch (err) {
                    Log.e('scan', err);
                    UI.notify(`Scan failed: ${err.message}`, 'err');
                    return 0;
                } finally {
                    this._pass = null;
                    State.scanning = false;
                    UI.setBusy(false);
                    clearScanFrame();
                    UI.changed(); // UI.changed() already calls CandidateLayer.refresh()
                    UI.updateGuide();
                }
            },

            liveCount() {
                return [...State.candidates.values()].filter((c) => c.status === 'Candidate').length;
            },
            clearInFrame(frame, source) {
                const inFrame = (p) => p[0] >= frame[0] && p[0] <= frame[2] && p[1] >= frame[1] && p[1] <= frame[3];
                const previous = [];
                for (const old of[...State.candidates.values()]) {
                    if (old.status !== 'Candidate' || old.source !== source)
                        continue;
                    if (!old.coords.every(inFrame))
                        continue;
                    previous.push({
                        coords: old.coords,
                        selected: !!old.selected,
                        oneWay: !!old.oneWay,
                        flowLocked: !!old.flowLocked
                    });
                    State.candidates.delete(old.id);
                }
                return previous;
            },

            carryOver(previous) {
                let kept = 0;
                if (!previous.length)
                    return kept;
                for (const c of State.candidates.values()) {
                    if (c.status !== 'Candidate')
                        continue;
                    const pts = Geo.densify(c.coords, 8);
                    let best = null,
                    bestShare = 0;
                    for (const old of previous) {
                        const near = pts.filter((p) => {
                            const r = Geo.nearestOnLine(p, old.coords);
                            return r && r.dist <= 10;
                        }).length / pts.length;
                        if (near > bestShare) {
                            bestShare = near;
                            best = old;
                        }
                    }
                    if (!best || bestShare < 0.6)
                        continue;
                    c.selected = best.selected;
                    c.oneWay = best.oneWay;
                    if (best.flowLocked) {
                        const a = alongLine(c.coords, best.coords[0]);
                        const b = alongLine(c.coords, best.coords[best.coords.length - 1]);
                        if (b < a) {
                            c.coords = c.coords.slice().reverse();
                            [c.origStart, c.origEnd] = [c.origEnd, c.origStart];
                            [c.jStart, c.jEnd] = [!!c.jEnd, !!c.jStart];
                            this.restampSeams(c);
                        }
                        c.flowLocked = true;
                    }
                    kept++;
                }
                return kept;
            },

            async importSuggestions() {
                if (State.scanning) {
                    UI.notify('A scan is running. Let it finish, then import.', 'warn');
                    return 0;
                }
                if (Generated.busy || Generated._waiting) {
                    UI.notify('A conversion batch is running. Let it finish before importing.', 'warn');
                    return 0;
                }
                State.scanning = true;
                UI.setBusy(true, 'Reading WME segment suggestions...');
                try {
                    await SuggestionLayer.begin();
                    if (SuggestionLayer.didWeEnableIt)
                        UI.setBusy(true, 'Reading WME segment suggestions (suggestion layer is on for this pass only)...');
                    await WazeData.refresh(true);
                    let zoom = await MapUtil.zoom();
                    if (zoom !== null && zoom < Settings.get('minScanZoom')) {
                        const need = Settings.get('minScanZoom');
                        const ext0 = await MapUtil.extent();
                        const cx = (ext0[0] + ext0[2]) / 2,
                        cy = (ext0[1] + ext0[3]) / 2;
                        Log.i(`import auto-zoom from ${zoom} to ${need} to load suggestions`);
                        UI.setBusy(true, 'Zooming in and waiting for WME to load the suggestions...');
                        const loadedAfterZoom = MapLoad.wait({
                            timeoutMs: 8000,
                            quietMs: 900
                        });
                        await MapUtil.focus([cx, cy], need);
                        if (!(await loadedAfterZoom))
                            Log.d('no map-data event after the import auto-zoom; checking the suggestion count instead');
                        await WazeData.refresh(true);
                        zoom = await MapUtil.zoom();
                        if (zoom !== null && zoom < need) {
                            throw new Error(`Still at zoom ${zoom} (needed ${need}); WME refused to zoom. Zoom in manually and Import suggestions again.`);
                        }
                    }

                    if (SuggestionLayer.didWeEnableIt) {
                        // We just turned the suggestion layer on for this pass.
                        // Wait until WME actually produces suggestions (or times out).
                        UI.setBusy(true, 'Waiting for WME to load suggestions...');
                        let prev = -1,
                        stable = 0;
                        const startAt = Date.now();
                        const until = startAt + 20000; // up to 20s
                        while (Date.now() < until) {
                            let a = sdk.DataModel.SegmentSuggestions.getAll();
                            if (isPromise(a))
                                a = await a;
                            const n = (a || []).length;
                            const elapsed = Date.now() - startAt;

                            if (n > 0) {
                                // Seen suggestions — wait for 3 stable reads to make sure the fetch is complete
                                if (n === prev) {
                                    if (++stable >= 3)
                                        break;
                                } else
                                    stable = 0;
                            } else if (elapsed >= 15000) {
                                // 15s and still nothing → assume empty viewport
                                break;
                            }
                            prev = n;
                            await sleep(400);
                        }
                    }
                    await this.waitForRoads(); // compare against the roads as they are now
                    UI.setBusy(true, 'Reading WME segment suggestions...');
                    const api = sdk.DataModel.SegmentSuggestions;
                    if (!api || typeof api.getAll !== 'function')
                        throw new Error('This WME build has no SegmentSuggestions API.');
                    let all = api.getAll();
                    if (isPromise(all))
                        all = await all;
                    const ext = await MapUtil.extent();
                    const list = (all || []).filter((s) => s && s.status === 'OPEN' && !s.segmentId
                         && s.geometry && s.geometry.coordinates && s.geometry.coordinates.length > 1
                         && Geo.bboxOverlap(Geo.bbox(s.geometry.coordinates), ext));
                    // Fresh start: drop old imported candidates fully inside the view (only if WME returned some).
                    const previous = list.length ? this.clearInFrame(ext, 'google') : [];
                    if (State.candidates.size)
                        this.pruneMapped();
                    this._pass = this.limits(await MapUtil.zoom());
                    const wazeSegs = WazeData.inBox(Geo.bboxPad(ext, this._pass.radius + 50));
                    const stats = {
                        added: 0,
                        merged: 0,
                        duplicate: 0,
                        full: 0,
                        split: 0
                    };
                    this._importSource = 'google';
                    try {
                        for (const s of list) {
                            const coords = Geo.simplify(s.geometry.coordinates.map((c) => [c[0], c[1]]), 1);
                            if (coords.length < 2)
                                continue;
                            this.absorb(extendToRoads(coords, wazeSegs), stats, wazeSegs);
                        }
                    } finally {
                        this._importSource = null;
                    }

                    // NEW: Merge continuations before pruning
                    this.mergeCandidates();

                    this.pruneMapped();
                    await EditArea.load();
                    const area = this.trimToEditArea();
                    const kept = this.carryOver(previous);
                    const short = list.length - stats.added - stats.merged - stats.duplicate;
                    UI.notify(`Suggestions in view: ${list.length} open. ${previous.length} old refreshed (${kept} kept ticks/settings), +${stats.added} new, ${stats.merged} merged, ${stats.duplicate} already listed${short > 0 ? `, ${short} skipped (shorter than ${this.minLen()} m or already on a mapped road)` : ''}. Candidates: ${this.liveCount()}.${this.areaNote(area)}`,
                        stats.added || stats.merged ? 'ok' : 'info');
                    return stats.added + stats.merged;
                } catch (err) {
                    Log.e('importSuggestions', err);
                    UI.notify(`Import failed: ${err.message}`, 'err');
                    return 0;
                } finally {
                    this._pass = null;
                    State.scanning = false;
                    try {
                        await SuggestionLayer.end();
                    } catch (e) {
                        Log.w('suggestion layer end failed', e);
                    }
                    UI.setBusy(false);
                }
            }, // <-- This comma must be here to separate the methods inside the Candidates object

            splitByProtection(coords) {
                const buf = Settings.get('highLockBuffer');
                const search = buf + 10;
                const pool = WazeData.inBox(Geo.bboxPad(Geo.bbox(coords), search));
                if (!pool.length)
                    return [{
                            coords,
                            review: null,
                            origStart: null,
                            origEnd: null
                        }
                    ];
                const pts = Geo.densify(coords, 3);
                const keep = [];
                let review = null;
                for (const p of pts) {
                    let blocked = false;
                    for (const s of pool) {
                        const isHigh = s.lockRank > State.editorRank;
                        const isProt = NEVER_CONNECT.includes(s.roadType);
                        if (!isHigh && !isProt)
                            continue;
                        const r = Geo.nearestOnLine(p, s.coords);
                        if (!r)
                            continue;
                        if (r.dist <= search) {
                            blocked = true;
                            if (!review)
                                review = isProt ? `near ${roadTypeName(s.roadType)} #${s.id}` : `near ${lockLabel(s.lockRank)} #${s.id}`;
                            break;
                        }
                    }
                    keep.push({
                        p,
                        blocked
                    });
                }
                const bufferCells = Math.ceil(buf / 3);
                keep.forEach((k, i) => {
                    if (!k.blocked)
                        return;
                    for (let j = Math.max(0, i - bufferCells); j <= Math.min(keep.length - 1, i + bufferCells); j++)
                        keep[j].blocked = true;
                });

                const runs = [];
                let cur = [];
                let gapBefore = null;
                for (let i = 0; i < keep.length; i++) {
                    const k = keep[i];
                    if (k.blocked) {
                        if (cur.length >= 2) {
                            runs.push({
                                coords: Geo.simplify(cur.map((x) => x.p), 1),
                                review,
                                origStart: gapBefore,
                                origEnd: k.p
                            });
                        }
                        cur = [];
                        gapBefore = k.p;
                    } else
                        cur.push(k);
                }
                if (cur.length >= 2)
                    runs.push({
                        coords: Geo.simplify(cur.map((x) => x.p), 1),
                        review,
                        origStart: gapBefore,
                        origEnd: null
                    });
                return runs.length ? runs : [{
                        coords,
                        review,
                        origStart: null,
                        origEnd: null
                    }
                ];
            },

            absorb(coords, stats, wazeSegs) {
                const COVER = this._pass ? this._pass.cover : 12;
                const pts = Geo.densify(coords, 3);
                const candSegs = [];
                for (const c of State.candidates.values()) {
                    if (c.status !== 'Candidate' && c.status !== 'Drafted')
                        continue;
                    const cc = c.coords;
                    for (let i = 1; i < cc.length; i++)
                        candSegs.push([cc[i - 1], cc[i]]);
                }
                const CELL = COVER;
                const grid = new Map();
                for (const [a, b] of candSegs) {
                    const ref = a[1];
                    const ax = a[0] * 111320 * Math.cos(Geo.rad(ref)),
                    ay = a[1] * 110540;
                    const bx = b[0] * 111320 * Math.cos(Geo.rad(ref)),
                    by = b[1] * 110540;
                    const i0 = Math.floor(Math.min(ax, bx) / CELL),
                    i1 = Math.floor(Math.max(ax, bx) / CELL);
                    const j0 = Math.floor(Math.min(ay, by) / CELL),
                    j1 = Math.floor(Math.max(ay, by) / CELL);
                    for (let gi = i0; gi <= i1; gi++)
                        for (let gj = j0; gj <= j1; gj++) {
                            const k = `${gi},${gj}`;
                            let a2 = grid.get(k);
                            if (!a2) {
                                a2 = [];
                                grid.set(k, a2);
                            }
                            a2.push([ax, ay, bx, by]);
                        }
                }
                const covered = pts.map((p) => {
                    const ref = p[1];
                    const px = p[0] * 111320 * Math.cos(Geo.rad(ref)),
                    py = p[1] * 110540;
                    const gi = Math.floor(px / CELL),
                    gj = Math.floor(py / CELL);
                    const r2 = COVER * COVER;
                    for (let di = -1; di <= 1; di++)
                        for (let dj = -1; dj <= 1; dj++) {
                            const a = grid.get(`${gi + di},${gj + dj}`);
                            if (!a)
                                continue;
                            for (const [ax, ay, bx, by] of a) {
                                const dx = bx - ax,
                                dy = by - ay;
                                const l2 = dx * dx + dy * dy;
                                let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
                                t = t < 0 ? 0 : t > 1 ? 1 : t;
                                const ex = ax + t * dx - px,
                                ey = ay + t * dy - py;
                                if (ex * ex + ey * ey <= r2)
                                    return true;
                            }
                        }
                    return false;
                });
                if (covered.every(Boolean)) {
                    stats.duplicate++;
                    return;
                }

                const pool = wazeSegs && wazeSegs.length ? wazeSegs : WazeData.inBox(Geo.bboxPad(Geo.bbox(coords), this.radiusFor() + 30));
                const cuts = Junctions.detect(coords, pool, this.radiusFor());
                const pieces = Junctions.split(coords, cuts);

                if (pieces.length > 1)
                    stats.split += pieces.length - 1;

                let anyPlaced = false;
                for (const piece of pieces) {
                    const sub = this._uncoveredRuns(piece.coords, covered, pts, coords, stats, piece);
                    for (const run of sub) {
                        const isProtected = this.splitByProtection(run.coords);
                        for (let ri = 0; ri < isProtected.length; ri++) {
                            const r = isProtected[ri];
                            const isFirst = ri === 0;
                            const isLast = ri === isProtected.length - 1;
                            const junctionInfo = {
                                jStart: isFirst && !!run.jStart,
                                jEnd: isLast && !!run.jEnd
                            };
                            const ok = this.place(r.coords, r.review, stats, r.origStart, r.origEnd, junctionInfo);
                            if (ok)
                                anyPlaced = true;
                        }
                    }
                }
            },

            _uncoveredRuns(pieceCoords, coveredPts, allPts, allCoords, stats, pieceJ) {
                const piecePts = Geo.densify(pieceCoords, 3);
                const KEY = 1e5;
                const cell = (lon, lat) => `${Math.round(lon * KEY)},${Math.round(lat * KEY)}`;
                const covMap = new Map();
                for (let i = 0; i < allPts.length; i++) {
                    const k = cell(allPts[i][0], allPts[i][1]);
                    if (!covMap.has(k))
                        covMap.set(k, coveredPts[i]);
                }
                const lookup = (p) => {
                    const lon0 = Math.round(p[0] * KEY),
                    lat0 = Math.round(p[1] * KEY);
                    for (let dx = -1; dx <= 1; dx++)
                        for (let dy = -1; dy <= 1; dy++) {
                            const v = covMap.get(`${lon0 + dx},${lat0 + dy}`);
                            if (v !== undefined)
                                return v;
                        }
                    return false;
                };
                const isCov = piecePts.map(lookup);
                const minLen = this.minLen();
                const out = [];
                let i = 0;
                while (i < piecePts.length) {
                    if (isCov[i]) {
                        i++;
                        continue;
                    }
                    let j = i;
                    while (j + 1 < piecePts.length && !isCov[j + 1])
                        j++;
                    const slice = piecePts.slice(Math.max(0, i - 1), Math.min(piecePts.length - 1, j + 1) + 1);
                    const simp = Geo.simplify(slice, 1);
                    if (Geo.length(simp) >= minLen) {
                        out.push({
                            coords: simp,
                            jStart: i === 0 && !!(pieceJ && pieceJ.jStart),
                            jEnd: j === piecePts.length - 1 && !!(pieceJ && pieceJ.jEnd)
                        });
                    }
                    i = j + 1;
                }
                return out;
            },

            place(piece, review, stats, origStart, origEnd, junctionInfo) {
                if (!piece || piece.length < 2)
                    return false;
                if (Geo.length(piece) < this.minLen())
                    return false;

                const live = [...State.candidates.values()].filter((c) => c.status === 'Candidate');
                for (const c of live) {
                    const cJ = {
                        jStart: !!c.jStart,
                        jEnd: !!c.jEnd
                    };
                    const pJ = {
                        jStart: !!(junctionInfo && junctionInfo.jStart),
                        jEnd: !!(junctionInfo && junctionInfo.jEnd)
                    };
                    const joined = this.tryJoinJunctionAware(piece, c.coords, 15, pJ, cJ);
                    if (joined) {
                        c.coords = matchFlow(joined, c.coords);
                        c.length = Geo.length(c.coords);
                        if (review)
                            c.review = review;
                        if (origStart)
                            c.origStart = origStart;
                        if (origEnd)
                            c.origEnd = origEnd;
                        const pJm = junctionInfo || {};
                        c.jStart = !!(c.jStart || pJm.jStart);
                        c.jEnd = !!(c.jEnd || pJm.jEnd);
                        this.restampSeams(c);
                        stats.merged++;
                        return true;
                    }
                }
                if (this.liveCount() >= Settings.get('maxCandidatesStorage')) {
                    stats.full++;
                    return false;
                }

                let coords = piece,
                os = origStart || null,
                oe = origEnd || null;
                let reversed = false;
                const reverse = () => {
                    coords = coords.slice().reverse();
                    const t = os;
                    os = oe;
                    oe = t;
                    reversed = !reversed;
                };

                const pool = WazeData.inBox(Geo.bboxPad(Geo.bbox(coords), ORIENT_REACH + 20));
                if (Chain.solve(coords, pool).flipped)
                    reverse();

                Log.d(`candidate placed: ${reversed ? 'reversed' : 'as-traced'}, ${coords.length} nodes, ${Math.round(Geo.length(coords))} m`);
                const id = nextId('C');
                const c = {
                    id,
                    coords,
                    length: Geo.length(coords),
                    selected: false,
                    status: 'Candidate',
                    connected: false,
                    source: this._importSource || 'streetview',
                    radius: this.radiusFor(),
                    review: review || null,
                    origStart: os,
                    origEnd: oe,
                    oneWay: false,
                    flowLocked: false,
                    jStart: !!(junctionInfo && junctionInfo.jStart),
                    jEnd: !!(junctionInfo && junctionInfo.jEnd),
                    seamStart: {
                        state: 'clean'
                    },
                    seamEnd: {
                        state: 'clean'
                    }
                };
                this.restampSeams(c, pool);
                State.candidates.set(id, c);
                stats.added++;
                return true;
            },

            restampSeams(c, pool) {
                const p = pool || WazeData.inBox(Geo.bboxPad(Geo.bbox(c.coords), ORIENT_REACH + 20));
                c.seamStart = {
                    state: 'clean'
                };
                c.seamEnd = {
                    state: 'clean'
                };
                for (const b of Chain.boundary([c], p)) {
                    const terminalIsStart = b.which === 'start';
                    const point = terminalIsStart ? c.coords[0] : c.coords[c.coords.length - 1];
                    if (!this._nodeAt(c.coords, point, b.wantNode)) {
                        const seam = {
                            state: 'break-old-locked',
                            segId: b.segId,
                            segDir: b.segDir
                        };
                        if (terminalIsStart)
                            c.seamStart = seam;
                        else
                            c.seamEnd = seam;
                    }
                }
            },
            _nodeAt(coords, point, wantNode) {
                const dFirst = Geo.haversine(point, coords[0]);
                const dLast = Geo.haversine(point, coords[coords.length - 1]);
                const present = dFirst <= dLast ? 'A' : 'B';
                return present === wantNode;
            },

            tryJoinJunctionAware(a, b, m, pJ, cJ) {
                const ea = [a[0], a[a.length - 1]],
                eb = [b[0], b[b.length - 1]];
                const flagsA = [pJ.jStart, pJ.jEnd];
                const flagsB = [cJ.jStart, cJ.jEnd];
                let best = null;
                for (let i = 0; i < 2; i++)
                    for (let k = 0; k < 2; k++) {
                        if (flagsA[i] || flagsB[k] || !continues(a, i, b, k))
                            continue;
                        const d = Geo.haversine(ea[i], eb[k]);
                        if (d <= m && (!best || d < best.d))
                            best = {
                                d,
                                i,
                                k
                            };
                    }
                if (!best)
                    return null;
                const A = best.i === 1 ? a : a.slice().reverse();
                const B = best.k === 0 ? b : b.slice().reverse();
                return Geo.simplify([...A, ...(best.d < 1 ? B.slice(1) : B)], 1);
            },

            mergeCandidates() {
                const allCands = [...State.candidates.values()].filter(c => c.status === 'Candidate');
                let mergedCount = 0;

                // Iterate backwards so we can delete safely
                for (let i = allCands.length - 1; i >= 0; i--) {
                    const c1 = allCands[i];
                    if (c1.status !== 'Candidate')
                        continue;

                    for (let j = i - 1; j >= 0; j--) {
                        const c2 = allCands[j];
                        if (c2.status !== 'Candidate')
                            continue;

                        // Check endpoints
                        const ends1 = [c1.coords[0], c1.coords[c1.coords.length - 1]];
                        const ends2 = [c2.coords[0], c2.coords[c2.coords.length - 1]];

                        let bestDist = Infinity;
                        let matchType = null;

                        for (let e1 = 0; e1 < 2; e1++) {
                            for (let e2 = 0; e2 < 2; e2++) {
                                const d = Geo.haversine(ends1[e1], ends2[e2]);
                                if (d < bestDist) {
                                    bestDist = d;
                                    matchType = {
                                        c1End: e1,
                                        c2End: e2
                                    };
                                }
                            }
                        }

                        // never join across a junction, or swallow a ticked candidate
                        const atJunction = matchType && ((matchType.c1End ? c1.jEnd : c1.jStart) || (matchType.c2End ? c2.jEnd : c2.jStart));
                        if (bestDist <= 15 && !atJunction && !c1.selected && !c2.selected) {
                            if (continues(c1.coords, matchType.c1End, c2.coords, matchType.c2End)) {
                                // Merge them
                                let coords1 = c1.coords.slice();
                                let coords2 = c2.coords.slice();
                                if (matchType.c1End === 0)
                                    coords1.reverse();
                                if (matchType.c2End === 1)
                                    coords2.reverse();

                                const jStart = !!(matchType.c1End ? c1.jStart : c1.jEnd);
                                const jEnd = !!(matchType.c2End ? c2.jStart : c2.jEnd);
                                c1.coords = deJerk(coords1.concat(coords2));
                                c1.jStart = jStart;
                                c1.jEnd = jEnd;
                                this.restampSeams(c1);
                                c1.length = Geo.length(c1.coords);
                                c1.source = (c1.source === 'streetview' || c2.source === 'streetview') ? 'streetview' : 'google';

                                State.candidates.delete(c2.id);
                                c2.status = 'Merged';
                                mergedCount++;
                            }
                        }
                    }
                }
                return mergedCount;
            },

            mostlyOnMapped(c) { // true when 60%+ of the candidate lies within the detection radius of an already-mapped road
                const det = this.radiusFor(c);
                const pool = WazeData.inBox(Geo.bboxPad(Geo.bbox(c.coords), det));
                if (!pool.length)
                    return false;
                const pts = Geo.densify(c.coords, 6);
                let n = 0;
                for (const p of pts)
                    if (WazeData.nearest(p, det, pool))
                        n++;
                return pts.length > 0 && n / pts.length >= 0.6;
            },
            // After a save: remove candidates that now lie on saved roads, ticked ones included.
            async dropMapped() {
                WazeData.invalidate();
                await WazeData.refresh(true);
                State.candidates.forEach((c) => {
                    if (c.status === 'Candidate' && c.selected && this.mostlyOnMapped(c))
                        c.selected = false;
                });
                const r = this.pruneMapped();
                Log.i(`road check after save: ${r.removed} candidate(s) removed, ${r.split} trimmed`);
                UI.changed();
            },
            pruneMapped() {
                const allCands = [...State.candidates.values()].filter(c => c.status === 'Candidate');
                if (!allCands.length)
                    return {
                        removed: 0,
                        split: 0
                    };

                let removed = 0;
                let split = 0;

                // ==========================================
                // B. Remove Duplicate Candidates
                // ==========================================
                const refLat = allCands[0].coords[0][1];
                const refLon = allCands[0].coords[0][0];
                // FIX #3: index returns the matched owner id directly; no inner O(n) loop.
                const index = buildRoadIndex(allCands.map(c => ({
                                coords: c.coords,
                                id: c.id
                            })), [refLon, refLat], 12);

                for (const c of allCands) {
                    if (c.status !== 'Candidate')
                        continue;
                    if (c.selected) // NEW: never prune a ticked candidate
                        continue;

                    const pts = Geo.densify(c.coords, 10);
                    const hitIds = new Map();
                    for (const p of pts) {
                        const id = index.nearMatch(p[0], p[1], Math.min(12, this.radiusFor(c)));
                        if (id && id !== c.id)
                            hitIds.set(id, (hitIds.get(id) || 0) + 1);
                    }
                    if (!hitIds.size)
                        continue;

                    // take the candidate we overlap most with
                    let dupId = null,
                    best = 0;
                    for (const [id, n] of hitIds) {
                        if (n > best) {
                            best = n;
                            dupId = allCands.find(x => x.id === id) || null;
                        }
                    }
                    if (!dupId)
                        continue;

                    if ((best / pts.length) >= 0.6) {
                        let shouldDelete = false;
                        if (c.source === 'google' && dupId.source === 'streetview')
                            shouldDelete = true;
                        else if (c.source === dupId.source && idNum(c.id) > idNum(dupId.id))
                            shouldDelete = true;

                        if (shouldDelete) {
                            State.candidates.delete(c.id);
                            removed++;
                            continue;
                        }
                    }
                }

                // ==========================================
                // C & D. Suppress Existing Roads & Partial Splitting
                // ==========================================
                for (const c of allCands) {
                    if (c.status !== 'Candidate')
                        continue;
                    if (c.selected) // NEW: never prune a ticked candidate
                        continue;

                    const det = this.radiusFor(c);
                    // Only real mapped roads — do NOT prune a candidate because of our own
                    // unsaved drafts, otherwise the 2nd, 3rd, … Convert clicks do nothing.
                    const combinedPool = WazeData.inBox(Geo.bboxPad(Geo.bbox(c.coords), det));

                    if (!combinedPool.length)
                        continue;

                    const pts = Geo.densify(c.coords, 6);
                    let nearRoadCount = 0;
                    for (const p of pts) {
                        if (WazeData.nearest(p, det, combinedPool))
                            nearRoadCount++;
                    }

                    // 60% or more on a road = Delete
                    if (nearRoadCount / pts.length >= 0.6) {
                        State.candidates.delete(c.id);
                        removed++;
                        continue;
                    }

                    // Partial Split
                    const fine = Geo.densify(c.coords, 3);
                    const on = fine.map((p) => !!WazeData.nearest(p, 3, combinedPool));
                    // Also cut stretches that run alongside a mapped road inside the detection radius.
                    // Crossings and side roads leaving at an angle are not "alongside".
                    runsAlongRoad(fine, combinedPool, det).forEach((v, i) => {
                        if (v)
                            on[i] = true;
                    });

                    // Ignore stubs at ends
                    for (let i = 0; i < on.length; i++) {
                        if (Geo.haversine(fine[0], fine[i]) <= 4)
                            on[i] = false;
                        else
                            break;
                    }
                    for (let i = on.length - 1; i >= 0; i--) {
                        if (Geo.haversine(fine[fine.length - 1], fine[i]) <= 4)
                            on[i] = false;
                        else
                            break;
                    }

                    if (!on.some(Boolean))
                        continue; // Fully clean

                    const minLen = c.radius && c.radius < Settings.get('detectionRadius') ? Math.min(20, Settings.get('minCandidateLength')) : this.minLen();
                    const runs = [];
                    let cur = [];
                    for (let i = 0; i < fine.length; i++) {
                        if (on[i]) {
                            if (cur.length > 1)
                                runs.push(cur);
                            cur = [];
                        } else
                            cur.push(fine[i]);
                    }
                    if (cur.length > 1)
                        runs.push(cur);

                    const keep = runs.map(r => Geo.simplify(r, 1)).filter(r => Geo.length(r) >= minLen);

                    split++;
                    if (!keep.length) {
                        State.candidates.delete(c.id);
                        removed++;
                    } else {
                        c.coords = keep[0];
                        c.length = Geo.length(keep[0]);
                        c.origStart = c.origEnd = null;

                        for (let k = 1; k < keep.length; k++) {
                            const id = nextId('C');
                            State.candidates.set(id, {
                                ...c,
                                id,
                                coords: keep[k],
                                length: Geo.length(keep[k]),
                                selected: false,
                                jStart: false,
                                jEnd: false,
                                seamStart: {
                                    state: 'clean'
                                },
                                seamEnd: {
                                    state: 'clean'
                                }
                            });
                        }
                    }
                }

                return {
                    removed,
                    split
                };
            },
            selected() {
                return [...State.candidates.values()].filter((c) => c.selected && c.status === 'Candidate');
            },
            selectAll(on) {
                State.candidates.forEach((c) => {
                    if (c.status === 'Candidate')
                        c.selected = !!on;
                });
            },

            flip(c, visited) {
                visited = visited || new Set();
                if (visited.has(c.id))
                    return;
                visited.add(c.id);
                c.coords = c.coords.slice().reverse();
                const t = c.origStart;
                c.origStart = c.origEnd;
                c.origEnd = t;
                const jt = c.jStart;
                c.jStart = !!c.jEnd;
                c.jEnd = !!jt;
                c.flowLocked = true;
                try {
                    this.restampSeams(c);
                } catch (e) {
                    Log.w('restamp after flip failed', e);
                }

                const links = Chain.links(c);
                for (const nb of links) {
                    if (nb.flowLocked)
                        continue;
                    if (visited.has(nb.id))
                        continue;
                    const near = (a, b) => Geo.haversine(a, b) <= 3;
                    const cEnds = [{
                            pt: c.coords[0],
                            j: !!c.jStart
                        }, {
                            pt: c.coords[c.coords.length - 1],
                            j: !!c.jEnd
                        }
                    ];
                    const nbEnds = [{
                            pt: nb.coords[0],
                            j: !!nb.jStart
                        }, {
                            pt: nb.coords[nb.coords.length - 1],
                            j: !!nb.jEnd
                        }
                    ];
                    const junctionSeam = cEnds.some((ce) =>
                            ce.j && nbEnds.some((ne) => ne.j && near(ce.pt, ne.pt)));
                    if (junctionSeam)
                        this.flip(nb, visited);
                }
            },
            toggleOneWay(c) {
                c.oneWay = !c.oneWay;
            },

            removeSelected() {
                const list = this.selected();
                list.forEach((c) => {
                    UI.trashCandidate(Generated.candSnapshot(c));
                    State.candidates.delete(c.id);
                });
                return list.length;
            },
            clear() {
                State.candidates.clear();
            }
        };
        /* ===== GENERATED SEGMENTS ===== */
        async function getSeg(id) {
            try {
                let s = sdk.DataModel.Segments.getById({
                    segmentId: id
                });
                if (isPromise(s))
                    s = await s;
                return s || null;
            } catch (e) {
                return null;
            }
        }
        async function editCount() {
            try {
                let n = sdk.Editing.getUnsavedChangesCount();
                if (isPromise(n))
                    n = await n;
                return typeof n === 'number' ? n : null;
            } catch (e) {
                return null;
            }
        }

        async function editingDraft() {
            try {
                let sel = sdk.Editing.getSelection();
                if (isPromise(sel))
                    sel = await sel;
                if (!sel || sel.objectType !== 'segment' || !Array.isArray(sel.ids))
                    return false;
                const mine = new Set();
                State.generated.forEach((g) => (g.allIds || []).forEach((i) => mine.add(i)));
                return sel.ids.some((i) => mine.has(i) || (typeof i === 'number' && i < 0));
            } catch (e) {
                return false;
            }
        }

        const Generated = {
            busy: false,
            _waiting: false,
            _run: null,
            _rt: null,
            visible() {
                return [...State.generated.values()].filter((g) => g.status !== 'Undone');
            },

            // NEW — drafts from this script still pending in WME
            unverifiedCount() {
                return [...State.generated.values()]
                .filter((g) => g.segmentIds && g.segmentIds.length
                     && g.status !== 'Saved'
                     && g.status !== 'Undone'
                     && g.status !== 'Error')
                .length;
            },

            // NEW — true when Flow B is active AND the user still has unsaved drafts
            gated() {
                if (Settings.get('workflowMode') !== 'gated')
                    return false;
                if (!State.gatedUntilSaved)
                    return false;
                return this.unverifiedCount() > 0;
            },

            candSnapshot(c) {
                return {
                    id: c.id,
                    coords: c.coords,
                    length: c.length,
                    review: c.review || null,
                    origStart: c.origStart || null,
                    origEnd: c.origEnd || null,
                    oneWay: !!c.oneWay,
                    flowLocked: !!c.flowLocked,
                    jStart: !!c.jStart,
                    jEnd: !!c.jEnd,
                    radius: c.radius,
                    seamStart: c.seamStart || {
                        state: 'clean'
                    },
                    seamEnd: c.seamEnd || {
                        state: 'clean'
                    }
                };
            },
            restoreCandidate(snap) {
                if (!snap || !snap.coords)
                    return false;
                const live = State.candidates.get(snap.id);
                if (live && live.status === 'Candidate')
                    return false;
                const det = Candidates.radiusFor(snap);
                const segs = WazeData.inBox(Geo.bboxPad(Geo.bbox(snap.coords), det));
                if (segs.length) {
                    const pts = Geo.densify(snap.coords, 6);
                    if (pts.filter((p) => WazeData.nearest(p, det, segs)).length / pts.length >= 0.7)
                        return false;
                }
                State.candidates.set(snap.id, {
                    ...snap,
                    selected: false,
                    status: 'Candidate',
                    connected: false
                });
                return true;
            },

            async _panTo(coord, zoom) {
                const dist = async() => {
                    const c = await MapUtil.centerNow();
                    return c ? Geo.haversine([c.lon, c.lat], coord) : Infinity;
                };
                const alreadyThere = (await dist()) <= 50 && (await MapUtil.zoom()) === zoom;
                for (let attempt = 0; attempt < 2; attempt++) {
                    if (!alreadyThere || attempt > 0) {
                        const loaded = MapLoad.wait();
                        await MapUtil.focus(coord, zoom);
                        if (!(await loaded))
                            Log.d('no wme-map-data-loaded before timeout; verifying the map centre anyway');
                    }
                    await WazeData.refresh();
                    const d = await dist();
                    if (d <= 50) {
                        Log.i(`centre verified: ${Math.round(d)} m from target (attempt ${attempt + 1})`);
                        return {
                            ok: true,
                            dist: d
                        };
                    }
                    Log.w(`map centre is ${Math.round(d)} m from the target (attempt ${attempt + 1})`);
                }
                return {
                    ok: false,
                    dist: await dist()
                };
            },

            async relocate(row, tol = 2.5) {
                await WazeData.refresh();
                const mine = WazeData.all().filter((s) => {
                    if (row.segmentIds.includes(s.id))
                        return false;
                    const pts = Geo.densify(s.coords, 4);
                    return pts.filter((p) => {
                        const r = Geo.nearestOnLine(p, row.coords);
                        return r && r.dist <= tol;
                    }).length / pts.length >= 0.8;
                }).map((s) => s.id);
                if (mine.length) {
                    row.segmentIds = mine;
                    mine.forEach((i) => {
                        if (!row.allIds.includes(i))
                            row.allIds.push(i);
                    });
                }
            },

            async pendingCount() {
                const own = [...State.generated.values()]
                .filter((g) => g.segmentIds && g.segmentIds.length && g.status !== 'Saved' && g.status !== 'Undone' && g.status !== 'Error').length;
                const wme = await editCount();
                return Math.max(own, wme === null ? 0 : wme);
            },

            _orderPicked(list, run) {
                const rest = list.filter((c) => !(run.skipped && run.skipped.has(c.id)));
                const ctr = run.savedCenter,
                ext = run.startExtent;
                if (!ctr)
                    return rest;
                const onScreen = (c) => !!ext && this._ptsInside(this._probePoints(c.coords), ext);
                const dist = (c) => {
                    const b = Geo.bbox(c.coords);
                    return Geo.haversine([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], [ctr.lon, ctr.lat]);
                };
                return rest.map((c) => ({
                        c,
                        v: onScreen(c) ? 0 : 1,
                        d: dist(c)
                    }))
                .sort((x, y) => x.v - y.v || x.d - y.d).map((x) => x.c);
            },

            _probePoints(coords) {
                return [coords[0], coords[Math.floor(coords.length / 2)], coords[coords.length - 1]];
            },
            _ptsInside(pts, ext) {
                if (!ext)
                    return false;
                const padLat = 10 / 110540;
                return pts.every((p) => p[0] >= ext[0] && p[0] <= ext[2] && p[1] >= ext[1] + padLat && p[1] <= ext[3] - padLat);
            },

            async _confirmTilesLoaded(first, mult = 1) {
                const settle = Math.min(20000, Math.max(500, Number(Settings.get('tileSettleMs')) || 1500) * mult);
                let probe = this._probePoints(first.coords);
                let why = 'timed out';

                if (!this._ptsInside(probe, await MapUtil.extent())) {
                    const zoom = (await MapUtil.zoom()) || 16;
                    const fb = Geo.bbox(first.coords);
                    const centre = [(fb[0] + fb[2]) / 2, (fb[1] + fb[3]) / 2];
                    Log.i(`${first.id} is larger than the view: loading its ends first`);
                    for (const pt of[probe[0], probe[2], centre]) {
                        const loaded = MapLoad.wait({
                            timeoutMs: settle + 500,
                            quietMs: settle
                        });
                        await MapUtil.focus(pt, zoom);
                        await loaded;
                    }
                    probe = [probe[1]];
                }
                const t0 = Date.now();
                const limit = t0 + 8000 * mult + settle;
                while (Date.now() < limit) {
                    if (this._stop)
                        return {
                            ok: false,
                            why: 'stopped'
                        };
                    const ext = await MapUtil.extent();
                    if (!this._ptsInside(probe, ext)) {
                        why = 'the candidate is not inside the view';
                        await sleep(250);
                        continue;
                    }
                    const quietFor = Date.now() - Math.max(MapLoad.lastAt, t0);
                    if (quietFor >= settle) {
                        await WazeData.refresh(true);
                        const last = MapLoad.lastAt;
                        const ext2 = await MapUtil.extent();
                        if (last <= Math.max(0, Date.now() - settle) && this._ptsInside(probe, ext2)) {
                            return {
                                ok: true,
                                roads: WazeData.inBox(ext2).length
                            };
                        }
                    }
                    why = 'map data is still changing';
                    UI.setBusy(true, `Waiting for map data to settle (${Math.max(0, Math.ceil((settle - quietFor) / 100) / 10)} s quiet needed)...`);
                    await sleep(250);
                }
                Log.w(`tile check failed for ${first.id}: ${why}`);
                return {
                    ok: false,
                    why
                };
            },
            // What WME reports about editing right now (undefined = not available).
            async editState() {
                const read = async(name) => {
                    try {
                        let v = sdk.Editing[name]();
                        if (isPromise(v))
                            v = await v;
                        return v;
                    } catch (e) {
                        return undefined;
                    }
                };
                return {
                    editingAllowed: await read('isEditingAllowed'),
                    drawing: await read('isDrawingInProgress'),
                    selection: await read('getSelection'),
                    saveMode: await read('getCurrentSaveMode'),
                    practice: await read('isPracticeModeOn'),
                    snapshot: await read('isSnapshotModeOn'),
                    unsaved: await read('getUnsavedChangesCount')
                };
            },

            blockedReason(st) {
                if (st.drawing === true)
                    return 'a drawing is in progress in WME (finish it or press Esc)';
                if (st.snapshot === true)
                    return 'WME is in snapshot (live map) view';
                if (st.editingAllowed === false)
                    return 'WME says editing is not allowed right now';
                return null;
            },

            async convertSelected(isContinuation = false) {
                // NEW — Force reset: clear the busy/gated state immediately
                if (!isContinuation && Settings.get('forceResetConvert')) {
                    this.busy = false;
                    this._waiting = false;
                    State.gatedUntilSaved = false;
                    Settings.set('forceResetConvert', false);
                    UI.refresh();
                }

                if (this.busy || this._waiting)
                    return;

                // NEW — Flow B gate: refuse while unsaved drafts from a previous pass exist
                if (this.gated()) {
                    const n = this.unverifiedCount();
                    UI.notify(`Gated workflow: ${n} draft(s) from the previous pass are still unsaved. Save them in WME before converting again.`, 'warn');
                    UI.toast(`Save the ${n} pending draft(s) first.`, 'warn', 6000);
                    return;
                }

                let picked = Candidates.selected();
                if (!picked.length) {
                    UI.notify('Select candidate(s) first.', 'warn');
                    return;
                }

                const remindAt = Math.max(0, Number(Settings.get('maxPendingEdits')) || 0);

                if (!isContinuation) {
                    this._stop = false;
                    UI._checkpoint = null;
                    this._waiting = true;
                    try {
                        await WazeData.refresh(true);
                        // Do NOT prune here. After the first pass, State.generated contains
                        // our own drafts with status 'OK'; pruneMapped() would delete any
                        // ticked candidate within detectionRadius of them, silently making
                        // the 2nd/3rd/… Convert clicks do nothing. Scan already prunes.
                        picked = Candidates.selected();
                        if (!picked.length)
                            return;
                        {   // last safety net: never create a draft on top of a road that is already mapped (ticks are removed, nothing is deleted)
                            const onMapped = picked.filter((c) => Candidates.mostlyOnMapped(c));
                            if (onMapped.length) {
                                onMapped.forEach((c) => { c.selected = false; });
                                Log.i(`Convert: un-ticked ${onMapped.length} candidate(s) that lie on an already-mapped road: ${onMapped.map((c) => c.id).join(', ')}`);
                                UI.notify(`${onMapped.length} ticked candidate(s) are already on a mapped road and were un-ticked: ${onMapped.map((c) => c.id).join(', ')}.`, 'warn');
                                UI.changed();
                                picked = Candidates.selected();
                                if (!picked.length)
                                    return;
                            }
                        }

                        {   // drafts outside the editable area are rejected by WME
                            await EditArea.load();
                            const outside = picked.filter((c) => !EditArea.allows(c.coords));
                            if (outside.length) {
                                outside.forEach((c) => { c.selected = false; });
                                UI.notify(`${outside.length} ticked candidate(s) reach outside your editable area and were un-ticked: ${outside.map((c) => c.id).join(', ')}. Scan or Import again to trim them.`, 'warn');
                                UI.changed();
                                picked = Candidates.selected();
                                if (!picked.length)
                                    return;
                            }
                        }

                        const pending = await this.pendingCount();

                        const per = Math.max(1, Settings.get('maxDraftCreationBatch'));
                        const perClickCap = Math.min(50, Math.max(per, Number(Settings.get('maxConvertPerClick')) || per));
                        const autoBatch = true;

                        const toConvert = autoBatch
                             ? Math.min(picked.length, perClickCap)
                             : Math.min(picked.length, per);

                        const total = Math.ceil(toConvert / per);
                        const risk = remindAt > 0 && pending + toConvert >= remindAt;

                        const notes = [];
                        if (picked.length > perClickCap) {
                            notes.push(`You ticked ${picked.length}; the cap is ${perClickCap}. This click will attempt ${perClickCap}. ${picked.length - perClickCap} stay ticked for the next pass.`);
                        }
                        if (remindAt > 0) {
                            if (pending >= remindAt) {
                                if (!this._remindFired) {
                                    notes.push(`You have ${pending} unsaved edits in WME (reminder threshold: ${remindAt}). Align, connect and save the current drafts before adding more. This is a reminder only; Convert continues.`);
                                    this._remindFired = true;
                                }
                            } else
                                this._remindFired = false;
                        }
                        const pct = Math.max(0, Number(Settings.get('unverifiedSoftStopPct')) || 0);
                        if (pct > 0 && Settings.get('workflowMode') !== 'gated') { // NEW: skip in Gated mode
                            const unverified = [...State.generated.values()]
                            .filter((g) => g.segmentIds && g.segmentIds.length && g.status !== 'Saved' && g.status !== 'Undone' && g.status !== 'Error').length;
                            const thr = Math.ceil(perClickCap * pct / 100);
                            if (unverified >= thr) {
                                if (!this._unverFired) {
                                    notes.push(`${unverified} drafts from this script are still unsaved (reminder at ${thr}). Align and verify them, then Save, before converting more. This is a reminder only; Convert continues.`);
                                    this._unverFired = true;
                                }
                            } else
                                this._unverFired = false;
                        }
                        if (notes.length)
                            UI.checkpoint(notes);
                        const acked = !!Settings.get('responsibilityAcknowledged');
                        const preset = PRESETS.find((p) => p.key === Settings.get('roadPreset')) || PRESETS[0];
                        if (!acked) {
                            const go = await UI.confirmConvert({
                                count: toConvert,
                                ticked: picked.length,
                                per,
                                total,
                                roadLabel: preset.label,
                                limit: remindAt,
                                risk,
                                acked,
                                autoBatch
                            });
                            if (!go) {
                                UI.notify('Conversion cancelled. Nothing was created.', 'info');
                                return;
                            }
                        } else {
                            const stay = picked.length - toConvert;
                            const summary = `Converting ${toConvert} of ${picked.length} ticked as ${preset.label}${stay > 0 ? ` (${stay} stay ticked for the next pass)` : ''}. Nothing is saved until you press WME Save.`;
                            UI.notify(summary, 'info');
                            UI.toast(summary, 'info', 5000);
                        }
                        this._runCreated = 0;
                        this._run = {
                            total: autoBatch ? total : 1,
                            n: 0,
                            clickBudget: toConvert,
                            convertedThisClick: 0,
                            savedCenter: await MapUtil.centerNow(),
                            savedZoom: await MapUtil.zoom(),
                            startExtent: await MapUtil.extent(),
                            skipped: new Set(),
                            tilesConfirmed: false, // NEW: confirm tiles once per click
                            confirmedExtent: null // NEW: the extent we confirmed for
                        };
                    } finally {
                        this._waiting = false;
                    }
                }
                if (!this._run)
                    this._run = {
                        total: 1,
                        n: 0,
                        savedCenter: null,
                        savedZoom: null,
                        skipped: new Set()
                    };
                const run = this._run;
                run.n++;
                if (!run.skipped)
                    run.skipped = new Set();
                picked = this._orderPicked(picked, run);

                const per = Math.max(1, Settings.get('maxDraftCreationBatch'));
                let batch;
                if (run.clickBudget === undefined || run.clickBudget === null) {
                    batch = picked.slice(0, per);
                } else {
                    const remainingBudget = Math.max(0, run.clickBudget - (run.convertedThisClick || 0));
                    batch = picked.slice(0, Math.min(per, remainingBudget));
                }

                const lbl = () => `Batch ${run.n} (${this._runCreated || 0} created, ${Candidates.selected().filter((x) => !run.skipped.has(x.id)).length} left)`;
                const restoreView = async() => {
                    if (run.savedCenter && run.savedZoom) {
                        try {
                            await sdk.Map.setMapCenter({
                                lonLat: run.savedCenter,
                                zoomLevel: run.savedZoom
                            });
                        } catch (err) {
                            Log.w('restore view failed', err);
                        }
                    }
                    this._run = null;
                };

                const viewMoved = async() => {
                    if (!run.savedCenter)
                        return false;
                    const c = await MapUtil.centerNow();
                    const z = await MapUtil.zoom();
                    if (!c)
                        return true;
                    return Geo.haversine([c.lon, c.lat], [run.savedCenter.lon, run.savedCenter.lat]) > 20 || (!!run.savedZoom && z !== run.savedZoom);
                };
                const skippedNote = () => (run.skipped.size
                     ? ` ${run.skipped.size} skipped because WME had not finished loading the map around them (${[...run.skipped].join(', ')}); they stay ticked, so press Convert again.`
                     : '');
                const finishNow = async(lead) => {
                    if (await viewMoved()) {
                        UI.setBusy(true, 'Returning to your starting view in 2 s...');
                        await sleep(FINAL_VIEW_PAUSE_MS);
                    }
                    UI.setBusy(true, 'Restoring map view...');
                    await restoreView();
                    UI.setBusy(false);

                    // NEW — Flow B: gate Convert after a partial pass that still created something
                    if (Settings.get('workflowMode') === 'gated' && (this._runCreated || 0) > 0) {
                        State.gatedUntilSaved = true;
                    }

                    UI.notify(`${lead}${skippedNote()} Map view restored. Review and align each draft, then press WME's Save. Nothing has been saved yet.`, run.skipped.size ? 'warn' : 'ok');
                    UI.toast(`${lead}${skippedNote()}`, run.skipped.size ? 'warn' : 'ok');
                    UI.changed();
                };
                const skipAndContinue = async(cand, why) => {
                    run.skipped.add(cand.id);
                    Log.w(`skipping ${cand.id}: ${why}`);
                    UI.setBusy(false);
                    const left = Candidates.selected().filter((x) => !run.skipped.has(x.id)).length;
                    const budgetLeft = (run.clickBudget ?? Infinity) - (run.convertedThisClick ?? 0);
                    if (left > 0 && budgetLeft > 0)
                        return this.convertSelected(true);
                    return finishNow(`${this._runCreated || 0} draft segment(s) created.`);
                };

                if (this._stop) {
                    this._stop = false;
                    UI.setConverting(false);
                    return finishNow(`Stopped by you. ${this._runCreated || 0} draft segment(s) created.`);
                }
                if (!batch.length) {
                    await finishNow(`${this._runCreated || 0} draft segment(s) created.`);
                    return;
                }

                const firstCand = batch[0];
                const fb = Geo.bbox(firstCand.coords);
                const centerCoord = [(fb[0] + fb[2]) / 2, (fb[1] + fb[3]) / 2];
                let pan;
                this._waiting = true;
                try {
                    const ext0 = await MapUtil.extent();
                    const z0 = await MapUtil.zoom();
                    if (z0 !== null && z0 >= Settings.get('convertZoom') && this._ptsInside(this._probePoints(firstCand.coords), ext0)) {
                        pan = {
                            ok: true,
                            dist: 0,
                            stayed: true
                        };
                    } else {
                        UI.setBusy(true, `Panning to ${firstCand.id} (${lbl()})...`);
                        pan = await this._panTo(centerCoord, Math.max(10, Number(Settings.get('convertZoom')) || 14));
                    }
                } finally {
                    this._waiting = false;
                }
                if (!pan.ok)
                    return skipAndContinue(firstCand, `the map did not centre on it (off by ${Math.round(pan.dist)} m)`);

                let tiles;
                // FIX #1: only confirm tiles when the map hasn't been confirmed yet this click,
                // or when the current batch isn't fully inside the confirmed extent.
                const extNow = await MapUtil.extent();
                const batchInsideConfirmed =
                    run.tilesConfirmed &&
                    run.confirmedExtent &&
                    batch.every((c) => this._ptsInside(this._probePoints(c.coords), run.confirmedExtent));

                if (batchInsideConfirmed) {
                    // Trusted: same extent, no map move, no re-check needed.
                    // If a user ever complains about drafts appearing out of view during
                    // a multi-batch run, add a fast `_confirmTilesLoaded(firstCand, 0.3)` here.
                    tiles = {
                        ok: true,
                        roads: WazeData.inBox(extNow).length,
                        cached: true
                    };
                    Log.d(`${lbl()}: reusing previous tile confirmation (map not moved)`);
                } else {
                    this._waiting = true;
                    try {
                        UI.setBusy(true, `${lbl()}: waiting for map tiles to finish loading...`);
                        tiles = await this._confirmTilesLoaded(firstCand);
                        if (!tiles.ok) {
                            UI.setBusy(true, `${lbl()}: tiles still loading, waiting longer...`);
                            tiles = await this._confirmTilesLoaded(firstCand, 2);
                        }
                    } finally {
                        this._waiting = false;
                    }
                    if (tiles.ok) {
                        run.tilesConfirmed = true;
                        run.confirmedExtent = extNow;
                    }
                }
                if (this._stop) {
                    this._stop = false;
                    UI.setConverting(false);
                    return finishNow(`Stopped by you. ${this._runCreated || 0} draft segment(s) created.`);
                }
                if (!tiles.ok)
                    return skipAndContinue(firstCand, `tiles not confirmed (${tiles.why})`);
                if (!tiles.cached)
                    Log.i(`tiles confirmed loaded (${tiles.roads} roads in view)`); {
                    const ext = await MapUtil.extent();
                    const fits = (c) => this._ptsInside(this._probePoints(c.coords), ext);
                    const keep = batch.filter((c, i) => i === 0 || fits(c));
                    if (keep.length && keep.length < batch.length) {
                        Log.i(`batch trimmed to ${keep.length}/${batch.length} candidates inside the loaded view`);
                        batch = keep;
                        // FIX #1b: a trim means a candidate was outside the confirmed extent;
                        // the next sub-batch must re-confirm rather than reuse a stale extent.
                        run.tilesConfirmed = false;
                        run.confirmedExtent = null;
                    }
                }

                {   // roads near this batch are loaded now: drop any candidate that turns out to be on a mapped road
                    await WazeData.refresh(true);
                    const onMapped = batch.filter((c) => Candidates.mostlyOnMapped(c));
                    if (onMapped.length) {
                        onMapped.forEach((c) => { c.selected = false; });
                        Log.i(`${lbl()}: skipped ${onMapped.length} candidate(s) already on a mapped road: ${onMapped.map((c) => c.id).join(', ')}`);
                        UI.changed();
                        batch = batch.filter((c) => !onMapped.includes(c));
                        if (!batch.length)
                            return skipAndContinue(firstCand, 'it is already on a mapped road');
                    }
                }

                const rt = await Settings.roadTypeFor(Settings.get('roadPreset'));
                {
                    const st = await this.editState();
                    const why = this.blockedReason(st);
                    if (why) {
                        Log.w(`Convert stopped: ${why}`, st);
                        return finishNow(`${this._runCreated || 0} draft segment(s) created. Stopped because ${why}. Candidates stay ticked.`);
                    }
                }
                let userStop = false,
                created = 0,
                failed = 0,
                consecFail = 0,
                rejected = 0,
                stoppedAt = null,
                hitLimit = false;
                const madeRows = [];

                this.busy = true;
                UI.setBusy(true, `${lbl()}: converting ${batch.length} candidate(s)...`);
                try {
                    for (const [bi, c] of batch.entries()) {
                        if (this._stop) {
                            userStop = true;
                            break;
                        }
                        run.convertedThisClick = (run.convertedThisClick || 0) + 1; // NEW: per-candidate, not per-segment

                        const before = await editCount();
                        const pendingNow = await this.pendingCount();

                        UI.setBusy(true, `${lbl()}: converting ${c.id} (${bi + 1}/${batch.length}), unsaved edits ${pendingNow}...`);

                        const coords = shapeLine(c.coords, traceOpts());
                        let segmentId;
                        const add = async() => {
                            let sid = sdk.DataModel.Segments.addSegment({
                                geometry: {
                                    type: 'LineString',
                                    coordinates: coords
                                },
                                roadType: rt
                            });
                            if (isPromise(sid))
                                sid = await sid;
                            return sid;
                        };
                        try {
                            try {
                                segmentId = await add();
                            } catch (first) {
                                if (!first || first.name !== 'InvalidStateError')
                                    throw first;
                                // one retry with nothing selected
                                Log.w(`addSegment refused ${c.id}; clearing the selection and retrying once`, await this.editState());
                                try {
                                    let cs = sdk.Editing.clearSelection();
                                    if (isPromise(cs))
                                        await cs;
                                } catch (e) { /* not available */ }
                                await sleep(800);
                                segmentId = await add();
                                Log.i(`${c.id}: created on the retry after clearing the selection`);
                            }
                        } catch (err) {
                            const st = await this.editState();
                            const ext = await MapUtil.extent();
                            Log.e('addSegment failed', c.id, `${err && err.name}: ${(err && err.message) || 'no message'}`, {
                                ...st,
                                zoom: await MapUtil.zoom(),
                                metres: Math.round(Geo.length(coords)),
                                nodes: coords.length,
                                wholeLineInView: this._ptsInside(coords, ext),
                                insideEditableArea: EditArea.polys ? EditArea.allows(coords) : 'unknown'
                            });
                            failed++;
                            if (this.blockedReason(st)) { // not the candidate's fault: leave it ticked
                                stoppedAt = c;
                                break;
                            }
                            consecFail++;
                            run.failStreak = (run.failStreak || 0) + 1;
                            c.review = `WME refused to create this draft (${(err && (err.message || err.name)) || 'unknown'})`;
                            c.selected = false;
                            if (consecFail >= 3 || run.failStreak >= 3) {
                                stoppedAt = c;
                                break;
                            }
                            continue;
                        }
                        run.failStreak = 0;
                        consecFail = 0;

                        if (c.oneWay) {
                            try {
                                let dr = sdk.DataModel.Segments.updateSegment({
                                    segmentId,
                                    direction: 'A_TO_B'
                                });
                                if (isPromise(dr))
                                    await dr;
                            } catch (derr) {
                                Log.w(`could not set one-way on #${segmentId}: ${derr.message}`);
                            }
                        }

                        const row = {
                            id: nextId('S'),
                            candId: c.id,
                            cand: this.candSnapshot(c),
                            segmentId,
                            segmentIds: [segmentId],
                            allIds: [segmentId],
                            coords,
                            status: c.review ? 'Needs Manual Review' : 'OK',
                            review: c.review || null,
                            errors: [],
                            selected: false,
                            saved: false,
                            seq: ++State.counters.seq,
                            countBefore: before,
                            countAfter: null
                        };
                        State.generated.set(row.id, row);
                        madeRows.push({
                            c,
                            row
                        });
                        c.status = 'Drafted';
                        c.selected = false;
                        created++;
                        // run.convertedThisClick = (run.convertedThisClick || 0) + 1;   // REMOVED: counted above
                        row.segmentId = row.segmentIds[0] || segmentId;
                        row.countAfter = await editCount();
                        await sleep(Settings.get('convertDelayMs'));
                    }
                } finally {
                    this.busy = false;
                    UI.setBusy(false);
                }

                if (madeRows.length) {
                    await sleep(1500);
                    for (const { c, row } of madeRows) {
                            let gone = !(await getSeg(row.segmentId));
                            if (gone) {
                                await sleep(500);
                                gone = !(await getSeg(row.segmentId));
                            }
                            if (!gone)
                                continue;
                            State.generated.delete(row.id);
                            c.status = 'Candidate';
                            c.selected = false;
                            c.review = 'WME rejected this draft';
                            created--;
                            rejected++;
                            run.convertedThisClick = Math.max(0, (run.convertedThisClick || 1) - 1);
                            Log.w(`WME dropped the draft for ${c.id}; it is back in the list, unticked`);
                        }
                    }
                    WazeData.invalidate();
                    await WazeData.refresh(true);
                    await this.validate();
                    this._runCreated = (this._runCreated || 0) + created;

                    const remainingCount = Candidates.selected().filter((x) => !run.skipped.has(x.id)).length;
                    const budgetRemaining = (run.clickBudget ?? Infinity) - (run.convertedThisClick ?? 0);
                    const more = remainingCount > 0
                         && !stoppedAt && !hitLimit && !userStop
                         && budgetRemaining > 0;

                    let message = (run.n > 1 || more)
                     ? `${this._runCreated} draft segment(s) created so far (batch ${run.n}: ${created}).`
                     : `${created} draft segment(s) created.`;
                    if (userStop) {
                        message += ' Stopped by you.';
                        this._stop = false;
                        UI.setConverting(false);
                    }
                    if (failed)
                        message += ` ${failed} refused.`;
                    if (rejected)
                        message += ` ${rejected} dropped by WME (not allowed at that spot); they are back in the list with a review tag.`;
                    if (stoppedAt) {
                        const stoppedIdx = batch.indexOf(stoppedAt);
                        const notAttempted = stoppedIdx >= 0 ? batch.length - stoppedIdx - 1 : 0;
                        message += ` Stopped at ${stoppedAt.id}.`;
                        if (notAttempted > 0)
                            message += ` ${notAttempted} not attempted, still ticked for retry.`;
                    }
                    if (more)
                        message += ` ${remainingCount} left, continuing...`;
                    else if (remainingCount > 0)
                        message += ` ${remainingCount} still ticked.`;

                    if (more) {
                        UI.notify(message, 'warn');
                        UI.changed();
                        const pause = Math.max(0, Settings.get('batchPauseMs') || 0);
                        UI.setBusy(true, `${lbl()} done. Next batch in ${(pause / 1000).toFixed(1)} s...`);
                        await sleep(pause);
                        UI.setBusy(false);
                        return this.convertSelected(true);
                    }

                    if (await viewMoved()) {
                        UI.setBusy(true, 'Last draft created. Returning to your starting view in 2 s...');
                        await sleep(FINAL_VIEW_PAUSE_MS);
                    }
                    UI.setBusy(true, 'Restoring map view...');
                    await restoreView();
                    await sleep(300);
                    UI.setBusy(false);
                    UI.notify(`${message}${skippedNote()} Map view restored. Review and align each draft, then press WME's Save. Nothing has been saved yet.`, (failed || remainingCount > 0 || hitLimit || run.skipped.size) ? 'warn' : 'ok');
                    UI.toast(`${message}${skippedNote()}`, (failed || remainingCount > 0 || hitLimit || run.skipped.size) ? 'warn' : 'ok');

                    // NEW — Flow B: gate Convert after any successful pass
                    if (Settings.get('workflowMode') === 'gated' && created > 0) {
                        State.gatedUntilSaved = true;
                    }
                    UI.changed();
                },

                async remove(rows) {
                    if (this.busy) {
                        Log.w('remove: blocked because this.busy is true');
                        return {
                            undone: 0,
                            listed: 0,
                            refused: 'Busy, try again in a moment.'
                        };
                    }
                    this.busy = true;
                    const res = {
                        undone: 0,
                        listed: 0,
                        refused: null
                    };
                    try {
                        await this.reconcile(true);
                        const listOnly = rows.filter((r) => !r.segmentIds.length || r.status === 'Saved' || r.status === 'Error');
                        listOnly.forEach((r) => {
                            State.generated.delete(r.id);
                            res.listed++;
                        });

                        // Expand: if user ticks an older segment, undo it AND every newer one,
                        // because WME's undo stack only works newest-first.
                        const requested = new Set(
                                rows.filter((r) => !listOnly.includes(r) && State.generated.has(r.id)).map((r) => r.id));
                        const allUnsaved = [...State.generated.values()]
                        .filter((g) => g.segmentIds.length && g.status !== 'Saved' && g.status !== 'Undone' && g.status !== 'Error')
                        .sort((a, b) => b.seq - a.seq);
                        const toUndo = [];
                        if (requested.size > 0) {
                            let inRange = false;
                            for (const g of allUnsaved) {
                                if (requested.has(g.id))
                                    inRange = true;
                                if (inRange)
                                    toUndo.push(g);
                            }
                            toUndo.sort((a, b) => b.seq - a.seq);
                        }

                        for (const row of toUndo) {
                            if (!State.generated.has(row.id))
                                continue;
                            const now = await editCount();
                            if (now === null || row.countAfter === null) {
                                res.refused = 'WME did not report its pending-edit count, so I cannot prove nothing else would be undone. Use Ctrl+Z in WME.';
                                break;
                            }
                            if (now !== row.countAfter) {
                                res.refused = `Other edits were made after ${row.id} (WME has ${now} pending, expected ${row.countAfter}). Undo them with Ctrl+Z in WME first.`;
                                break;
                            }
                            const floor = row.countBefore;
                            let tries = 0;
                            const stillThere = async() => {
                                for (const id of row.allIds)
                                    if (await getSeg(id))
                                        return true;
                                return false;
                            };
                            while ((await stillThere()) && tries++ < 8) {
                                const c = await editCount();
                                if (c !== null && floor !== null && c <= floor)
                                    break;
                                let r = sdk.Editing.undo();
                                if (isPromise(r))
                                    await r;
                                await sleep(120);
                            }
                            if (await stillThere()) {
                                res.refused = `Could not undo ${row.id} cleanly; nothing more was changed. Use Ctrl+Z in WME.`;
                                break;
                            }
                            row.status = 'Undone';
                            row.segmentIds = [];
                            row.selected = false;
                            UI.trashCandidate(row.cand);
                            res.undone++;
                        }
                        WazeData.invalidate();
                        await WazeData.refresh(true);
                    } finally {
                        this.busy = false;
                    }
                    return res;
                },

                async removeOne(g) {
                    if (this.busy)
                        return {
                            ok: false,
                            msg: 'Busy, try again in a moment.'
                        };
                    const ids = (g.segmentIds || []).slice();
                    const unsaved = ids.filter((id) => typeof id === 'number' && id < 0);

                    // Nothing to undo: saved roads, error rows, or rows with no live segment IDs.
                    if (g.status === 'Saved' || g.status === 'Error' || !unsaved.length) {
                        State.generated.delete(g.id);
                        return {
                            ok: true,
                            listed: true
                        };
                    }

                    // Same guarded undo path as the panel's Remove button:
                    // verifies WME's pending-edit count, undoes newest-first,
                    // and only marks the row Undone once the segment is gone.
                    const res = await this.remove([g]);
                    if (res.undone)
                        return {
                            ok: true
                        };
                    return {
                        ok: false,
                        msg: res.refused || 'WME would not undo this draft. Select it in WME and press Ctrl+Z.'
                    };
                },
                async reconcile(quiet) {
                    if (this.busy && !quiet) {
                        this.again = true;
                        return;
                    }
                    let changed = false,
                    recheck = false;
                    await WazeData.refresh();
                    for (const row of[...State.generated.values()]) {
                        if (row.status === 'Error' || !row.allIds)
                            continue;
                        if (row.saved) {
                            State.generated.delete(row.id);
                            changed = true;
                            continue;
                        }
                        const present = [];
                        for (const id of row.allIds)
                            if (await getSeg(id))
                                present.push(id);
                        if (row.status === 'Undone') {
                            if (present.length) {
                                row.segmentIds = present;
                                row.status = row.review ? 'Needs Manual Review' : 'OK';
                                changed = true;
                                const c = State.candidates.get(row.candId);
                                if (c)
                                    c.status = 'Drafted';
                                Log.i(`${row.id} came back (Redo)`);
                            }
                            continue;
                        }
                        if (present.length) {
                            row._absentSince = null;
                            if (present.join() !== row.segmentIds.join()) {
                                row.segmentIds = present;
                                row.segmentId = present[0];
                                changed = true;
                            }
                            continue;
                        }
                        const pts = Geo.densify(row.coords, 4);
                        const covered = pts.filter((p) => WazeData.nearest(p, 8)).length / pts.length >= 0.8;
                        if (row.saved) {
                            State.generated.delete(row.id);
                            changed = true;
                            Log.i(`${row.id} is now a saved road, removed from the list`);
                            continue;
                        }
                        if (covered) {
                            await this.relocate(row, 8);
                            if (row.segmentIds.length) {
                                row.segmentId = row.segmentIds[0];
                                changed = true;
                                Log.i(`${row.id} follows its edited segment(s): ${row.segmentIds.join(',')}`);
                            }
                            continue;
                        }
                        if (await this.adoptEdited(row)) {
                            row._absentSince = null;
                            changed = true;
                            continue;
                        }
                        if (!row._absentSince) {
                            row._absentSince = Date.now();
                            recheck = true;
                            continue;
                        }
                        if (Date.now() - row._absentSince < 1000) {
                            recheck = true;
                            continue;
                        }
                        row._absentSince = null;
                        row.status = 'Undone';
                        row.segmentIds = [];
                        row.selected = false;
                        changed = true;
                        if (this.restoreCandidate(row.cand))
                            UI.notify(`${row.id} was undone in WME: candidate ${row.cand.id} is back in the list.`, 'ok');
                    }
                    if (changed)
                        UI.changed();
                    if (recheck)
                        setTimeout(() => this.reconcile().catch(() => {}), 1200);
                    if (this.again) {
                        this.again = false;
                        setTimeout(() => this.reconcile().catch(() => {}), 200);
                    }
                },

                async adoptEdited(row) {
                    await WazeData.refresh(true);
                    const claimed = new Set();
                    State.generated.forEach((g) => {
                        if (g !== row && g.allIds)
                            g.allIds.forEach((i) => claimed.add(i));
                    });
                    const rowPts = Geo.densify(row.coords, 6);
                    const mine = WazeData.all().filter((sg) => {
                        if (typeof sg.id !== 'number' || sg.id >= 0)
                            return false;
                        if (!claimed.has(sg.id)) {
                            const pts = Geo.densify(sg.coords, 6);
                            return pts.filter((p) => {
                                const r = Geo.nearestOnLine(p, row.coords);
                                return r && r.dist <= 40;
                            }).length / pts.length >= 0.6;
                        }
                        return rowPts.filter((p) => {
                            const r = Geo.nearestOnLine(p, sg.coords);
                            return r && r.dist <= 12;
                        }).length / rowPts.length >= 0.85;
                    }).map((sg) => sg.id);
                    if (!mine.length)
                        return false;
                    row.segmentIds = mine;
                    row.segmentId = mine[0];
                    mine.forEach((i) => {
                        if (!row.allIds.includes(i))
                            row.allIds.push(i);
                    });
                    Log.d(`${row.id} follows its edited segment(s): ${mine.join(',')}`);
                    return true;
                },

                scheduleReconcile() {
                    if (![...State.generated.values()].some((g) => g.allIds && g.allIds.length))
                        return;
                    clearTimeout(this._rt);
                    this._rt = setTimeout(() => this.reconcile().catch((e) => Log.e('reconcile', e)), 300);
                },

                purgeUndone() {
                    let n = 0;
                    [...State.generated.values()].forEach((g) => {
                        if (g.status === 'Undone') {
                            State.generated.delete(g.id);
                            n++;
                        }
                    });
                    if (n)
                        Log.i(`purged ${n} undone row(s)`);
                },

                onSaved(ok) {
                    if (!ok)
                        return;
                    State.gatedUntilSaved = false; // NEW — Flow B gate lifts on save
                    UI._checkpoint = null;
                    UI.toast('Saved. Generated segments are now normal roads.', 'ok');
                    const savedCandIds = new Set();
                    State.generated.forEach((g, key) => {
                        if (g.segmentIds.length) {
                            if (g.candId)
                                savedCandIds.add(g.candId);
                            State.generated.delete(key);
                        }
                    });
                    savedCandIds.forEach((id) => {
                        const c = State.candidates.get(id);
                        if (c && c.status === 'Drafted')
                            State.candidates.delete(id);
                    });
                    const owned = new Set([...State.generated.values()].map((g) => g.candId));
                    State.candidates.forEach((c, id) => {
                        if (c.status === 'Drafted' && !owned.has(id))
                            State.candidates.delete(id);
                    });
                    UI.notify('Saved. The generated segments are now normal roads.', 'ok');
                    UI.changed();
                    setTimeout(() => this.reconcile().catch(() => {}), 800);
                    setTimeout(() => Candidates.dropMapped().catch((e) => Log.w('post-save road check failed', e)), 1500);
                },

                onIdsChanged(list) {
                    let n = 0;
                    for (const ch of list) {
                        if (!ch || ch.oldID === undefined || ch.newID === undefined)
                            continue;
                        State.generated.forEach((g) => {
                            const i = g.segmentIds.indexOf(ch.oldID);
                            if (i >= 0) {
                                g.segmentIds[i] = ch.newID;
                                g.segmentId = g.segmentIds[0];
                                n++;
                            }
                            if (g.allIds.includes(ch.oldID) && !g.allIds.includes(ch.newID))
                                g.allIds.push(ch.newID);
                        });
                    }
                    if (n) {
                        Log.i(`ids updated after save: ${n}`);
                        UI.changed();
                    }
                },

                async validate() {
                    for (const g of State.generated.values()) {
                        if (g.status === 'Undone' || g.status === 'Error' || g.status === 'Saved' || !g.segmentIds.length)
                            continue;
                        g.errors = [];
                        g.notes = [];
                        let external = false,
                        bad = false;
                        const own = new Set(g.segmentIds);
                        for (const id of g.segmentIds) {
                            const seg = await getSeg(id);
                            if (!seg || !seg.geometry || !seg.geometry.coordinates || seg.geometry.coordinates.length < 2) {
                                bad = true;
                                continue;
                            }
                            if (lockOf(seg) > State.editorRank)
                                g.errors.push(`Locked ${lockLabel(lockOf(seg))} (you ${lockLabel(State.editorRank)})`);
                            for (const rev of[false, true]) {
                                try {
                                    let cs = sdk.DataModel.Segments.getConnectedSegments({
                                        segmentId: id,
                                        reverseDirection: rev
                                    });
                                    if (isPromise(cs))
                                        cs = await cs;
                                    if ((cs || []).some((s) => !own.has(s.id)))
                                        external = true;
                                } catch (e) { /* not available */
                                }
                            }
                        }
                        if (bad)
                            g.errors.push('Segment not found in model');
                        if (!external)
                            g.notes.push('Not connected yet (connect, or confirm a dead end)');
                        g.status = g.errors.length ? 'Warning' : (g.review ? 'Needs Manual Review' : 'OK');
                    }
                },

                async zoomTo(g) {
                    let m = null;
                    if (g.coords && g.coords.length)
                        m = g.coords[Math.floor(g.coords.length / 2)];
                    else if (g.segmentIds && g.segmentIds[0]) {
                        const seg = await getSeg(g.segmentIds[0]);
                        if (seg && seg.geometry) {
                            const cs = seg.geometry.coordinates;
                            m = cs[Math.floor(cs.length / 2)];
                        }
                    }
                    if (m)
                        await MapUtil.focus(m);
                    else
                        UI.notify('Cannot find this segment on the map.', 'warn');
                },
                async select(g) {
                    if (!g.segmentIds.length)
                        return;
                    try {
                        await sdk.Editing.setSelection({
                            selection: {
                                ids: g.segmentIds,
                                objectType: 'segment'
                            }
                        });
                    } catch (err) {
                        Log.e('setSelection failed', err);
                    }
                }
            };
            /* ===== THEME (day / dark) ===== */
            // Colours are CSS variables on .svra elements; switching theme only changes their data-svra-theme attribute.
            const Theme = {
                media: window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null,
                watching: false,
                isDark() {
                    const mode = Settings.get('theme');
                    if (mode === 'dark')
                        return true;
                    if (mode === 'day')
                        return false;
                    if (mode === 'time') {
                        const now = new Date().getHours(),
                        a = Settings.get('darkFrom'),
                        b = Settings.get('darkTo');
                        return a < b ? now >= a && now < b : a > b && (now >= a || now < b); // the second form runs past midnight
                    }
                    // auto: WME's own theme (or a dark-mode script) wins; otherwise follow the device
                    const wz = document.documentElement.getAttribute('wz-theme') || (document.body && document.body.getAttribute('wz-theme'));
                    if (wz === 'dark' || wz === 'light')
                        return wz === 'dark';
                    return !!(this.media && this.media.matches);
                },
                name() {
                    return this.isDark() ? 'dark' : 'day';
                },
                apply() {
                    const name = Theme.name();
                    document.querySelectorAll('.svra').forEach((el) => {
                        el.dataset.svraTheme = name;
                    });
                    if (UI.pane)
                        UI.pane.dataset.svraTheme = name;
                },
                watch() {
                    if (this.watching)
                        return;
                    this.watching = true;
                    if (this.media && this.media.addEventListener)
                        this.media.addEventListener('change', () => this.apply());
                    const observer = new MutationObserver(() => this.apply());
                    [document.documentElement, document.body].forEach((el) => observer.observe(el, {
                            attributes: true,
                            attributeFilter: ['wz-theme']
                        }));
                    setInterval(() => this.apply(), 60000); // for the "by time of day" choice
                    document.addEventListener('visibilitychange', () => {
                        if (!document.hidden)
                            this.apply();
                    });
                }
            };
            /* ===== UI ===== */
            const UI = {
                pane: null,
                status: null,
                busy: false,
                guide: null,
                zoom: undefined,
                importing: false,

                async init() {
                    const style = document.createElement('style');
                    style.textContent = `
        .svra{
          color-scheme:light;
          --svra-card:#ffffff; --svra-accent:#0b5cbd;
          --svra-bg:#ffffff; --svra-fg:#1f2328; --svra-fg-dim:#555b63; --svra-fg-muted:#757b83;
          --svra-border:#d5d7db; --svra-border-soft:#e0e2e6; --svra-border-row:#eaecef;
          --svra-btn-bg:#ffffff; --svra-btn-bg-hover:#eef4fc; --svra-btn-fg:#1f2328;
          --svra-btn-primary-bg:#0b5cbd; --svra-btn-primary-bg-hover:#094d9e; --svra-btn-primary-fg:#ffffff;
          --svra-btn-on-bg:#e6f7ec; --svra-btn-on-border:#00a844; --svra-btn-on-fg:#00793a;
          --svra-btn-import-bg:#fff3e0; --svra-btn-import-border:#f9a825; --svra-btn-import-fg:#7a3e00;
          --svra-btn-danger-fg:#c62828; --svra-btn-danger-border:#e57373;
          --svra-row-selected-bg:#e6f7ec;
          --svra-msg-bg:#eeeef8; --svra-msg-ok-bg:#e6f7ec; --svra-msg-err-bg:#fdeaea; --svra-msg-warn-bg:#fff6e0;
          --svra-sub:#a15c00; --svra-chip-bg:#eeeeee;
          --svra-tag-ok:#00c853; --svra-tag-warn:#ff9800; --svra-tag-err:#e53935;
          --svra-seam-clean:#00897b; --svra-seam-old:#c62828; --svra-seam-user:#6a1b9a;
          --svra-zoom-ok-bg:#e6f7ec; --svra-zoom-ok-fg:#00793a;
          --svra-zoom-bad-bg:#fff6e0; --svra-zoom-bad-fg:#a15c00;
          --svra-guide-bg:#fff3e0; --svra-guide-fg:#8a4b00;
          --svra-jdot:#1a73e8;
          font-family:Rubik,"Open Sans",system-ui,sans-serif;font-size:12px;line-height:1.35;background:var(--svra-bg);color:var(--svra-fg);
        }
        .svra:not(.svra-modal){padding:6px;border-radius:8px}
        .svra .head{display:flex;justify-content:space-between;align-items:flex-start;gap:8px;background:var(--svra-accent);color:#fff;border-radius:8px;padding:9px 10px 12px;font-size:13px;font-weight:bold}
        .svra .head .ver{font-size:10px;font-weight:normal;opacity:.85;white-space:nowrap}
        .svra .card{background:var(--svra-card);border:1px solid var(--svra-border);border-radius:8px;padding:8px;margin:8px 0}
        .svra .theme-setting{margin-bottom:6px;padding-bottom:6px;border-bottom:1px dashed var(--svra-border-soft)}
        .svra select,.svra input[type=number]{background:var(--svra-btn-bg);color:var(--svra-fg);border:1px solid var(--svra-border);border-radius:5px;padding:2px 4px}
        .svra select{max-width:100%}
        .svra input[type=checkbox]{accent-color:var(--svra-accent)}
        .svra h4{margin:6px 0 4px;font-size:13px;color:var(--svra-fg)}
        .svra button{margin:2px 2px 2px 0;padding:3px 7px;border:1px solid var(--svra-border);border-radius:5px;background:var(--svra-btn-bg);color:var(--svra-btn-fg);cursor:pointer;font-size:11px}
        .svra button:hover{background:var(--svra-btn-bg-hover)}
        .svra table{width:100%;border-collapse:collapse;margin-bottom:6px}
        .svra th,.svra td{padding:2px 1px;border-bottom:1px solid var(--svra-border-row);text-align:left;font-size:11px;color:var(--svra-fg)}
        .svra tr.sel td{background:var(--svra-row-selected-bg)}
        .svra .tag{display:inline-block;padding:0 5px;border-radius:8px;font-size:10px;color:#fff}
        .svra .t-ok{background:var(--svra-tag-ok)}.svra .t-warn{background:var(--svra-tag-warn)}.svra .t-err{background:var(--svra-tag-err)}.svra .t-cand{background:#7e57c2}
        .svra .msg{padding:4px 6px;border-radius:4px;margin:4px 0;background:var(--svra-msg-bg);color:var(--svra-fg)}
        .svra .msg.ok{background:var(--svra-msg-ok-bg)}.svra .msg.err{background:var(--svra-msg-err-bg)}.svra .msg.warn{background:var(--svra-msg-warn-bg)}
        .svra fieldset{border:1px solid var(--svra-border-soft);border-radius:4px;margin:6px 0;padding:4px 6px}
        .svra label{display:block;margin:2px 0;color:var(--svra-fg)}
        .svra input[type=number]{width:70px}
        .svra .zoom{font-size:11px;padding:3px 6px;border-radius:4px;margin-bottom:4px}
        .svra .zoom.ok{background:var(--svra-zoom-ok-bg);color:var(--svra-zoom-ok-fg)}
        .svra .zoom.bad{background:var(--svra-zoom-bad-bg);color:var(--svra-zoom-bad-fg)}
        .svra .zoom.guide{background:var(--svra-guide-bg);color:var(--svra-guide-fg);border-left:3px solid var(--svra-tag-warn)}
        .svra .top{display:flex;flex-wrap:nowrap;gap:3px;margin-bottom:4px}
        .svra .top button.wide{flex:2 1 0}
        .svra .top button{flex:1 1 0;min-width:0;margin:0;padding:6px 2px;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .svra button.primary{background:var(--svra-btn-primary-bg);border-color:var(--svra-btn-primary-bg);color:var(--svra-btn-primary-fg)}
        .svra button.primary:hover{background:var(--svra-btn-primary-bg-hover)}
        .svra button.on{background:var(--svra-btn-on-bg);border-color:var(--svra-btn-on-border);color:var(--svra-btn-on-fg)}
        .svra button.busy-import{background:var(--svra-btn-import-bg);border-color:var(--svra-btn-import-border);color:var(--svra-btn-import-fg);cursor:progress}
        .svra button.busy-import:hover{background:var(--svra-btn-import-bg)}
        .svra button.danger{color:var(--svra-btn-danger-fg);border-color:var(--svra-btn-danger-border)}
        .svra button:disabled{opacity:.45;cursor:default}
        .svra .sec{overflow-x:auto}
        .svra .sech{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-bottom:3px;border-bottom:2px solid var(--svra-border-soft)}
        .svra .sech .n{background:var(--svra-chip-bg);border-radius:8px;padding:0 6px;font-size:11px;color:var(--svra-fg)}
        .svra .bar{margin-left:auto;display:flex;align-items:center;gap:3px;font-size:11px;color:var(--svra-fg-dim)}
        .svra td.act{text-align:right;min-width:48px}
        .svra td.act button{padding:1px 3px;margin:0 0 1px 1px}
        .svra .card.sec{padding:8px 2px}
        .svra .sub{font-size:10px;color:var(--svra-sub)}
        .svra .top button,.svra .top button.wide{flex:1 1 auto;padding-left:4px;padding-right:4px}
        .svra .empty{color:var(--svra-fg-muted);padding:6px 2px}
        .svra details.more{padding:6px 8px}
        .svra details.more summary{cursor:pointer;font-weight:600;font-size:12px;color:var(--svra-fg)}
        .svra details.more[open] summary{margin-bottom:4px}
        .svra .seam{font-size:10px;padding:0 4px;border-radius:6px;color:#fff;margin-left:2px}
        .svra .seam.clean{background:var(--svra-seam-clean)}
        .svra .seam.old{background:var(--svra-seam-old)}
        .svra .seam.user{background:var(--svra-seam-user)}
        .svra .jdot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--svra-jdot);margin:0 1px;vertical-align:middle}
        .svra .checkpoint{position:relative;margin:4px 0 6px;padding:5px 24px 5px 7px;border:1px solid #f9a825;border-radius:4px;background:rgba(249,168,37,.14);font-size:12px}
        .svra .checkpoint .x{position:absolute;top:2px;right:2px;padding:0 5px;min-width:0;line-height:16px}
        .svra .checkpoint div{margin-top:3px}
        .svra details.notes{margin:4px 0 6px;border:1px solid var(--svra-border-soft);border-radius:4px;padding:3px 6px}
        .svra details.notes summary{cursor:pointer;font-weight:600;font-size:12px;color:var(--svra-fg)}
        .svra details.notes[open] summary{margin-bottom:4px}
        .svra .notice{margin:4px 0 6px;padding:5px 8px;border-left:3px solid var(--svra-tag-warn);border-radius:3px;background:var(--svra-msg-warn-bg);color:var(--svra-fg);font-size:11px}
        .svra-overlay{position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.5)}
        .svra.svra-modal{box-sizing:border-box;width:min(480px,100%);max-height:90vh;overflow:auto;padding:18px 20px 16px;border:1px solid var(--svra-border);border-radius:10px;box-shadow:0 12px 36px rgba(0,0,0,.4);font-size:13px;line-height:1.45}
        .svra-modal h3{margin:0 0 6px;font-size:16px;font-weight:700;color:var(--svra-fg)}
        .svra-modal .lead{margin:0 0 10px;color:var(--svra-fg-dim)}
        .svra-modal h5{margin:12px 0 4px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--svra-fg-muted)}
        .svra-modal ul{margin:0;padding-left:18px}
        .svra-modal li{margin:3px 0;color:var(--svra-fg)}
        .svra-modal .warnbox{margin:8px 0;padding:8px 10px;border-left:3px solid var(--svra-tag-err);border-radius:4px;background:var(--svra-msg-err-bg);color:var(--svra-fg)}
        .svra-modal .ack{display:flex;gap:8px;align-items:flex-start;margin:14px 0 4px;padding:8px 10px;border:1px solid var(--svra-border-soft);border-radius:6px;background:var(--svra-msg-bg);cursor:pointer}
        .svra-modal .ack input{margin-top:2px}
        .svra-modal .actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}
        .svra-modal .actions button{margin:0;padding:7px 14px;font-size:13px;border-radius:6px}
        .svra[data-svra-theme="dark"]{
            color-scheme:dark;
            --svra-card:#292a2e; --svra-accent:#1565c0;
            --svra-bg:#202124; --svra-fg:#e8eaed; --svra-fg-dim:#c3c7cd; --svra-fg-muted:#a3a8b0;
            --svra-border:#46494f; --svra-border-soft:#44474d; --svra-border-row:#383a40;
            --svra-btn-bg:#34363b; --svra-btn-bg-hover:#3f4248; --svra-btn-fg:#e8eaed;
            --svra-btn-primary-bg:#1565c0; --svra-btn-primary-bg-hover:#1976d2; --svra-btn-primary-fg:#ffffff;
            --svra-btn-on-bg:#1e3a2a; --svra-btn-on-border:#34d399; --svra-btn-on-fg:#a7f3d0;
            --svra-btn-import-bg:#3a2e1a; --svra-btn-import-border:#f59e0b; --svra-btn-import-fg:#fcd34d;
            --svra-btn-danger-fg:#f87171; --svra-btn-danger-border:#b91c1c;
            --svra-row-selected-bg:#1e3a2a;
            --svra-msg-bg:#252a30; --svra-msg-ok-bg:#1a2f22; --svra-msg-err-bg:#3a1e1e; --svra-msg-warn-bg:#3a2e1a;
            --svra-sub:#fbbf24; --svra-chip-bg:#33383e;
            --svra-tag-ok:#22c55e; --svra-tag-warn:#f59e0b; --svra-tag-err:#ef4444;
            --svra-seam-clean:#14b8a6; --svra-seam-old:#ef4444; --svra-seam-user:#a855f7;
            --svra-zoom-ok-bg:#1a2f22; --svra-zoom-ok-fg:#86efac;
            --svra-zoom-bad-bg:#3a2e1a; --svra-zoom-bad-fg:#fcd34d;
            --svra-guide-bg:#3a2e1a; --svra-guide-fg:#fcd34d;
            --svra-jdot:#60a5fa;
        }
      `;
                    document.head.appendChild(style);
                    const { tabLabel, tabPane } = await sdk.Sidebar.registerScriptTab();
                    tabLabel.textContent = 'SV Roads';
                    tabLabel.title = SCRIPT_NAME;
                    this.pane = tabPane;
                    tabPane.classList.add('svra');
                    Theme.watch();
                    Theme.apply();
                    tabPane.addEventListener('click', (e) => this.onClick(e));
                    tabPane.addEventListener('change', (e) => this.onChange(e));
                    this._wireUndoForwarding();
                    this.refresh();
                },

                _wireUndoForwarding() {
                    if (this._undoWired)
                        return;
                    this._undoWired = true;
                    this.pane.addEventListener('keydown', (e) => {
                        const isUndo = (e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'z' || e.key === 'Z') && !e.shiftKey;
                        const isRedo = (e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'y' || e.key === 'Y' || (((e.key === 'z' || e.key === 'Z') && e.shiftKey)));
                        if (!isUndo && !isRedo)
                            return;
                        const t = e.target;
                        const tag = t && t.tagName;
                        if ((tag === 'INPUT' && t.type !== 'checkbox' && t.type !== 'radio' && t.type !== 'button') || tag === 'TEXTAREA')
                            return;
                        e.preventDefault();
                        e.stopPropagation();
                        const fire = () => {
                            const map = document.querySelector('#WazeMap, .olMap');
                            (map || document.body).dispatchEvent(new KeyboardEvent('keydown', {
                                    key: e.key,
                                    code: e.code,
                                    keyCode: e.keyCode,
                                    which: e.which,
                                    ctrlKey: e.ctrlKey,
                                    metaKey: e.metaKey,
                                    shiftKey: e.shiftKey,
                                    bubbles: true,
                                    cancelable: true
                                }));
                        };
                        (async() => {
                            try {
                                if (isUndo) {
                                    const local = LocalUndo.undo();
                                    if (local) {
                                        UI.changed();
                                        UI.notify(`Undid ${local.label}.`, 'info');
                                        return;
                                    }
                                    const cnt = await editCount();
                                    const ticked = Candidates.selected().length;
                                    if (cnt === 0 && ticked > 0) {
                                        Candidates.selectAll(false);
                                        UI.changed();
                                        UI.notify(`Cleared ${ticked} ticked candidate(s).`, 'info');
                                        return;
                                    }
                                }
                                const fn = isUndo ? sdk.Editing.undo : sdk.Editing.redo;
                                if (typeof fn !== 'function') {
                                    fire();
                                    return;
                                }
                                let r = fn.call(sdk.Editing);
                                if (isPromise(r))
                                    r = await r;
                            } catch (err) {
                                Log.w(`${isUndo ? 'undo' : 'redo'} through the SDK failed, trying a key event`, err);
                                fire();
                            }
                        })();
                    }, true);
                },

                notify(msg, level = 'info') {
                    Log.i(msg);
                    this.status = {
                        msg,
                        level
                    };
                    const el = this.pane && this.pane.querySelector('#svra-msg');
                    if (el) {
                        el.className = `msg ${level}`;
                        el.textContent = msg;
                    }
                },
                toast(msg, level = 'info', ms = 6000) {
                    try {
                        const el = document.createElement('div');
                        el.className = 'svra-toast';
                        const colors = {
                            ok: '#00793a',
                            warn: '#a15c00',
                            err: '#c62828'
                        };
                        const bg = colors[level] || '#1a73e8';
                        el.style.cssText = `position:fixed;right:16px;bottom:48px;z-index:100001;max-width:340px;padding:8px 12px;border-radius:6px;font:12px/1.4 sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.35);color:#fff;background:${bg}`;
                        el.textContent = msg;
                        document.body.appendChild(el);
                        setTimeout(() => el.remove(), ms);
                    } catch (e) {}
                },
                setConverting(on) {
                    this.converting = on;
                    const old = this.pane && this.pane.querySelector('#svra-stop');
                    if (old)
                        old.remove();
                    const msg = this.pane && this.pane.querySelector('#svra-msg');
                    if (on && msg) {
                        const btn = document.createElement('button');
                        btn.id = 'svra-stop';
                        btn.type = 'button';
                        btn.textContent = 'Stop converting';
                        btn.style.cssText = 'margin:4px 0;padding:4px 10px;background:#c62828;color:#fff;border:0;border-radius:4px;cursor:pointer;font-weight:600';
                        btn.addEventListener('click', () => {
                            Generated._stop = true;
                            btn.disabled = true;
                            btn.textContent = 'Stopping...';
                        });
                        msg.insertAdjacentElement('afterend', btn);
                    }
                },
                setBusy(b, text) {
                    const wasBusy = this.busy;
                    this.busy = b;
                    if (b && text)
                        this.status = {
                            msg: text,
                            level: 'info'
                        };
                    if (this.pane) {
                        if (b !== wasBusy)
                            this.refresh(); // only re-render when the busy state actually changes
                        const el = this.pane.querySelector('#svra-msg');
                        if (el && text) {
                            el.className = 'msg info';
                            el.textContent = text;
                        }
                        if (this.converting && !this.pane.querySelector('#svra-stop'))
                            this.setConverting(true);
                    }
                },
                changed() {
                    this.refresh();
                    try {
                        CandidateLayer.refresh();
                    } catch (e) {
                        Log.e('cand layer', e);
                    }
                },

                async updateZoom() {
                    this.zoom = await MapUtil.zoom();
                    const el = this.pane && this.pane.querySelector('#svra-zoom');
                    if (el)
                        this.paintZoom(el);
                },
                paintZoom(el) {
                    const need = Settings.get('minScanZoom');
                    const z = this.zoom === undefined ? null : this.zoom;
                    const ok = z === null || z >= need;
                    el.className = `zoom ${ok ? 'ok' : 'bad'}`;
                    el.textContent = z === null ? `Scan works best at zoom ${need}+` : (ok ? `Zoom ${z}: ready to scan` : `Zoom ${z}: zoom in to ${need}+ to scan (lower zooms miss small streets)`);
                },

                updateGuide() {
                    clearTimeout(this._gt);
                    this._gt = setTimeout(() => this._doGuide().catch((e) => Log.d('guide failed', e)), 150);
                },
                async _doGuide() {
                    if (State.scanning || !sdk)
                        return;
                    if (!Settings.get('showGuide')) {
                        clearScanFrame();
                        this.guide = null;
                        const el0 = this.pane && this.pane.querySelector('#svra-guide');
                        if (el0)
                            this.paintGuide(el0);
                        return;
                    }
                    const ext = await MapUtil.extent();
                    const plan = planScan(ext);
                    showScanFrame(plan.extent, null, 'scanGuide');
                    const [w, s, e, n] = plan.extent;
                    const midLat = (s + n) / 2,
                    midLon = (w + e) / 2;
                    const wm = Geo.haversine([w, midLat], [e, midLat]),
                    hm = Geo.haversine([midLon, s], [midLon, n]);
                    this.guide = {
                        text: `Scan area (orange frame): ${fmtLen(wm)} x ${fmtLen(hm)}, z${plan.zoom}, ${plan.tiles} tile(s).` +
                        (plan.shrunk ? ' Only the centre of the view is covered: move/zoom the map, or raise the tile budget / lower the zoom to cover more.' : ' Covers the whole view.')
                    };
                    const el = this.pane && this.pane.querySelector('#svra-guide');
                    if (el)
                        this.paintGuide(el);
                },
                paintGuide(el) {
                    if (!this.guide) {
                        el.style.display = 'none';
                        el.textContent = '';
                        return;
                    }
                    el.style.display = '';
                    el.className = 'zoom guide';
                    el.textContent = this.guide.text;
                },

                trashCandidate(snap) {
                    if (!snap || !snap.coords)
                        return;
                    State.trash = State.trash.filter((t) => t.id !== snap.id);
                    State.trash.push(snap);
                    if (State.trash.length > 200)
                        State.trash.shift();
                },

                async removeSelected() {
                    const gens = Generated.visible().filter((g) => g.selected);
                    const nC = Candidates.selected().length;
                    if (!gens.length && !nC) {
                        this.notify('Tick something to remove first.', 'warn');
                        return;
                    }
                    if (gens.length) {
                        const pending = gens.filter((g) => g.segmentIds.length && g.status !== 'Saved').length;
                        const text = `Remove ${gens.length} generated segment(s)?`
                             + (pending ? `\n\n${pending} unsaved segment(s) will be undone with WME's Undo (newest first). Their candidates can be restored afterwards.` : '')
                             + '\n\nSegments already saved are never touched, only removed from this list.';
                        if (!W.confirm(text))
                            return;
                    }
                    const c = Candidates.removeSelected();
                    const g = gens.length ? await Generated.remove(gens) : {
                        undone: 0,
                        listed: 0,
                        refused: null
                    };
                    const parts = [];
                    if (c)
                        parts.push(`${c} candidate(s)`);
                    if (g.undone)
                        parts.push(`${g.undone} segment(s) undone`);
                    if (g.listed)
                        parts.push(`${g.listed} removed from the list only`);
                    this.notify(`Removed: ${parts.join(', ') || 'nothing'}.${g.refused ? ` Stopped: ${g.refused}` : ''}${State.trash.length ? ' You can restore removed candidates below.' : ''}`, g.refused ? 'warn' : 'ok');
                    this.changed();
                },

                removeOneCand(id) {
                    const c = State.candidates.get(id);
                    if (!c || c.status !== 'Candidate')
                        return;
                    this.trashCandidate(Generated.candSnapshot(c));
                    State.candidates.delete(id);
                    this.notify(`Removed candidate ${id}. You can restore it below.`, 'ok');
                    this.changed();
                },

                async removeOneGen(id) {
                    const g = State.generated.get(id);
                    if (!g) {
                        Log.w(`removeOneGen: no generated row with id ${id}`);
                        return;
                    }
                    Log.i(`removeOneGen: attempting to remove ${id} (${g.segmentIds.join(',')}, status=${g.status})`);
                    const r = await Generated.removeOne(g);
                    Log.i(`removeOneGen: result for ${id}:`, r);
                    if (r.ok)
                        this.notify(r.listed ? `${id} removed from the list (saved roads are never touched).` : `Removed draft ${id}; its candidate can be restored below.`, 'ok');
                    else
                        this.notify(`Could not remove ${id}: ${r.msg}`, 'warn');
                    this.changed();
                },

                restoreTrash() {
                    let n = 0;
                    State.trash.forEach((t) => {
                        if (Generated.restoreCandidate(t))
                            n++;
                    });
                    State.trash = [];
                    this.notify(n ? `${n} candidate(s) restored.` : 'Nothing to restore.', n ? 'ok' : 'info');
                    this.changed();
                },

                confirmConvert({
                    count,
                    ticked,
                    per,
                    total,
                    roadLabel,
                    limit,
                    risk,
                    acked,
                    autoBatch
                }) {
                    return new Promise((resolve) => {
                        const prevFocus = document.activeElement;
                        const riskNote = risk
                             ? `<div class="warnbox"><b>You have a lot of unsaved edits.</b> Large unsaved batches can fail to save in WME. Save roughly every 30 drafts to avoid losing work, and consider lowering the save-reminder threshold in Settings.</div>`
                             : '';
                        const remainingAfter = Math.max(0, ticked - count);
                        const lead = autoBatch
                             ? `<p class="lead">This click will propose up to <b>${count}</b> draft segments, in <b>${total}</b> sub-batch(es) of up to <b>${per}</b>.${remainingAfter > 0 ? ` <b>${remainingAfter}</b> ticked candidate(s) will stay ticked after this click.` : ''} The map returns to your view when finished.</p>`
                             : `<p class="lead">This click will propose up to <b>${count}</b> draft segments in a single sub-batch of up to <b>${per}</b>.${remainingAfter > 0 ? ` <b>${remainingAfter}</b> ticked candidate(s) will stay ticked — review the drafts, then click <b>Convert</b> again.` : ''} The map returns to your view when finished.</p>`;
                        const body = `
            ${lead}${riskNote}
            <h5>What the script does</h5>
            <ul>
              <li>Creates a draft <b>${roadLabel}</b> segment for each ticked candidate, shaped from the Street View coverage gap.</li>
              <li>Drafts are <b>not</b> connected to existing roads. No existing segment, junction or turn setting is changed.</li>
              <li><b>Nothing is saved.</b> Drafts stay pending until you press WME's <b>Save</b>.</li>
            </ul>
            <h5>Your responsibility before saving</h5>
            <ul>
              <li>Align each draft to the <b>actual road centerline</b>, using GPS traces first and satellite imagery second.</li>
              <li>Connect intersections and correct geometry by hand.</li>
              <li>Undo at any time with <b>Remove</b> in this panel or <b>Ctrl+Z</b> in WME.</li>
              <li>Follow your local community's editing standards.</li>
            </ul>`;
                        const ackBlock = `<label class="ack"><input type="checkbox" id="svra-dlg-ack"><span>I understand this is manual assistance. I will align every draft to GPS traces (or satellite imagery if none) and review it before pressing WME Save.</span></label>`;
                        const overlay = document.createElement('div');
                        overlay.className = 'svra-overlay';
                        overlay.innerHTML = `
          <div class="svra svra-modal" role="dialog" aria-modal="true" aria-labelledby="svra-dlg-title">
            <h3 id="svra-dlg-title">Convert ${count} candidates to draft segments?</h3>
            ${body}
            ${acked ? '' : ackBlock}
            <div class="actions">
              <button type="button" id="svra-dlg-cancel">Cancel</button>
              <button type="button" class="primary" id="svra-dlg-ok" ${acked ? '' : 'disabled'}>Convert ${count} candidates</button>
            </div>
          </div>`;
                        document.body.appendChild(overlay);
                        Theme.apply();
                        const ack = overlay.querySelector('#svra-dlg-ack');
                        const ok = overlay.querySelector('#svra-dlg-ok');
                        const cancel = overlay.querySelector('#svra-dlg-cancel');

                        const close = (result) => {
                            document.removeEventListener('keydown', onKey, true);
                            overlay.remove();
                            try {
                                if (prevFocus && prevFocus.focus)
                                    prevFocus.focus();
                            } catch (e) { /* ignore */
                            }
                            resolve(result);
                        };
                        const onKey = (e) => {
                            if (!overlay.isConnected)
                                return;
                            if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                close(false);
                                return;
                            }
                            if (e.key === 'Tab') {
                                const f = [ack, cancel, ok].filter((x) => x && !x.disabled);
                                const i = f.indexOf(document.activeElement);
                                const next = e.shiftKey ? f[(i <= 0 ? f.length : i) - 1] : f[(i + 1) % f.length];
                                e.preventDefault();
                                next.focus();
                            }
                            e.stopPropagation();
                        };
                        document.addEventListener('keydown', onKey, true);
                        if (ack)
                            ack.addEventListener('change', () => {
                                ok.disabled = !ack.checked;
                            });
                        ok.addEventListener('click', () => {
                            if (ack && !ack.checked)
                                return;
                            if (!acked) {
                                Settings.set('responsibilityAcknowledged', true);
                                Settings.set('responsibilityAcknowledgedAt', Date.now());
                            }
                            close(true);
                        });
                        cancel.addEventListener('click', () => close(false));
                        overlay.addEventListener('mousedown', (e) => {
                            if (e.target === overlay)
                                close(false);
                        });
                        if (ack)
                            ack.focus();
                        else
                            ok.focus();
                    });
                },
                _esc(s) {
                    return String(s).replace(/[&<>"']/g, (c) => ({
                            '&': '&amp;',
                            '<': '&lt;',
                            '>': '&gt;',
                            '"': '&quot;',
                            "'": '&#39;'
                        }
                            [c]));
                },

                _closeNotes() {
                    this._notesOpen = false;
                    const d = this.pane && this.pane.querySelector('details.notes');
                    if (d)
                        d.open = false;
                },
                checkpoint(msgs) {
                    const list = (Array.isArray(msgs) ? msgs : [msgs]).filter(Boolean);
                    if (!list.length)
                        return;
                    this._checkpoint = list;
                    list.forEach((m) => Log.i(`Reminder: ${m}`));
                    this.refresh();
                },
                _checkpointHtml() {
                    if (!this._checkpoint || !this._checkpoint.length)
                        return '';
                    return `<div class="checkpoint"><button data-action="checkpoint-close" class="x" title="Dismiss">&#10005;</button><b>Friendly reminder</b>${this._checkpoint.map((m) => `<div>${this._esc(m)}</div>`).join('')}</div>`;
                },
                _seamBadge(seam, endLabel) {
                    if (!seam)
                        return '';
                    if (seam.state === 'break-old-locked') {
                        return `<span class="seam old" title="${endLabel}: existing segment #${seam.segId} is ${seam.segDir} and cannot be reversed. Flow break here.">⚠ old #${seam.segId}</span>`;
                    }
                    if (seam.state === 'break-user')
                        return `<span class="seam user" title="${endLabel}: flow break due to a hand-locked neighbour.">⚠ user</span>`;
                    return `<span class="seam clean" title="${endLabel}: clean B|A seam.">✓</span>`;
                },

                _scrollParent() {
                    for (let el = this.pane; el; el = el.parentElement) {
                        if (el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))
                            return el;
                    }
                    return this.pane;
                },

                refresh() {
                    if (!this.pane)
                        return;
                    const prevDet = this.pane.querySelector('details.more');
                    if (prevDet)
                        this._settingsOpen = prevDet.open;
                    const prevNotes = this.pane.querySelector('details.notes');
                    if (prevNotes)
                        this._notesOpen = prevNotes.open;
                    const scroller = this._scrollParent();
                    const prevTop = scroller ? scroller.scrollTop : 0;
                    const s = Settings.data;
                    const cands = [...State.candidates.values()].filter((c) => c.status === 'Candidate');
                    const gens = Generated.visible();
                    const selC = cands.filter((c) => c.selected).length;
                    const selG = gens.filter((g) => g.selected).length;
                    const allC = cands.length > 0 && selC === cands.length;
                    const allG = gens.length > 0 && selG === gens.length;
                    const warnings = gens.filter((g) => g.errors.length || g.status === 'Needs Manual Review').length;
                    const off = this.busy ? 'disabled' : '';
                    const gated = Generated.gated();
                    const nUnverified = gated ? Generated.unverifiedCount() : 0;

                    const candRows = cands.map((c) => {
                        const seamBadges = `${c.jStart ? '<span class="jdot" title="A end is a junction"></span>' : ''}${this._seamBadge(c.seamStart, 'A end')}${c.jEnd ? '<span class="jdot" title="B end is a junction"></span>' : ''}`;
                        return `
        <tr class="${c.selected ? 'sel' : ''}">
          <td><input type="checkbox" data-select-cand="${c.id}" ${c.selected ? 'checked' : ''}></td>
          <td>${c.id}</td>
          <td>${fmtLen(c.length)}</td>
          <td>${seamBadges}</td>
          <td>${c.review ? `<span class="tag t-warn" title="${this._esc(c.review)}">Review</span>` : ''}</td>
          <td class="act">
            <button data-action="flip-cand" data-id="${c.id}" title="Swap A and B (reverse node locations). Propagates along the junction chain.">&#8646;</button>
            <button data-action="oneway-cand" data-id="${c.id}" class="${c.oneWay ? 'on' : ''}" title="Switch between two-way (2W) and one-way A to B (1W)">${c.oneWay ? '1W' : '2W'}</button>
            <button data-action="zoom-cand" data-id="${c.id}" title="Zoom to">&#8982;</button>
            <button data-action="remove-cand" data-id="${c.id}" class="danger" title="Remove only this candidate (ignores the ticks)">&#10005;</button>
          </td>
        </tr>`;
                    }).join('');

                    const genRows = gens.map((g) => {
                        const cls = g.status === 'OK' || g.status === 'Saved' ? 't-ok' : g.status === 'Warning' || g.status === 'Needs Manual Review' ? 't-warn' : 't-err';
                        const note = this._esc([g.review, ...g.errors, ...(g.notes || [])].filter(Boolean).join('; '));
                        return `
        <tr class="${g.selected ? 'sel' : ''}">
          <td><input type="checkbox" data-select-gen="${g.id}" ${g.selected ? 'checked' : ''}></td>
          <td>${g.id}${note ? `<div class="sub">${note}</div>` : ''}</td>
          <td>${g.segmentIds && g.segmentIds.length ? `${g.segmentIds[0]}${g.segmentIds.length > 1 ? ` <span class="sub">+${g.segmentIds.length - 1}</span>` : ''}` : '&mdash;'}</td>
          <td><span class="tag ${cls}">${g.status}</span></td>
          <td class="act"><button data-action="zoom-gen" data-id="${g.id}" title="Zoom to">&#8982;</button><button data-action="remove-gen" data-id="${g.id}" class="danger" title="Remove/undo only this draft (ignores the ticks and the undo order)">&#10005;</button></td>
        </tr>`;
                    }).join('');

                    const table = (head, rows, empty) => (rows
                         ? `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>` : `<div class="empty">${empty}</div>`);
                    const nSel = selC + selG;

                    const hourSelect = (key) => `<select data-setting="${key}" aria-label="${key === 'darkFrom' ? 'Dark from' : 'Dark to'}">${Array.from({
                            length: 24
                        }, (_, h) => `<option value="${h}" ${s[key] === h ? 'selected' : ''}>${String(h).padStart(2, '0')}:00</option>`).join('')}</select>`;
                    const themeSetting = `<div class="theme-setting">
  <label>Theme: <select data-setting="theme">${[['auto', 'Auto (follow WME / device)'], ['time', 'Auto by time of day'], ['day', '&#9728; Day'], ['dark', '&#9790; Dark']]
                        .map(([v, t]) => `<option value="${v}" ${s.theme === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
  ${s.theme === 'time' ? `<div class="theme-hours">Dark from ${hourSelect('darkFrom')} to ${hourSelect('darkTo')}</div>` : ''}
</div>`;

                    this.pane.innerHTML = `
<div class="head"><span>Street View Road Assistant</span><span class="ver">v${VERSION}</span></div>
<div class="card">
<div class="top">
  <button class="primary" data-action="scan" ${off}>Scan</button>
  <button class="primary wide" data-action="convert"
          ${off || (selC && !gated ? '' : 'disabled')}
          title="${gated ? `Gated workflow: ${nUnverified} draft(s) from the previous pass are still unsaved. Save them in WME, or use Force reset conversion state in Settings.` : 'Convert the ticked candidates into editable draft segments.'}">Convert${selC ? ` (${selC})` : ''}${gated ? ' — save first' : ''}</button>
  <button class="danger" data-action="remove-sel" ${off || (nSel ? '' : 'disabled')} title="Remove everything ticked below">Remove${nSel ? ` (${nSel})` : ''}</button>
</div>
${gated ? `<div class="notice"><b>Convert is paused (gated workflow).</b> ${nUnverified} draft(s) from the previous pass are still unsaved. Save them in WME, then convert again. If the state is stuck, use <i>Force reset conversion state</i> in Settings.</div>` : ''}
        <div class="sub" style="margin-bottom:4px">Draft proposal tool for manual editing. It never saves and never modifies existing map data. The tool proposes; the editor decides.</div>
        ${this._checkpointHtml()}
        <details class="notes"><summary>Manual review only</summary>
        <div class="notice"><b>Manual review only.</b> The script proposes draft segments. You decide what to keep, correct and save. It is not an automated editor.</div>
        <div class="notice"><b>Align every draft before saving.</b><br>
          <b>1. GPS traces first.</b> Where WME shows <i>GPS points</i>, align each draft to them. They are the strongest position reference available.<br>
          <b>2. Satellite imagery second.</b> Use it when no GPS traces exist, or as a cross-check. Imagery can be offset by a few meters, so avoid relying on it alone when GPS is available.<br>
          Draft geometry is traced from a Street View coverage gap and is a starting shape, not a final result.
        </div>
        <div class="notice"><b>What the script never does.</b> It never saves, never edits existing segments, junctions or turn restrictions, and never connects a draft to a road. Drafts stay pending until you press WME's <b>Save</b>. Remove a draft with <b>Remove</b> in this panel or <b>Ctrl+Z</b> in WME.</div>
        </details>
        <div class="top">
<button class="${this.importing ? 'busy-import' : ''}" data-action="import-sug"
        ${off}
        title="Import WME suggestions as candidates. Suggestions can be wrong or incomplete; verify each against Street View and imagery. The suggestion layer is enabled only during import.">
  ${this.importing ? 'Importing… ●' : 'Import SUG'}
</button>
          <button class="${Coverage.visible ? 'on' : ''}" data-action="cov-toggle" title="Street View coverage layer: green = ON, grey = OFF">Street View</button>
          <button class="${s.showGuide ? 'on' : ''}" data-action="guide-toggle" title="Orange scan-area frame: green = ON, grey = OFF">Guide</button>
        </div>
        </div>
        <div id="svra-zoom" class="zoom"></div>
        <div id="svra-guide" class="zoom guide" style="display:none"></div>
        <div id="svra-msg" class="msg ${(this.status || {}).level || ''}">${(this.status || {}).msg || `Zoom in to ${s.minScanZoom}+ &rarr; Scan &rarr; tick candidates &rarr; Convert &rarr; review and align &rarr; WME Save.`}</div>
        ${State.trash.length ? `<div><button data-action="restore-trash" ${off}>Restore ${State.trash.length} removed candidate(s)</button></div>` : ''}

        <div class="sec card">
          <div class="sech"><b>Candidates</b><span class="n">${cands.length}</span>
            <span class="bar">
              <button data-action="flip-sel" ${off} title="Swap A and B on the ticked candidates (propagates along junction chains)">&#8646; ticked</button>
              <button data-action="oneway-sel" ${off} title="Switch the ticked candidates between two-way and one-way">1W/2W ticked</button>
            </span>
          </div>
          ${table(`<th><input type="checkbox" data-selectall="cand" title="Select all candidates" ${allC ? 'checked' : ''}></th><th>ID</th><th>Length</th><th>Seam</th><th>Note</th><th></th>`, candRows, 'No candidates. Press Scan.')}
          <div class="sub">Flow is A&gt;B (A = first point / from-node, B = last point / to-node). Junction-split pieces are shown with a blue dot; a seam badge warns where an existing segment's orientation forces a flow break.</div>
        </div>

        <div class="sec card">
          <div class="sech"><b>Generated segments</b><span class="n">${gens.length}</span>${warnings ? `<span class="tag t-warn">${warnings} to check</span>` : ''}</div>
          ${table(`<th><input type="checkbox" data-selectall="gen" title="Select all generated segments" ${allG ? 'checked' : ''}></th><th>ID</th><th>Segment</th><th>Status</th><th></th>`, genRows, 'Nothing converted yet.')}
        </div>

        <details class="more card"><summary>Settings (saved on change)</summary>
          ${themeSetting}
          <label>Min map zoom to scan <input type="number" min="10" max="22" data-setting="minScanZoom" value="${s.minScanZoom}"></label>
          <label>Zoom button level <input type="number" min="10" max="22" data-setting="focusZoom" value="${s.focusZoom}"></label>
          <label>Detection radius (m) <input type="number" min="3" max="200" data-setting="detectionRadius" value="${s.detectionRadius}"></label>
          <label>Min candidate length (m) <input type="number" min="10" max="500" data-setting="minCandidateLength" value="${s.minCandidateLength}"></label>
          <label>Max candidates stored <input type="number" min="10" max="5000" data-setting="maxCandidatesStorage" value="${s.maxCandidatesStorage}"></label>
          <label>Drafts per sub-batch (continues silently after you accept the notice) <input type="number" min="1" max="50" data-setting="maxDraftCreationBatch" value="${s.maxDraftCreationBatch}"></label>
          <label>Drafts per convert click (max 50) <input type="number" min="1" max="50" data-setting="maxConvertPerClick" value="${s.maxConvertPerClick}"></label>
          <label>Remind me when unsaved edits reach (script default 30; 0 = never) <input type="number" min="0" max="1000" data-setting="maxPendingEdits" value="${s.maxPendingEdits}"></label>
          <label>Unverified-draft reminder at % of the per-click cap (script default 0; 0 = off) <input type="number" min="0" max="500" data-setting="unverifiedSoftStopPct" value="${s.unverifiedSoftStopPct}"></label>
          <label>Pause between batches (ms) <input type="number" min="0" max="20000" step="100" data-setting="batchPauseMs" value="${s.batchPauseMs}"></label>
          <label>Delay between segments (ms) <input type="number" min="0" max="5000" data-setting="convertDelayMs" value="${s.convertDelayMs}"></label>
          <label>Zoom level when panning to convert (12-18) <input type="number" min="12" max="18" step="1" data-setting="convertZoom" value="${s.convertZoom}"></label>
          <label>Wait for map tiles before Convert (ms) <input type="number" min="500" max="10000" step="100" data-setting="tileSettleMs" value="${s.tileSettleMs}"></label>
          <label>High-lock buffer (m) <input type="number" min="0" max="100" data-setting="highLockBuffer" value="${s.highLockBuffer}"></label>
		  <label>Editing Workflow
  <select data-setting="workflowMode">
    <option value="direct" ${s.workflowMode === 'direct' ? 'selected' : ''}>Direct — Convert / Edit / Save, repeat freely</option>
    <option value="gated" ${s.workflowMode === 'gated' ? 'selected' : ''}>Gated — Convert / Edit / Save, then unlock</option>
  </select>
</label>
          <label>Road type <select data-setting="roadPreset">${PRESETS.map((p) => `<option value="${p.key}" ${p.key === s.roadPreset ? 'selected' : ''}>${p.label}</option>`).join('')}</select></label>
          <label><input type="checkbox" data-setting="splitAtJunctions" ${s.splitAtJunctions ? 'checked' : ''}> Split candidates at junctions (recommended)</label>
          <label><input type="checkbox" data-setting="autoSampleZoom" ${s.autoSampleZoom ? 'checked' : ''}> Auto scan resolution (scan the whole window)</label>
          <label>Tile budget per scan <input type="number" min="4" max="400" step="1" data-setting="maxSampleTiles" value="${s.maxSampleTiles}"></label>
          ${s.autoSampleZoom ? '' : `
            <label>Fixed sample zoom (an orange guide frame shows the scanned area)
              <select data-setting="sampleZoom">
                <option value="17" ${s.sampleZoom === 17 ? 'selected' : ''}>Coarse — z17 (~2.4 m/cell)</option>
                <option value="18" ${s.sampleZoom === 18 ? 'selected' : ''}>Normal — z18 (~1.2 m/cell)</option>
                <option value="19" ${s.sampleZoom === 19 ? 'selected' : ''}>Fine — z19 (~0.6 m/cell)</option>
                <option value="20" ${s.sampleZoom === 20 ? 'selected' : ''}>Very fine — z20 (~0.3 m/cell)</option>
              </select>
            </label>`}

          <label><input type="checkbox" data-setting="autoCoverage" ${s.autoCoverage ? 'checked' : ''}> Auto show/hide coverage with Street View</label>
		            <label><input type="checkbox" data-setting="responsibilityAcknowledged" ${s.responsibilityAcknowledged ? 'checked' : ''}> I have read the responsibility statement (uncheck to be asked again)</label>
          <label class="force-reset-row" style="color:var(--svra-btn-danger-fg); margin-top:8px;">
            <button type="button" data-action="force-reset-convert" style="background:#c62828;color:#fff;border:1px solid #c62828;padding:4px 10px;border-radius:4px;cursor:pointer;font-weight:600;margin-top:4px;width:100%;">
              Force reset conversion state
            </button>
            <span style="display:block;font-size:10px;color:var(--svra-fg-muted);margin-top:2px;">Use if Convert gets stuck. Clears busy/gated flags.</span>
          </label>
          <label style="margin-top:10px;padding-top:8px;border-top:1px dashed var(--svra-border-soft);">
            <input type="checkbox" data-setting="debug" ${s.debug ? 'checked' : ''}> Debug logging (console)
            <span style="display:block;font-size:10px;color:var(--svra-fg-muted);margin-left:18px;">
              Writes extra <code>[SV Roads]</code> lines to DevTools Console (F12). Takes effect immediately.
            </span>
          </label>
          <button type="button" data-action="copy-log"
                  style="width:100%;margin-top:4px;padding:4px 10px;border-radius:4px;cursor:pointer;">
            Copy last 200 log lines
          </button>
        </details>`;
                    const newDet = this.pane.querySelector('details.more');
                    if (newDet && this._settingsOpen)
                        newDet.open = true;
                    const newNotes = this.pane.querySelector('details.notes');
                    if (newNotes && this._notesOpen)
                        newNotes.open = true;
                    if (scroller)
                        scroller.scrollTop = prevTop;
                    const zoomEl = this.pane.querySelector('#svra-zoom');
                    if (zoomEl)
                        this.paintZoom(zoomEl);
                    const guideEl = this.pane.querySelector('#svra-guide');
                    if (guideEl)
                        this.paintGuide(guideEl);
                },
                onClick(e) {
                    const btn = e.target.closest('button[data-action]');
                    if (!btn) {
                        Log.d('onClick: no data-action button');
                        return;
                    }
                    if (btn.disabled) {
                        Log.d(`onClick: ${btn.dataset.action} button is disabled`);
                        return;
                    }
                    const id = btn.dataset.id;
                    Log.d(`onClick: ${btn.dataset.action}${id ? ' id=' + id : ''}`);
                    safe(`ui ${btn.dataset.action}`, () => {
                        switch (btn.dataset.action) {
                        case 'scan':
                            this._closeNotes();
                            LocalUndo.clear();
                            Candidates.scan();
                            break;
                        case 'import-sug': {
                                if (this.importing)
                                    break;
                                this.importing = true;
                                this._closeNotes();
                                LocalUndo.clear();
                                this.refresh(); // paints the busy-import style
                                this.notify('Importing WME suggestions...', 'info');
                                Promise.resolve()
                                .then(() => Candidates.importSuggestions())
                                .catch((e) => Log.e('import-sug', e))
                                .finally(() => {
                                    // Reset first, THEN re-render, so the final paint is the non-busy state
                                    // and the orange "Importing…" style lives exactly as long as the import does.
                                    this.importing = false;
                                    this.refresh();
                                    try {
                                        CandidateLayer.refresh();
                                    } catch (e) {
                                        Log.e('cand layer', e);
                                    }
                                });
                                break;
                            }
                        case 'remove-sel':
                            LocalUndo.clear();
                            this.removeSelected().catch((e2) => Log.e('remove', e2));
                            break;
                        case 'cov-toggle':
                            Coverage.toggle();
                            this.refresh();
                            break;
                        case 'guide-toggle':
                            Settings.set('showGuide', !Settings.get('showGuide'));
                            this.updateGuide();
                            this.refresh();
                            break;
                        case 'checkpoint-close':
                            this._checkpoint = null;
                            this.refresh();
                            break;
                        case 'flip-cand': {
                                const c = State.candidates.get(id);
                                if (c) {
                                    LocalUndo.push(`flip of ${c.id}`);
                                    Candidates.flip(c);
                                    this.changed();
                                }
                                break;
                            }
                        case 'oneway-cand': {
                                const c = State.candidates.get(id);
                                if (c) {
                                    LocalUndo.push(`1W/2W change of ${c.id}`);
                                    Candidates.toggleOneWay(c);
                                    this.changed();
                                }
                                break;
                            }
                        case 'flip-sel': {
                                const list = Candidates.selected();
                                if (!list.length)
                                    this.notify('Tick candidate(s) first.', 'warn');
                                else {
                                    LocalUndo.push(`flip of ${list.length} candidate(s)`);
                                    list.forEach((c) => Candidates.flip(c));
                                    this.changed();
                                }
                                break;
                            }
                        case 'oneway-sel': {
                                const list = Candidates.selected();
                                if (!list.length)
                                    this.notify('Tick candidate(s) first.', 'warn');
                                else {
                                    LocalUndo.push(`1W/2W change of ${list.length} candidate(s)`);
                                    const to = !list.every((c) => c.oneWay);
                                    list.forEach((c) => {
                                        c.oneWay = to;
                                    });
                                    this.changed();
                                }
                                break;
                            }
                        case 'convert':
                            this._closeNotes();
                            LocalUndo.clear();
                            UI.setConverting(true);
                            Generated.convertSelected().catch((e3) => Log.e('convert', e3)).finally(() => {
                                Generated._stop = false;
                                Generated.busy = false; // NEW: don't leave busy stuck if a throw escaped
                                Generated._waiting = false; // NEW
                                UI.setConverting(false);
                                UI.setBusy(false); // NEW
                            });
                            break;
                        case 'zoom-cand': {
                                const c = State.candidates.get(id);
                                if (c)
                                    MapUtil.focus(c.coords[Math.floor(c.coords.length / 2)]).catch(() => {});
                                break;
                            }
                        case 'zoom-gen': {
                                const g = State.generated.get(id);
                                if (g)
                                    Generated.zoomTo(g).catch(() => {});
                                break;
                            }
                        case 'select-gen': {
                                const g = State.generated.get(id);
                                if (g)
                                    Generated.select(g).catch(() => {});
                                break;
                            }
                        case 'remove-cand':
                            LocalUndo.clear();
                            this.removeOneCand(id);
                            break;
                        case 'remove-gen':
                            LocalUndo.clear();
                            this.removeOneGen(id).catch((e4) => Log.e('remove one', e4));
                            break;
                        case 'restore-trash':
                            LocalUndo.clear();
                            this.restoreTrash();
                            break;
                        case 'force-reset-convert': {
                                Generated.busy = false;
                                Generated._waiting = false;
                                State.gatedUntilSaved = false;
                                Settings.set('forceResetConvert', false);

                                // Flash the button green briefly so the user sees it fired
                                const oldBg = btn.style.background;
                                const oldBorder = btn.style.borderColor;
                                btn.style.background = '#00793a';
                                btn.style.borderColor = '#00793a';
                                btn.textContent = 'Reset done ✓';

                                setTimeout(() => {
                                    btn.style.background = oldBg || '#c62828';
                                    btn.style.borderColor = oldBorder || '#c62828';
                                    btn.textContent = 'Force reset conversion state';
                                }, 1200);

                                this.notify('Conversion state reset. Convert is enabled again.', 'ok');
                                this.toast('Conversion state reset.', 'ok', 4000);
                                this.changed();
                                break;
                            }
                        case 'copy-log': {
                                const text = Log.dump();
                                if (!text) {
                                    this.notify('No logs captured yet.', 'info');
                                    break;
                                }
                                try {
                                    navigator.clipboard.writeText(text);
                                    this.notify(`Copied ${Log._ring.length} log lines to clipboard.`, 'ok');
                                    this.toast(`Log copied (${Log._ring.length} lines).`, 'ok', 3000);
                                } catch (e) {
                                    // Clipboard API can be blocked; fall back to a prompt so the
                                    // user can still copy manually.
                                    W.prompt('Copy the log:', text);
                                }
                                break;
                            }
                        default:
                            break;
                        }
                    });
                },

                onChange(e) {
                    const t = e.target;
                    if (t.dataset.selectCand) {
                        const c = State.candidates.get(t.dataset.selectCand);
                        if (c)
                            c.selected = !!t.checked;
                        this.changed();
                        return;
                    }
                    if (t.dataset.selectGen) {
                        const g = State.generated.get(t.dataset.selectGen);
                        if (g)
                            g.selected = !!t.checked;
                        this.changed();
                        return;
                    }
                    if (t.dataset.selectall === 'cand') {
                        Candidates.selectAll(t.checked);
                        this.changed();
                        return;
                    }
                    if (t.dataset.selectall === 'gen') {
                        Generated.visible().forEach((g) => {
                            g.selected = !!t.checked;
                        });
                        this.changed();
                        return;
                    }
                    const key = t.dataset.setting;
                    if (!key)
                        return;
                    const NUMERIC_SETTINGS = new Set(['detectionRadius', 'minCandidateLength', 'maxCandidatesStorage', 'maxDraftCreationBatch', 'maxConvertPerClick', 'maxPendingEdits', 'unverifiedSoftStopPct', 'batchPauseMs', 'convertDelayMs', 'tileSettleMs', 'convertZoom', 'minScanZoom', 'focusZoom', 'highLockBuffer', 'sampleZoom', 'cellPx', 'maxSampleTiles', 'darkFrom', 'darkTo']);
                    const CLAMPS = {
                        minScanZoom: [10, 22],
                        focusZoom: [10, 22],
                        detectionRadius: [3, 200],
                        minCandidateLength: [10, 500],
                        maxCandidatesStorage: [10, 5000],
                        maxDraftCreationBatch: [1, 50],
                        maxConvertPerClick: [1, 50],
                        unverifiedSoftStopPct: [0, 500],
                        maxPendingEdits: [0, 1000],
                        batchPauseMs: [0, 20000],
                        convertDelayMs: [0, 5000],
                        tileSettleMs: [500, 10000],
                        convertZoom: [12, 18],
                        highLockBuffer: [0, 100],
                        sampleZoom: [16, 20],
                        cellPx: [1, 4],
                        maxSampleTiles: [4, 400],
                        darkFrom: [0, 23],
                        darkTo: [0, 23]
                    };
                    let val;
                    if (t.type === 'checkbox')
                        val = t.checked;
                    else if (NUMERIC_SETTINGS.has(key)) {
                        const n = Number(t.value);
                        const [lo, hi] = CLAMPS[key] || [0, Infinity];
                        val = Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : (DEFAULT_SETTINGS[key] ?? lo);
                    } else
                        val = t.value;
                    if (key === 'forceResetConvert') {
                        // Legacy checkbox path — force reset is now a button
                        t.checked = false;
                        return;
                    }

                    Settings.set(key, val);
                    if (['theme', 'darkFrom', 'darkTo'].includes(key))
                        Theme.apply();

                    // NEW — reset the Flow B gate if the user changes the workflow mode
                    if (key === 'workflowMode') {
                        if (val === 'gated' && Generated.unverifiedCount() > 0) {
                            State.gatedUntilSaved = true;
                        } else {
                            State.gatedUntilSaved = false;
                        }
                    }

                    this.changed();
                    if (['autoSampleZoom', 'sampleZoom', 'maxSampleTiles', 'splitAtJunctions'].includes(key))
                        this.updateGuide();
                }
            };
            /* ===== LOCAL UNDO (candidate-level actions: flip, 1W/2W) ===== */
            const LocalUndo = {
                stack: [],
                push(label) {
                    const snap = new Map();
                    State.candidates.forEach((c, id) => {
                        if (c.status !== 'Candidate')
                            return;
                        snap.set(id, {
                            coords: c.coords,
                            length: c.length,
                            origStart: c.origStart,
                            origEnd: c.origEnd,
                            jStart: c.jStart,
                            jEnd: c.jEnd,
                            seamStart: c.seamStart,
                            seamEnd: c.seamEnd,
                            flowLocked: c.flowLocked,
                            oneWay: c.oneWay
                        });
                    });
                    this.stack.push({
                        label,
                        snap
                    });
                    if (this.stack.length > 30)
                        this.stack.shift();
                },
                clear() {
                    this.stack.length = 0;
                },
                undo() {
                    const e = this.stack.pop();
                    if (!e)
                        return null;
                    let n = 0;
                    e.snap.forEach((v, id) => {
                        const c = State.candidates.get(id);
                        if (c && c.status === 'Candidate') {
                            Object.assign(c, v);
                            n++;
                        }
                    });
                    return {
                        label: e.label,
                        n
                    };
                }
            };

            /* ===== MAP EVENTS ===== */
            function wireMapEvents() {
                sdk.Events.on({
                    eventName: 'wme-layer-feature-clicked',
                    eventHandler: async({
                        featureId,
                        layerName
                    }) => {
                        if (layerName !== LAYER_CANDIDATE || typeof featureId !== 'string')
                            return;
                        const m = /^(C-\d+)(?:-|$)/.exec(featureId);
                        const c = State.candidates.get(m ? m[1] : featureId);
                        if (!c || c.status !== 'Candidate')
                            return;
                        await sleep(60);
                        if (await editingDraft()) {
                            Log.d(`ignored click on ${c.id}: a draft segment is selected`);
                            return;
                        }
                        c.selected = !c.selected;
                        UI.changed();
                    }
                });
                sdk.Events.on({
                    eventName: 'wme-layer-checkbox-toggled',
                    eventHandler: ({
                        name,
                        checked
                    }) => {
                        if (name === LAYER_COVERAGE) {
                            Coverage.manual = checked;
                            Coverage.setVisible(checked);
                            UI.refresh();
                        } else if (name === LAYER_CANDIDATE)
                            safe('cand vis', () => sdk.Map.setLayerVisibility({
                                    layerName: LAYER_CANDIDATE,
                                    visibility: checked
                                }));
                    }
                });
                sdk.Events.on({
                    eventName: 'wme-map-zoom-changed',
                    eventHandler: () => {
                        UI.updateZoom();
                        UI.updateGuide();
                    }
                });
                safe('map-move-end', () => sdk.Events.on({
                        eventName: 'wme-map-move-end',
                        eventHandler: () => UI.updateGuide()
                    }));

                let loadTimer = null;
                sdk.Events.on({
                    eventName: 'wme-map-data-loaded',
                    eventHandler: () => {
                        MapLoad.notify();
                        clearTimeout(loadTimer);
                        loadTimer = setTimeout(async() => {
                            try {
                                if (State.scanning || Generated.busy)
                                    return; // scan and convert refresh the roads themselves
                                await WazeData.refresh(true); // not the cached list: new roads have just arrived
                                // The "selected" guard in pruneMapped prevents ticked candidates
                                // from being removed here — no further change is required, but
                                // we keep the refresh so unticked stale candidates get pruned.
                                const pruned = Candidates.pruneMapped();
                                if (pruned.removed > 0 || pruned.split > 0)
                                    UI.changed();
                            } catch (err) {
                                Log.e('map-data-loaded', err);
                            }
                        }, 400);
                    }
                });
                const rec = () => Generated.scheduleReconcile();
                safe('track segments', () => sdk.Events.trackDataModelEvents({
                        dataModelName: 'segments'
                    }));
                ['wme-after-undo', 'wme-after-edit', 'wme-no-edits'].forEach((eventName) => sdk.Events.on({
                        eventName,
                        eventHandler: () => {
                            rec();
                            // Only lift when BOTH WME has 0 pending AND our own draft list is empty
                            if (State.gatedUntilSaved) {
                                editCount().then((n) => {
                                    if (n === 0 && Generated.unverifiedCount() === 0) {
                                        State.gatedUntilSaved = false;
                                        UI.refresh();
                                    }
                                }).catch(() => {});
                            }
                        }
                    }));
                ['wme-data-model-objects-added', 'wme-data-model-objects-removed'].forEach((eventName) => sdk.Events.on({
                        eventName,
                        eventHandler: (a) => {
                            if (!a || a.dataModelName === 'segments')
                                rec();
                        }
                    }));
                sdk.Events.on({
                    eventName: 'wme-after-redo-clear',
                    eventHandler: () => {
                        Generated.purgeUndone();
                        rec();
                    }
                });
                sdk.Events.on({
                    eventName: 'wme-save-finished',
                    eventHandler: (a) => Generated.onSaved(!a || a.success !== false)
                });
                sdk.Events.on({
                    eventName: 'wme-data-model-object-changed-id',
                    eventHandler: (a) => {
                        if (a && a.dataModelName && a.dataModelName !== 'segments')
                            return;
                        const list = a && a.objectIds ? (Array.isArray(a.objectIds) ? a.objectIds : [a.objectIds]) : [];
                        Generated.onIdsChanged(list);
                    }
                });
            }

            /* ===== CANDIDATE VECTOR LAYER ===== */
            const CandidateLayer = {
                init() {
                    try {
                        sdk.Map.addLayer({
                            layerName: LAYER_CANDIDATE,
                            zIndexing: true,
                            styleRules: [{
                                    style: {
                                        strokeColor: '#ff6600',
                                        strokeWidth: 2,
                                        strokeDashstyle: 'dash',
                                        strokeOpacity: 1,
                                        pointRadius: 6,
                                        fillColor: '#ff6600',
                                        fillOpacity: 1
                                    }
                                }, {
                                    predicate: (p) => p.review && !p.selected,
                                    style: {
                                        strokeColor: '#ffb300',
                                        strokeWidth: 3,
                                        strokeDashstyle: 'dash'
                                    }
                                }, {
                                    predicate: (p) => p.selected,
                                    style: {
                                        strokeColor: '#00cc44',
                                        strokeWidth: 4,
                                        strokeDashstyle: 'solid',
                                        strokeOpacity: 1
                                    }
                                }, {
                                    predicate: (p) => p.hit, // invisible, keeps thin lines easy to click
                                    style: {
                                        strokeWidth: 12,
                                        strokeDashstyle: 'solid',
                                        strokeOpacity: 0
                                    }
                                }, {
                                    predicate: (p) => p.arrow,
                                    style: {
                                        strokeColor: '#111111',
                                        strokeWidth: 3,
                                        strokeDashstyle: 'solid',
                                        strokeOpacity: 1
                                    }
                                }, {
                                    predicate: (p) => p.arrow && p.oneWay,
                                    style: {
                                        strokeColor: '#d50000',
                                        strokeWidth: 4
                                    }
                                }, {
                                    predicate: (p) => p.junction,
                                    style: {
                                        strokeColor: '#1a73e8',
                                        strokeWidth: 1,
                                        strokeDashstyle: 'solid',
                                        strokeOpacity: 0,
                                        fillColor: '#1a73e8',
                                        fillOpacity: 1,
                                        pointRadius: 5
                                    }
                                }
                            ]
                        });
                        Log.i('CandidateLayer.init: layer created');
                    } catch (err) {
                        Log.e('CandidateLayer.init: addLayer failed', err);
                    }
                    safe('cand cb', () => sdk.LayerSwitcher.addLayerCheckbox({
                            name: LAYER_CANDIDATE,
                            isChecked: true
                        }));
                    safe('cand vis', () => sdk.Map.setLayerVisibility({
                            layerName: LAYER_CANDIDATE,
                            visibility: true
                        }));
                    safe('track', () => sdk.Events.trackLayerEvents({
                            layerName: LAYER_CANDIDATE
                        }));
                },

                refresh() {
                    try {
                        sdk.Map.removeAllFeaturesFromLayer({
                            layerName: LAYER_CANDIDATE
                        });
                    } catch (err) {
                        Log.w('candidate layer: removeAll failed', err);
                    }

                    const features = [];
                    State.candidates.forEach((c) => {
                        if (c.status !== 'Candidate')
                            return;
                        const shape = shapeLine(c.coords, traceOpts()); // same geometry Convert sends to WME
                        features.push({
                            type: 'Feature',
                            id: c.id + '-h-' + Math.random().toString(36).slice(2, 6),
                            geometry: {
                                type: 'LineString',
                                coordinates: shape
                            },
                            properties: {
                                hit: true
                            }
                        });
                        features.push({
                            type: 'Feature',
                            id: c.id + (c.selected ? '-sel-' : '-u-') + Math.random().toString(36).slice(2, 6),
                            geometry: {
                                type: 'LineString',
                                coordinates: shape
                            },
                            properties: {
                                selected: !!c.selected,
                                review: !!c.review
                            }
                        });
                        const chev = flowChevron(shape);
                        if (chev) {
                            features.push({
                                type: 'Feature',
                                id: c.id + (c.selected ? '-sel-' : '-u-') + 'z' + Math.random().toString(36).slice(2, 6),
                                geometry: {
                                    type: 'LineString',
                                    coordinates: chev
                                },
                                properties: {
                                    selected: false,
                                    review: false,
                                    arrow: true,
                                    oneWay: !!c.oneWay
                                }
                            });
                        }
                        for (const [flag, pt] of[[c.jStart, shape[0]], [c.jEnd, shape[shape.length - 1]]]) {
                            if (!flag)
                                continue;
                            features.push({
                                type: 'Feature',
                                id: c.id + '-j-' + Math.random().toString(36).slice(2, 6),
                                geometry: {
                                    type: 'Point',
                                    coordinates: pt
                                },
                                properties: {
                                    junction: true
                                }
                            });
                        }
                    });
                    if (!features.length)
                        return;
                    try {
                        sdk.Map.addFeaturesToLayer({
                            layerName: LAYER_CANDIDATE,
                            features
                        });
                    } catch (err) {
                        Log.e('CandidateLayer.refresh: addFeaturesToLayer failed', err);
                    }
                }
            };

            /* ===== BOOTSTRAP ===== */
            function waitFor(pred, timeoutMs = 30000, step = 250) {
                return new Promise((resolve, reject) => {
                    const t0 = Date.now();
                    (function tick() {
                        const v = pred();
                        if (v)
                            return resolve(v);
                        if (Date.now() - t0 > timeoutMs)
                            return reject(new Error('timeout'));
                        setTimeout(tick, step);
                    })();
                });
            }

            async function bootstrap() {
                try {
                    await waitFor(() => W.SDK_INITIALIZED);
                    await W.SDK_INITIALIZED;
                    if (typeof W.getWmeSdk !== 'function')
                        throw new Error('getWmeSdk not available');
                    sdk = W.getWmeSdk({
                        scriptId: SCRIPT_ID,
                        scriptName: SCRIPT_NAME,
                        mode: 'async'
                    });
                    Log.i('SDK initialized in async mode');
                    await sdk.Events.once({
                        eventName: 'wme-ready'
                    });
                    Log.i('WME ready');

                    try {
                        let u = sdk.DataModel.Users.getCurrentUser();
                        if (isPromise(u))
                            u = await u;
                        State.editorRank = (u && typeof u.rank === 'number') ? u.rank : 0;
                    } catch (err) {
                        Log.w('Could not read editor rank, defaulting to L1', err);
                        State.editorRank = 0;
                    }

                    Settings.load();
                    await WazeData.refresh();
                    Coverage.init();
                    CandidateLayer.init();
                    await SuggestionLayer.init();
                    await UI.init();
                    wireMapEvents();
                    UI.updateZoom();
                    UI.updateGuide();
                    Coverage.watchStreetView();

                    UI.changed();
                    W.__SVRA__ = {
                        State,
                        Settings,
                        Geo,
                        Junctions,
                        Chain,
                        Candidates,
                        Generated,
                        Coverage,
                        SuggestionLayer,
                        sdk
                    };
                    Log.i(`Initialised v${VERSION}`);
                } catch (err) {
                    Log.e('Initialisation failed', err);
                }
            }

            bootstrap();
        })();// ==UserScript==
// @name         WME Segment Validator
// @namespace    local.wme.segment.validator
// @author       dinkaftac
// @homepageURL  https://github.com/dinkaftac/wme-segment-validator
// @supportURL   https://github.com/dinkaftac/wme-segment-validator/issues
// @updateURL    https://raw.githubusercontent.com/dinkaftac/wme-segment-validator/main/wme-segment-validator.user.js
// @downloadURL  https://raw.githubusercontent.com/dinkaftac/wme-segment-validator/main/wme-segment-validator.user.js
// @version      0.29.0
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
  const VERSION = '0.29.0';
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
    showSections: false,      // draw the borders + names of every imported / drawn section
    placesOn: false, uiTab: 'roads', pHideChecked: false, pSev: 'all', pRuleF: 'all', pMark: 'all', pSort: 'sev', pQ: '', pCustom: [], staleYears: 3, pRules: {}, pstore: new Map(), pview: [], pCur: null, placeTags: {},
    skipDone: false,          // sweep only sections not yet swept this session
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
    filterSev: 'all',
    filterRule: 'all',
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
  // ---- split an area into smaller cells that keep the real border (cells are the grid rectangle clipped to the polygon)
  function clipRing(ring, r) {                       // Sutherland-Hodgman against one rectangle [west, south, east, north]
    let pts = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? ring.slice(0, -1) : ring.slice();
    const planes = [
      [p => p[0] >= r[0], (a, b) => { const t = (r[0] - a[0]) / (b[0] - a[0]); return [r[0], a[1] + t * (b[1] - a[1])]; }],
      [p => p[0] <= r[2], (a, b) => { const t = (r[2] - a[0]) / (b[0] - a[0]); return [r[2], a[1] + t * (b[1] - a[1])]; }],
      [p => p[1] >= r[1], (a, b) => { const t = (r[1] - a[1]) / (b[1] - a[1]); return [a[0] + t * (b[0] - a[0]), r[1]]; }],
      [p => p[1] <= r[3], (a, b) => { const t = (r[3] - a[1]) / (b[1] - a[1]); return [a[0] + t * (b[0] - a[0]), r[3]]; }],
    ];
    for (const [inside, inter] of planes) {
      const input = pts; pts = [];
      for (let i = 0; i < input.length; i++) {
        const cur = input[i], prev = input[(i + input.length - 1) % input.length];
        if (inside(cur)) { if (!inside(prev)) pts.push(inter(prev, cur)); pts.push(cur); }
        else if (inside(prev)) pts.push(inter(prev, cur));
      }
      if (!pts.length) return [];
    }
    return pts.length >= 3 ? [...pts, pts[0]] : [];
  }
  const ringArea = ring => { let a = 0; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]); return Math.abs(a) / 2; };
  function splitArea(area, km) {
    const [x0, y0, x1, y1] = area.bbox;
    const dxKm = km / (111.32 * Math.cos(((y0 + y1) / 2) * Math.PI / 180)), dyKm = km / 110.574;
    const nx = Math.max(1, Math.ceil((x1 - x0) / dxKm)), ny = Math.max(1, Math.ceil((y1 - y0) / dyKm));
    const dx = (x1 - x0) / nx, dy = (y1 - y0) / ny, kids = [];
    for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) {
      const rect = [x0 + c * dx, y1 - (r + 1) * dy, x0 + (c + 1) * dx, y1 - r * dy];
      const outer = clipRing(area.geometry.coordinates[0], rect);
      if (!outer.length || ringArea(outer) < dx * dy * 0.001) continue;      // outside the border, or a crumb
      const holes = area.geometry.coordinates.slice(1).map(h => clipRing(h, rect)).filter(h => h.length);
      kids.push(mkArea({ type: 'Polygon', coordinates: [outer, ...holes] }, `${area.name} \u00B7 R${r + 1}C${c + 1}`));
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
  const PERSIST = ['enabled', 'autoMove', 'highlightOnly', 'autoSave', 'accumulate', 'loadMP', 'limitToViewport', 'abbrevPattern',
    'editFocus', 'extraWidth', 'hlStyle', 'hlPattern', 'lineWidth', 'hlAbove', 'colError', 'colWarning', 'colNote', 'colCurrent', 'nearMissM', 'layerOpacity', 'filterSev', 'filterRule', 'sortBy', 'hideVisited', 'zoomTo', 'selectOnJump', 'sweepZoom', 'bgEnabled', 'showSections', 'skipDone', 'placesOn', 'uiTab', 'pHideChecked', 'pSev', 'pRuleF', 'pMark', 'pSort', 'staleYears', 'mpHidden', 'verbose', 'editBox', 'theme', 'darkFrom', 'darkTo'];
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
    if (!['all', 'error', 'warning', 'note'].includes(state.filterSev)) state.filterSev = 'all';
    if (state.filterRule !== 'all' && !RULE_BY_ID[state.filterRule]) state.filterRule = 'all';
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
  async function chooseArea(key, pan) {
    state.areaKey = key;
    persistSoon();
    state.scope = key === 'viewport' ? 'viewport' : 'area';
    ui.scopeNote.textContent = '';
    if (ui.area.value !== key) ui.area.value = key;
    await drawScopeOutline();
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
  async function toggleSweep() {
    if (state.sweeping) { state.sweepCancel = true; state.sweepPaused = false; return setStatus('Stopping sweep...'); }
    const areas = areasForKey();
    if (state.scope !== 'area' || !areas.length) return setStatus('Pick a managed, drive or imported area first.');
    let groups = areas.length > 1 ? areas.map(a => [a]) : [areas];      // several areas: one section after another, each marked done when finished
    if (state.skipDone) {                             // skip swept sections, but never leave the button doing nothing
      const todo = groups.filter(g => !g.every(a => a.done));
      if (todo.length) groups = todo;
      else if (!window.confirm('Every section here is already swept.\n\nSweep it again to re-check the issues?')) {
        log.info('sweep not started: already swept, sweep again declined');
        return setStatus('Already swept. Press Sweep area and choose OK to sweep it again.');
      } else log.info('sweep again: every selected section was already swept');
    }
    const z = Math.min(17, Math.max(12, Number(ui.zoomSweep.value) || 14));
    state.sweeping = true; state.sweepCancel = false;
    sweepPrev = { lim: state.limitToViewport, acc: state.accumulate };
    state.limitToViewport = true; state.accumulate = true;
    ui.sweepBtn.textContent = 'Stop sweep';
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
      log.info(`sweep ${stopped ? 'stopped' : 'finished'}: ${tiles.length} tiles, stored=${state.store.size}`);
      if (ui.sweepBar && !stopped) ui.sweepBar.firstChild.style.width = '100%';
      await refreshView();
      saveResults();
      setStatus(`Sweep ${stopped ? 'stopped' : 'done'} in ${mmss(Date.now() - tStart - pausedMs)} · ${state.view.length} issues`);
    } finally {
      endSweep();
      if (home) { try { await sdk.Map.setMapCenter({ lonLat: home.c, zoomLevel: home.z }); } catch (e) { log.warn('restore view after sweep', e); } }
    }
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
    if (!areas.length) return { cands: [], empty: 'area' };
    const cands = state.limitToViewport ? all.filter(inView) : all;
    return { cands: cands.filter(s => areas.some(a => segInArea(s, a))) };
  }
  async function drawScopeOutline() {              // the selected area(s): thick, on top
    await sdk.Map.removeAllFeaturesFromLayer({ layerName: SCOPE_LAYER });
    const areas = (await scopeAreas()).slice(0, 200);
    if (areas.length) await sdk.Map.addFeaturesToLayer({
      layerName: SCOPE_LAYER,
      features: areas.map((a, i) => ({ type: 'Feature', id: `scope-${i}`, geometry: a.geometry, properties: { color: a.done ? '#2e7d32' : '#3949ab' } })),
    });
    await drawBoundaries();
    await updateHere();
  }
  async function drawBoundaries() {                // every imported / drawn section, with its name, whether selected or not
    try {
      await sdk.Map.removeAllFeaturesFromLayer({ layerName: BORDER_LAYER });
      if (!state.showSections || !state.polygons.length) return;
      await sdk.Map.addFeaturesToLayer({
        layerName: BORDER_LAYER,
        features: state.polygons.slice(0, 500).map((a, i) => ({ type: 'Feature', id: `sec-${i}`, geometry: a.geometry,
          properties: { label: (a.done ? '\u2713 ' : '') + a.name, color: a.done ? '#2e7d32' : '#e65100' } })),
      });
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
      parts.forEach((geo, i) => out.push({ geometry: geo, name: nm != null ? String(nm) + (parts.length > 1 ? ` #${i + 1}` : '') : '' }));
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
    polys.forEach((it, i) => state.polygons.push(mkArea(it.geometry, it.name || (polys.length > 1 ? `${base} #${i + 1}` : base))));
    log.info(`imported ${polys.length} polygon(s) from ${file.name}`);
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
      if (retries++ < MAX_RETRIES) retryTimer = setTimeout(() => { if (state.autoMove) scan().catch(onScanError); }, 700);
      return;
    }
    retries = 0;
    ui.scanBtn.disabled = true;
    setStatus('Scanning...');
    try {
      const [all, extent, center] = await Promise.all([getSegments(), sdk.Map.getMapExtent(), sdk.Map.getMapCenter()]);
      if (mine !== token) return;
      state.center = center;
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
      if (state.scope === 'area' && !sel.cands.length) {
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
      a = a.filter(e => areas.some(ar => inside(e.mid, ar)));
    }
    if (state.filterSev !== 'all') a = a.filter(e => e.sev === state.filterSev);
    if (state.filterRule !== 'all') a = a.filter(e => e.vis.includes(state.filterRule));
    if (state.hideVisited) a = a.filter(e => !state.visited.has(e.id));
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
  function renderList() {
    const keepScroll = ui.list.scrollTop;            // rebuilding the list must not move it
    const v = state.view;
    const idx = v.findIndex(e => e.id === state.currentId);
    const n = sev => v.filter(e => e.sev === sev).length;
    ui.pos.textContent = `${idx >= 0 ? idx + 1 : '-'} / ${v.length}  · ${n('error')} errors · ${n('warning')} warnings · ${n('note')} notes (stored ${state.store.size})`;
    ui.list.textContent = '';
    if (ui.listOptSum) ui.listOptSum.textContent = state.filterSev !== 'all' || state.filterRule !== 'all' || state.hideVisited ? 'List options (filter on)' : 'List options';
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
      const counts = new Map();
      grp.forEach(e => e.vis.forEach(id => { if (TIER[RULE_BY_ID[id].sev] === sev) counts.set(id, (counts.get(id) || 0) + 1); }));
      const chips = h('div', { style: 'padding:3px 4px;background:var(--wsv-sub);border-bottom:1px solid var(--wsv-line)' });
      [...counts].sort((a, b) => b[1] - a[1]).forEach(([id, c]) => {
        const chip = h('span', { textContent: `${RULE_BY_ID[id].label} ×${c}`, title: 'Click to filter by this rule',
          style: `display:inline-block;margin:1px 3px 1px 0;padding:0 6px;border:1px solid ${PALETTE[sev]};border-radius:9px;cursor:pointer;font-size:11px;` + (state.filterRule === id ? `background:${PALETTE[sev]};color:#fff;` : '') });
        chip.onclick = () => { state.filterRule = state.filterRule === id ? 'all' : id; if (ui.ruleSel) ui.ruleSel.value = state.filterRule; state.listLimit = PAGE; persistSoon(); refreshView(); };
        chips.append(chip);
      });
      ui.list.append(chips);
      for (const e of grp) {
        if (shown >= state.listLimit) break;
        shown++;
        const row = document.createElement('div');
        row.dataset.id = e.id;
        const labels = e.vis.map(id => RULE_BY_ID[id].label);
        row.title = labels.join('\n');
        row.style.cssText = `padding:3px 4px;border-left:6px solid ${PALETTE[sev]};border-bottom:1px solid var(--wsv-line);cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;` +
          (state.visited.has(e.id) ? 'opacity:.55;' : '') + (e.id === state.currentId ? 'background:var(--wsv-sel);' : '');
        const dist = state.sortBy === 'distance' && e.dist != null ? `  · ${fmtDist(e.dist)}` : '';
        if (state.verbose) {
          row.style.whiteSpace = 'normal'; row.style.overflow = 'visible';
          row.append(h('div', { textContent: `#${e.id}${dist}`, style: 'font-weight:bold' }));
          for (const id of e.vis) row.append(h('div', { textContent: `\u2022 ${RULE_BY_ID[id].label}${HINTS[id] ? ' \u2014 ' + HINTS[id] : ''}`, style: 'font-size:12px;margin-left:6px;color:var(--wsv-text)' }));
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
      if (mine !== ptoken) return;
      if (!all.length) return setPStatus('No places loaded here. Zoom in or pan.');
      const inView = v => { const m = placeMid(v); return !!m && m[0] >= extent[0] && m[0] <= extent[2] && m[1] >= extent[1] && m[1] <= extent[3]; };
      let cands;
      if (state.scope === 'viewport') cands = all.filter(inView);
      else {
        const areas = areasForKey();
        if (!areas.length) return setPStatus('That area is not available. Pick another, or import a polygon.');
        cands = (state.limitToViewport ? all.filter(inView) : all).filter(v => {
          const m = placeMid(v);
          return !!m && areas.some(a => m[0] >= a.bbox[0] && m[0] <= a.bbox[2] && m[1] >= a.bbox[1] && m[1] <= a.bbox[3] && polygonContains(m, a.geometry));
        });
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
    let kept = 0;
    for (const o of arr) {
      const a = A(o), geo = a.geoJSONGeometry;
      const mid = geo && geo.coordinates ? placeMid({ geometry: geo }) : null;
      if (!mid) continue;
      if (areas) { if (!areas.some(ar => mid[0] >= ar.bbox[0] && mid[0] <= ar.bbox[2] && mid[1] >= ar.bbox[1] && mid[1] <= ar.bbox[3] && polygonContains(mid, ar.geometry))) continue; if (state.limitToViewport && !(mid[0] >= extent[0] && mid[0] <= extent[2] && mid[1] >= extent[1] && mid[1] <= extent[3])) continue; }
      else if (!(mid[0] >= extent[0] && mid[0] <= extent[2] && mid[1] >= extent[1] && mid[1] <= extent[3])) continue;
      const linked = Array.isArray(a.linkedWazeVenueIds) ? a.linkedWazeVenueIds : [];
      const st = String(a.businessStatus == null ? '' : a.businessStatus).toUpperCase();
      const perm = /PERMANENT/.test(st), temp = /TEMPOR/.test(st);
      const hits = [];
      if (linked.length && perm && state.pRules.G_CLOSED_LINKED) hits.push('G_CLOSED_LINKED');
      if (linked.length && temp && state.pRules.G_TEMP_LINKED) hits.push('G_TEMP_LINKED');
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
      a = a.filter(e => areas.some(ar => e.mid[0] >= ar.bbox[0] && e.mid[0] <= ar.bbox[2] && e.mid[1] >= ar.bbox[1] && e.mid[1] <= ar.bbox[3] && polygonContains(e.mid, ar.geometry)));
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
    return h('div', { className: 'wsv-card' }, h('label', { style: 'display:block' }, 'Theme: ', pick), times);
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
  const mkRuleSelect = (value, onchange) => {       // grouped by category, readable labels, worst tier first
    const sel = h('select', { style: 'max-width:100%' });
    sel.append(new Option('All rules', 'all'));
    for (const [cat, title] of CATS) {
      const rules = RULES.filter(r => r.cat === cat);
      if (!rules.length) continue;
      const og = document.createElement('optgroup');
      og.label = title;
      rules.slice().sort((a, b) => RANK[TIER[b.sev]] - RANK[TIER[a.sev]])
        .forEach(r => og.append(new Option(`${{ error: '\u25CF', warning: '\u25D0', note: '\u25CB' }[TIER[r.sev]]} ${r.label}`, r.id)));
      sel.append(og);
    }
    sel.value = [...sel.options].some(o => o.value === value) ? value : 'all';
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
      for (const f of files) {
        try {
          if (await isResultsCsv(f)) {
            const r = await importResultsCsv(f);
            await refreshView(); saveResults();
            setStatus(`Restored ${r.added} issue(s) from ${f.name}${r.skipped ? ` (${r.skipped} rows skipped)` : ''}. Click an item to re-check it.`);
            continue;
          }
          setStatus(`Importing ${f.name}...`); await importFile(f);
        }
        catch (e) { log.error('import failed', f.name, e); setStatus(`Import failed: ${e.message}`); }
      }
      const added = state.polygons.length - before;
      if (added > 0) { persistPolygons(); buildAreaSelect(); await chooseArea(added === 1 ? `custom:${before}` : 'custom:all', true); }
    };
    const importBtn = mkBtn('Import', () => ui.file.click());
    ui.splitKm = h('input', { type: 'number', min: 1, max: 100, step: 1, value: 5, style: 'width:48px' });
    ui.splitReplace = h('input', { type: 'checkbox', checked: true });
    const splitBtn = mkBtn('Split area', async () => {
      const km = Math.max(1, Number(ui.splitKm.value) || 5);
      const parents = areasForKey().filter(a => a && a.geometry && a.geometry.coordinates && a.geometry.coordinates[0]);
      if (!parents.length) return setStatus('Pick an area that has a border first (Imported / drawn).');
      const kids = [];
      parents.forEach(a => kids.push(...splitArea(a, km).kids));
      if (!kids.length) return setStatus('The area is smaller than one cell: nothing to split. Try a smaller size.');
      if (kids.length > 150 && !window.confirm(`This makes ${kids.length} cells. Continue?`)) return;
      const names = new Set(state.polygons.map(a => a.name));
      kids.forEach(k => { let n = k.name, i = 2; while (names.has(n)) n = `${k.name} (${i++})`; k.name = n; names.add(n); });
      if (ui.splitReplace.checked) state.polygons = state.polygons.filter(a => !parents.includes(a));
      const first = state.polygons.length;
      state.polygons.push(...kids);
      persistPolygons(); buildAreaSelect();
      await chooseArea(`custom:${first}`, true);
      setStatus(`Split into ${kids.length} cells of about ${km} km that follow the original border. Pick a cell or "All" in the Area list to sweep.`);
    });
    const clearPolyBtn = mkBtn('Clear', async () => {
      state.polygons = [];
      persistPolygons();
      buildAreaSelect();
      if (String(state.areaKey).startsWith('custom')) await chooseArea('viewport', false); else await drawScopeOutline();
    });
    ui.zoomSweep = h('input', { type: 'number', min: 12, max: 17, value: state.sweepZoom, style: 'width:44px' });
    ui.zoomSweep.onchange = () => { state.sweepZoom = Number(ui.zoomSweep.value) || 14; };
    ui.sweepBtn = mkBtn('Sweep area', () => toggleSweep().catch(e => { log.error('sweep failed', e); endSweep(); }));

    ui.pauseBtn = mkBtn('Pause', () => {
      if (!state.sweeping) return;
      state.sweepPaused = !state.sweepPaused;
      ui.pauseBtn.textContent = state.sweepPaused ? 'Resume' : 'Pause';
      if (state.sweepPaused) setStatus('Pausing after the current screen...');
    }, { disabled: true });
    ui.nudgeBtn = mkBtn('Refresh map', () => nudgeMap('button'));
    ui.sweepBar = h('div', { style: 'height:6px;background:var(--wsv-track);border-radius:3px;margin:4px 0;overflow:hidden' }, h('div', { style: 'height:6px;width:0;background:var(--wsv-accent)' }));
    ui.scanBtn = mkBtn('Scan Now', () => scan({ force: true }).catch(onScanError), { style: 'font-weight:bold;padding:3px 10px' });
    ui.recheckBtn = mkBtn('Re-check list', () => recheckList().catch(e => { log.error('re-check failed', e); setStatus('Re-check error, copy the debug log'); }),
      { title: 'Visit every listed issue and check it again. Fixed ones are removed, the rest stay.' });
    ui.status = h('div', { style: 'margin:6px 0;color:var(--wsv-muted);font-size:12px;min-height:30px' });

    ui.pos = h('span', { style: 'font-size:12px;margin:0 6px' });
    ui.list = h('div', { style: 'position:relative;height:360px;overflow:auto;font-size:12px;border:1px solid var(--wsv-border);margin-top:4px' });   // fixed height: the panel below never shifts
    const zoomInput = h('input', { type: 'number', min: 1, max: 30, value: state.zoomTo, style: 'width:48px' });
    zoomInput.onchange = () => { state.zoomTo = Number(zoomInput.value) || 17; };
    const filters = h('div', { style: 'margin-top:4px' },
      mkSelect([['all', 'All severities'], ...Object.keys(RANK).sort((a, b) => RANK[b] - RANK[a]).map(k => [k, SEV_NAME[k]])], state.filterSev,
        v => { state.filterSev = v; state.listLimit = PAGE; refreshView(); }), ' ',
      (ui.ruleSel = mkRuleSelect(state.filterRule,
        v => { state.filterRule = v; state.listLimit = PAGE; refreshView(); })), ' ',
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
      h('div', { style: 'font-size:11px;margin-top:4px' },
        ...['error', 'warning', 'note'].map(k => h('span', { style: 'margin-right:10px' }, h('span', { textContent: '\u25CF ', className: `wsv-dot-${k}`, style: `color:${PALETTE[k]}` }), SEV_NAME[k]))),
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
      h('div', { style: 'margin-top:4px' }, drawBtn, ' ', importBtn, ' ', clearPolyBtn), ui.sweepHome, ui.file,
      h('div', { style: 'margin-top:4px;font-size:12px' }, 'Split the selected area into cells of ', ui.splitKm, ' km ', splitBtn, ' ', h('label', {}, ui.splitReplace, ' replace the original')),
      h('div', { style: 'margin-top:4px' }, mkBtn('Fit area', () => fitAreas(areasForKey(), false)), ' ', mkBtn('Go to corner', () => fitAreas(areasForKey(), true)), ' ',
        mkBtn('Mark all unswept', async () => { [...state.polygons, ...state.managedAreas, ...(state.driveAreas || [])].forEach(a => { a.done = false; }); await drawScopeOutline(); saveResults(); })),
      ui.here,
      keep('showSections', mkCheck('Show section borders and names on the map', state.showSections, async v => { state.showSections = v; await drawBoundaries(); })),
      mkCheck('Skip sections already swept', state.skipDone, v => { state.skipDone = v; }),
    );
    const scanBox = section('Scan options and triggers', false,
      mkCheck('Limit to screen viewport (area scopes)', state.limitToViewport, v => { state.limitToViewport = v; run(); }),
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
      h('div', { style: 'margin-top:8px' }, ui.scanBtn, ' ', ui.recheckBtn, ' ', mkBtn('Clear Highlights', () => clearHighlights())),
      ui.sweepSlot,
    );
    roadsPane.append(mainCard, ui.status, ui.scopeNote, results, areaBox, scanBox, checksBox, mpSection, appearance, debugBox);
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
      buildThemeSetting(), tabs, roadsPane, placesPane);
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

    run = debounce(() => { if (state.sweeping) return; if (state.autoMove) scan().catch(onScanError); else setStatus('Settings changed. Press Scan Now.'); }, 500);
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
