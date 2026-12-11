/*
 * 幼苗图像分析核心（前端 JS 版，移植自 analyzer.py）
 * 依赖全局 cv（opencv.js）。纯浏览器运行，无后端。
 */
const Analyzer = (() => {

  function defaultParams() {
    return {
      gray_thresh: 50,
      contrast: 90,
      close_kernel: 5,
      min_area: 300,
      min_height: 120,
      leaf_sat_min: 45,
      leaf_h_min: 18,
      leaf_h_max: 40,
      leaf_min_area: 15,
      min_skel_len: 40,
      skel_bridge: 25,
      spur_len: 8,
      split_y: 28,
      px_per_mm: 1.0,
      split_x: -1,
      show_measure: true,
      // 标定：{mode:"points", p1:[x,y], p2:[x,y], real_mm:number}
      //   或 {mode:"circle", circle_diameter_mm:number}
      calib: null,
    };
  }

  // —— 标定辅助 —— //
  function pointsPxPerMm(p1, p2, realMm) {
    if (!realMm || realMm <= 0) return null;
    const d = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    if (d <= 0) return null;
    return d / realMm;
  }

  function detectCircle(grayMat, minR = 10, maxR = 300) {
    const blur = new cv.Mat();
    cv.medianBlur(grayMat, blur, 5);
    const circles = new cv.Mat();
    cv.HoughCircles(blur, circles, cv.HOUGH_GRADIENT, 1.2, 60,
      80, 28, minR, maxR);
    let out = null;
    if (!circles.empty()) {
      const n = circles.cols;
      let best = -1, bestR = -1;
      for (let i = 0; i < n; i++) {
        const r = circles.data32F[i * 3 + 2];
        if (r > bestR) { bestR = r; best = i; }
      }
      out = {
        cx: Math.round(circles.data32F[best * 3]),
        cy: Math.round(circles.data32F[best * 3 + 1]),
        r: Math.round(bestR),
      };
    }
    blur.delete(); circles.delete();
    return out;
  }

  function applyCalibration(src, gray, p) {
    const info = {
      method: "默认(像素)", px_per_mm: p.px_per_mm, detail: "未标定，结果为像素相对值", circle: null,
    };
    const calib = p.calib;
    if (!calib) return info;

    if (calib.mode === "points") {
      const ppm = pointsPxPerMm(calib.p1, calib.p2, Number(calib.real_mm) || 0);
      if (ppm) {
        p.px_per_mm = ppm;
        const dist = Math.hypot(calib.p2[0] - calib.p1[0], calib.p2[1] - calib.p1[1]);
        info.method = "两点标定";
        info.px_per_mm = ppm;
        info.detail = `参考线 ${dist.toFixed(1)}px / ${calib.real_mm}mm`;
        info.p1 = calib.p1; info.p2 = calib.p2;
      }
    } else if (calib.mode === "circle") {
      const c = detectCircle(gray);
      if (c) {
        const dia = 2 * c.r;
        const diaMm = Number(calib.circle_diameter_mm) || 25.0;
        p.px_per_mm = dia / diaMm;
        info.method = "硬币自动标定";
        info.px_per_mm = p.px_per_mm;
        info.detail = `检测到圆直径 ${dia}px / ${diaMm}mm`;
        info.circle = c;
      } else {
        info.detail = "未检测到圆形参照物，已回退像素单位";
      }
    }
    return info;
  }

  // 从 <img> 载入：imread 返回 RGBA，先转 BGR 供后续处理（通道在最终渲染时摆正）
  function imageToMat(imgEl) {
    const src = cv.imread(imgEl);
    if (src.channels() === 4) {
      const bgr = new cv.Mat();
      cv.cvtColor(src, bgr, cv.COLOR_RGBA2BGR);
      src.delete();
      return bgr;
    }
    return src;
  }

  // —— 主流程 —— //
  function analyze(imgEl, params) {
    const p = Object.assign(defaultParams(), params || {});
    const src = imageToMat(imgEl);
    const h = src.rows, w = src.cols;

    // 降噪：中值滤波，保留边缘并抑制深色背景噪点
    const blurred = new cv.Mat();
    cv.medianBlur(src, blurred, 3);

    const gray = new cv.Mat(), hsv = new cv.Mat();
    cv.cvtColor(blurred, gray, cv.COLOR_BGR2GRAY);
    cv.cvtColor(blurred, hsv, cv.COLOR_BGR2HSV);

    // 对比度增强：先 min-max 线性拉伸，再按对比度增益（0–200，100 为不变）做围绕 128 的线性拉伸
    const grayEq = cv.Mat.zeros(h, w, cv.CV_8U);
    {
      const d = gray.data;
      let mn = 255, mx = 0;
      for (let i = 0; i < d.length; i++) { if (d[i] < mn) mn = d[i]; if (d[i] > mx) mx = d[i]; }
      const range = mx - mn || 1;
      const contrast = Math.max(0, p.contrast || 100) / 100;
      for (let i = 0; i < d.length; i++) {
        let v = Math.round((d[i] - mn) / range * 255);
        v = Math.round((v - 128) * contrast + 128);
        grayEq.data[i] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
    }

    const calibInfo = applyCalibration(src, grayEq, p);

    // 前景掩码（基于对比度增强后的灰度）
    const fg = cv.Mat.zeros(h, w, cv.CV_8U);
    for (let i = 0; i < grayEq.data.length; i++) {
      fg.data[i] = grayEq.data[i] >= p.gray_thresh ? 255 : 0;
    }
    // 分层掩码：叶色像素 / 根(非叶)像素，供前端按图层开关叠加
    const leafMask = cv.Mat.zeros(h, w, cv.CV_8U);
    const rootMask = cv.Mat.zeros(h, w, cv.CV_8U);
    const rootSkeleton = cv.Mat.zeros(h, w, cv.CV_8U); // 根骨架细化结果（供前端叠加显示）
    const ks = Math.max(3, p.close_kernel | 0);
    const k = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(ks, ks));
    const anchor = new cv.Point(-1, -1);
    cv.morphologyEx(fg, fg, cv.MORPH_CLOSE, k, anchor, 2);
    cv.morphologyEx(fg, fg, cv.MORPH_OPEN, k, anchor, 1);

    // 连通域
    const labels = new cv.Mat(), stats = new cv.Mat(), cent = new cv.Mat();
    cv.connectedComponentsWithStats(fg, labels, stats, cent, 8, cv.CV_32S);

    const hsvCh = new cv.MatVector();
    cv.split(hsv, hsvCh);

    const splitX = p.split_x > 0 ? p.split_x : w / 2;
    // 横向叶/根分界线（按图像高度百分比 0–100）：线以上为叶区，线以下叶色像素忽略、归根
    const splitY = Math.round(h * (Math.min(100, Math.max(0, p.split_y || 55)) / 100));
    const ppm = p.px_per_mm;
    const plants = [];

    for (let i = 1; i < stats.rows; i++) {
      const x = stats.data32S[i * 5 + 0];
      const y = stats.data32S[i * 5 + 1];
      const bw = stats.data32S[i * 5 + 2];
      const bh = stats.data32S[i * 5 + 3];
      const area = stats.data32S[i * 5 + 4];
      if (area < p.min_area || bh < p.min_height) continue;

      // 该株 bbox 内像素
      const leaf = new Uint8Array(bw * bh);
      let leafCountPx = 0, rootCountPx = 0;
      let leafTop = -1, rootTip = -1, stemBase = -1;
      const rootPts = []; // 根像素（株内相对坐标），供骨架细化

      for (let yy = 0; yy < bh; yy++) {
        for (let xx = 0; xx < bw; xx++) {
          const gx = x + xx, gy = y + yy;
          const idx = gy * w + gx;
          if (labels.data32S[idx] !== i) continue;
          const H = hsvCh.get(0).data[idx], S = hsvCh.get(1).data[idx];
          // 子叶只出现在分界线以上：分界线下方的叶色像素一律忽略，归入茎/根
          const inUpper = gy <= splitY;
          const isLeaf = inUpper && S >= p.leaf_sat_min && H >= p.leaf_h_min && H <= p.leaf_h_max;
          if (isLeaf) {
            leaf[yy * bw + xx] = 1; leafCountPx++;
            leafMask.data[idx] = 255;
            if (leafTop < 0 || gy < leafTop) leafTop = gy;
            if (stemBase < 0 || gy > stemBase) stemBase = gy;
          } else {
            rootPts.push([xx, yy]);
          }
        }
      }

      // 子叶数（leaf 小连通域）
      const leafMat = cv.Mat.zeros(bh, bw, cv.CV_8U);
      for (let yy = 0; yy < bh; yy++)
        for (let xx = 0; xx < bw; xx++)
          if (leaf[yy * bw + xx]) leafMat.data[yy * bw + xx] = 255;
      const lc = leafComponentCount(leafMat, p.leaf_min_area);

      // 主根提取：最长骨架路径视为主根，剔除短侧根/根毛刺；主根面积按主路径带状区域统计
      const res = rootMainRoot(rootPts, bw, bh, p.min_skel_len, p.skel_bridge, p.spur_len);
      const rootLen = res.len;
      rootCountPx = res.mainPx;
      // 主根带状区域写入根掩码，主路径写入骨架掩码（供前端图层叠加）
      for (let k = 0; k < res.band.length; k++) {
        if (!res.band[k]) continue;
        const gx = x + (k % bw), gy = y + ((k / bw) | 0);
        rootMask.data[gy * w + gx] = 255;
      }
      for (let k = 0; k < res.skel.length; k++) {
        if (!res.skel[k]) continue;
        const gx = x + (k % bw), gy = y + ((k / bw) | 0);
        rootSkeleton.data[gy * w + gx] = 255;
      }
      let bandLow = -1;
      for (let k = 0; k < res.band.length; k++) {
        if (res.band[k]) { const gy = y + ((k / bw) | 0); if (gy > bandLow) bandLow = gy; }
      }
      rootTip = bandLow < 0 ? y + bh - 1 : bandLow;

      leafMat.delete();

      const leafTopY = leafTop < 0 ? y : leafTop;
      const rootTipY = rootTip < 0 ? y + bh - 1 : rootTip;
      const heightPx = Math.max(0, rootTipY - leafTopY);
      const cx = cent.data64F[i * 2];
      const group = cx < splitX ? "L" : "R";

      plants.push({
        id: 0, group, cx,
        bbox: [x, y, bw, bh],
        leaf_area_px: leafCountPx,
        root_area_px: rootCountPx,
        leaf_count: lc,
        height_px: +heightPx.toFixed(1),
        root_length_px: +rootLen.toFixed(1),
        leaf_top_y: leafTopY, root_tip_y: rootTipY,
        stem_base_y: stemBase < 0 ? y + bh / 2 : stemBase,
        leaf_area_mm2: +(leafCountPx / ppm ** 2).toFixed(2),
        root_area_mm2: +(rootCountPx / ppm ** 2).toFixed(2),
        height_mm: +(heightPx / ppm).toFixed(2),
        root_length_mm: +(rootLen / ppm).toFixed(2),
      });
    }

    plants.sort((a, b) => a.cx - b.cx);
    plants.forEach((pl, idx) => (pl.id = idx + 1));

    const summary = summarize(plants, p);
    const rootStats = compareStats(plants, "root_length_px", "px");
    const leafStats = compareStats(plants, "leaf_area_px", "px");
    const annotated = drawAnnotations(src, plants, p, calibInfo);
    const report = generateReport(
      { summary, stats: rootStats }, p,
      p.cond_l || "对照组", p.cond_r || "处理组",
    );

    // 释放中间件
    gray.delete(); hsv.delete(); fg.delete(); labels.delete(); stats.delete(); cent.delete();
    blurred.delete(); grayEq.delete();
    for (let c = 0; c < hsvCh.size(); c++) hsvCh.get(c).delete();
    hsvCh.delete(); k.delete();

    return {
      plants, summary, stats: rootStats, leafStats,
      report, annotated,
      base: src.clone(),
      leafMask, rootMask, rootSkeleton,
      image_size: [w, h],
      params: p,
      calibration: calibInfo,
    };
  }

  function leafComponentCount(leafMat, minArea) {
    const l = new cv.Mat(), st = new cv.Mat(), ce = new cv.Mat();
    cv.connectedComponentsWithStats(leafMat, l, st, ce, 8, cv.CV_32S);
    let cnt = 0;
    for (let i = 1; i < st.rows; i++) {
      if (st.data32S[i * 5 + 4] >= minArea) cnt++;
    }
    l.delete(); st.delete(); ce.delete();
    return cnt;
  }

  // 主根提取：Zhang-Suen 细化 → 骨架连通域 → 最长路径（直径）视为主根，
  // 短侧根与根毛刺不进入主根长度；主根面积按主路径 3×3 带状区域统计。
  function rootMainRoot(pts, bw, bh, minLen, bridge, spur) {
    const N = bw * bh;
    const empty = { len: 0, mainPx: 0, skel: new Uint8Array(N), band: new Uint8Array(N) };
    if (!pts.length) return empty;
    const rootImg = new Uint8Array(N);
    pts.forEach(([x, y]) => { rootImg[y * bw + x] = 1; });

    // 竖向闭运算：桥接中段 ≤bridge px 的竖向断裂（细根/茎被阈值侵蚀或叶色分类切断的缺口），
    // 避免根骨架上下两段被分开后只保留下半段。
    const BRIDGE = bridge > 0 ? Math.round(bridge) : 21;
    const closed = rootImg.slice();
    for (let x = 0; x < bw; x++) {
      let last = -1;
      for (let y = 0; y < bh; y++) {
        const occ = rootImg[y * bw + x]
          || (x > 0 && rootImg[y * bw + x - 1])
          || (x < bw - 1 && rootImg[y * bw + x + 1]);
        if (occ) {
          if (last !== -1 && y - last - 1 <= BRIDGE) {
            for (let yy = last + 1; yy < y; yy++) closed[yy * bw + x] = 1;
          }
          last = y;
        }
      }
    }

    // 先 3×3 膨胀闭合 1px 缝隙，避免根骨架在中段被拉断
    const dil = closed.slice();
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        if (!closed[y * bw + x]) continue;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= bw || yy >= bh) continue;
          dil[yy * bw + xx] = 1;
        }
      }
    }

    // 邻域顺序 P2..P9（上、右上、右、右下、下、左下、左、左上）
    const nb = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];
    const skel = dil.slice();
    let changed = true;
    while (changed) {
      changed = false;
      for (let step = 0; step < 2; step++) {
        const del = [];
        for (let y = 0; y < bh; y++) {
          for (let x = 0; x < bw; x++) {
            if (!skel[y * bw + x]) continue;
            const n = new Array(8);
            for (let k = 0; k < 8; k++) {
              const xx = x + nb[k][0], yy = y + nb[k][1];
              n[k] = (xx < 0 || yy < 0 || xx >= bw || yy >= bh) ? 0 : skel[yy * bw + xx];
            }
            const B = n[0] + n[1] + n[2] + n[3] + n[4] + n[5] + n[6] + n[7];
            if (B < 2 || B > 6) continue;
            let A = 0;
            for (let k = 0; k < 8; k++) { if (n[k] === 0 && n[(k + 1) % 8] === 1) A++; }
            if (A !== 1) continue;
            const [P2, P3, P4, P5, P6, P7, P8, P9] = n;
            const cond = step === 0
              ? (P2 * P4 * P6 === 0) && (P4 * P6 * P8 === 0)
              : (P2 * P4 * P8 === 0) && (P2 * P6 * P8 === 0);
            if (cond) del.push([x, y]);
          }
        }
        if (del.length) { changed = true; del.forEach(([x, y]) => { skel[y * bw + x] = 0; }); }
      }
    }

    const neighbors = i => {
      const x = i % bw, y = (i / bw) | 0, out = [];
      for (const [dx, dy] of nb) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= bw || yy >= bh) continue;
        const j = yy * bw + xx;
        if (skel[j]) out.push(j);
      }
      return out;
    };

    // 毛刺短刺剪枝：从端点沿侧枝走到分叉点，分支长度 ≤spur 的短刺整段剔除，保留主根骨干
    function pruneSpurs() {
      if (!spur || spur <= 0) return;
      for (let round = 0; round < 5; round++) {
        const endpoints = [];
        for (let i = 0; i < N; i++) {
          if (skel[i] && neighbors(i).length === 1) endpoints.push(i);
        }
        if (!endpoints.length) break;
        const toDel = new Uint8Array(N);
        let removed = false;
        for (const ep of endpoints) {
          const chain = [ep];
          let cur = ep, prev = -1, guard = 0;
          while (guard++ < spur + 3) {
            const ns = neighbors(cur).filter(j => j !== prev);
            if (!ns.length) break;
            const nxt = ns[0];
            chain.push(nxt);
            if (neighbors(nxt).length >= 3) break; // 到达分叉点，保留该点
            prev = cur; cur = nxt;
          }
          if (chain.length - 1 <= spur) {
            for (let k = 0; k < chain.length; k++) {
              const px = chain[k];
              if (k === chain.length - 1 && neighbors(px).length >= 3) continue;
              toDel[px] = 1;
            }
            removed = true;
          }
        }
        if (!removed) break;
        for (let i = 0; i < N; i++) if (toDel[i]) skel[i] = 0;
      }
    }
    pruneSpurs();

    // 骨架连通域分组
    const compLabel = new Int32Array(N).fill(-1);
    const comps = [];
    let cc = 0;
    for (let i = 0; i < N; i++) {
      if (!skel[i] || compLabel[i] !== -1) continue;
      const q = [i]; compLabel[i] = cc; const px = [i];
      while (q.length) {
        const c = q.pop();
        for (const j of neighbors(c)) { if (compLabel[j] === -1) { compLabel[j] = cc; q.push(j); px.push(j); } }
      }
      comps.push({ px }); cc++;
    }

    // 单连通域内两次 BFS 求直径（最长骨架路径）
    const bfs = src => {
      const parent = new Int32Array(N).fill(-1); parent[src] = src;
      const dist = new Int32Array(N).fill(-1); dist[src] = 0;
      const q = [src]; let far = src;
      while (q.length) {
        const c = q.shift();
        for (const j of neighbors(c)) {
          if (parent[j] === -1) { parent[j] = c; dist[j] = dist[c] + 1; q.push(j); if (dist[j] > dist[far]) far = j; }
        }
      }
      return { far, parent };
    };
    const diamLen = pixels => {
      if (pixels.length === 1) return 1;
      const b1 = bfs(pixels[0]); const b2 = bfs(b1.far);
      let cur = b2.far, edges = 0;
      while (cur !== b1.far) { cur = b2.parent[cur]; if (cur === -1) break; edges++; }
      return edges;
    };

    comps.forEach(c => {
      let top = N, bottom = -1;
      c.px.forEach(i => { const y = (i / bw) | 0; if (y < top) top = y; if (y > bottom) bottom = y; });
      c.top = top; c.bottom = bottom; c.span = bottom - top; c.len = diamLen(c.px);
    });

    // 长度过滤：剔除过短的根毛 / 碎段；再按纵向跨度、最长路径选主根
    const minL = minLen > 0 ? minLen : 10;
    let survivors = comps.filter(c => c.len >= minL || c.px.length >= 10);
    if (!survivors.length) survivors = comps;
    survivors.sort((a, b) => (b.span - a.span) || (b.len - a.len));
    const main = survivors[0];
    const mainPxs = main.px;

    const endpoints = mainPxs.filter(i => neighbors(i).length === 1);

    // 两次 BFS 求主根最长路径
    let path = [];
    if (mainPxs.length) {
      const start = endpoints.length ? endpoints[0] : mainPxs[0];
      const b1 = bfs(start);
      const b2 = bfs(b1.far);
      let cur = b2.far;
      while (cur !== b1.far) { path.push(cur); cur = b2.parent[cur]; if (cur === -1) break; }
      path.push(b1.far);
    }

    const mainSet = new Uint8Array(N);
    for (const i of path) mainSet[i] = 1;

    let len = 0;
    for (let k = 0; k < path.length - 1; k++) {
      const a = path[k], b = path[k + 1];
      const ax = a % bw, ay = (a / bw) | 0, bx = b % bw, by = (b / bw) | 0;
      len += (Math.abs(ax - bx) === 1 && Math.abs(ay - by) === 1) ? Math.SQRT2 : 1;
    }
    if (mainPxs.length === 1) len = 1;

    // 主路径 3×3 带状区域
    const band = new Uint8Array(N);
    for (const i of path) {
      const x = i % bw, y = (i / bw) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= bw || yy >= bh) continue;
        band[yy * bw + xx] = 1;
      }
    }
    let mainPx = 0;
    for (const [x, y] of pts) { if (band[y * bw + x]) mainPx++; }

    return { len: +len.toFixed(1), mainPx, skel: mainSet, band };
  }

  function summarize(plants, p) {
    const ppm = p.px_per_mm;
    const metrics = ["root_length_px", "height_px", "leaf_area_px", "root_area_px"];
    function agg(g) {
      if (!g.length) return { count: 0 };
      const out = { count: g.length };
      metrics.forEach(m => {
        const vals = g.map(pl => pl[m]);
        out[m] = +(vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(1);
        out[m + "_std"] = +(Math.sqrt(vals.reduce((a, b) => a + b * b, 0) / vals.length - out[m] ** 2)).toFixed(1);
      });
      out.root_length_mm = +(out.root_length_px / ppm).toFixed(2);
      out.height_mm = +(out.height_px / ppm).toFixed(2);
      out.leaf_area_mm2 = +(out.leaf_area_px / ppm ** 2).toFixed(2);
      out.root_area_mm2 = +(out.root_area_px / ppm ** 2).toFixed(2);
      out.mean_leaf_count = +(g.reduce((a, b) => a + b.leaf_count, 0) / g.length).toFixed(2);
      return out;
    }
    const L = plants.filter(pl => pl.group === "L");
    const R = plants.filter(pl => pl.group === "R");
    return { L: agg(L), R: agg(R), ALL: agg(plants) };
  }

  // —— 组间统计检验（Welch t 检验，双侧）—— //
  // 样本标准差（n-1），用于 t 检验
  function sampleStats(vals) {
    const n = vals.length;
    if (n === 0) return { n: 0, mean: 0, variance: 0, std: 0 };
    const mean = vals.reduce((a, b) => a + b, 0) / n;
    const ss = vals.reduce((a, b) => a + (b - mean) ** 2, 0);
    const variance = n > 1 ? ss / (n - 1) : 0;
    return { n, mean, variance, std: Math.sqrt(variance) };
  }

  // ln Gamma(x) —— Numerical Recipes gammln
  function logGamma(x) {
    const cof = [76.18009172947146, -86.50532032941677, 24.01409824083091,
      -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
    let y = x, tmp = x + 5.5 - (x + 0.5) * Math.log(x + 5.5);
    let ser = 1.000000000190015;
    for (let j = 0; j < 6; j++) { y += 1; ser += cof[j] / y; }
    return -tmp + Math.log(2.5066282746310005 * ser);
  }

  // 正则不完全 beta 连分式 betacf
  function betaCF(a, b, x) {
    const MAXIT = 200, EPS = 3e-12, FPMIN = 1e-30;
    const qab = a + b, qap = a + 1, qam = a - 1;
    let c = 1, d = 1 - qab * x / qap;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    d = 1 / d; let h = d;
    for (let m = 1; m <= MAXIT; m++) {
      const m2 = 2 * m;
      let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
      d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
      c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
      d = 1 / d; h *= d * c;
      aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
      d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
      c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
      d = 1 / d; const del = d * c; h *= del;
      if (Math.abs(del - 1) < EPS) break;
    }
    return h;
  }

  // 正则不完全 beta I_x(a,b)
  function regBeta(a, b, x) {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    const lnb = logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x);
    const bt = Math.exp(lnb);
    if (x < (a + 1) / (a + b + 2)) return bt * betaCF(a, b, x) / a;
    return 1 - bt * betaCF(b, a, 1 - x) / b;
  }

  // 误差函数（Abramowitz & Stegun 7.1.26），用于正态近似兜底
  function erf(x) {
    const s = Math.sign(x); x = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * x);
    const y = 1 - ((((1.061405429 * t - 1.45315203) * t) + 1.42141374) * t - 0.28449674) * t * Math.exp(-x * x);
    return s * y;
  }
  function normalCDF(z) { return 0.5 * (1 + erf(z / Math.SQRT2)); }

  // Welch 独立样本 t 检验（双侧 p）
  function welchTTest(a, b) {
    const A = sampleStats(a), B = sampleStats(b);
    if (A.n < 2 || B.n < 2) return { t: null, df: null, p: null, note: "样本量不足" };
    const va = A.variance / A.n, vb = B.variance / B.n;
    const se = Math.sqrt(va + vb);
    if (se === 0) return { t: 0, df: A.n + B.n - 2, p: 1, note: "两组无差异" };
    const t = (A.mean - B.mean) / se;
    const df = (va + vb) ** 2 / ((va * va) / (A.n - 1) + (vb * vb) / (B.n - 1));
    const x = df / (df + t * t);
    let p = regBeta(df / 2, 0.5, x); // 双侧
    // 数值兜底：正则 beta 越界或非有限时，回退正态近似并钳制到 [0,1]
    if (!Number.isFinite(p) || p < 0 || p > 1) {
      p = 2 * (1 - normalCDF(Math.abs(t)));
    }
    p = Math.min(1, Math.max(0, p));
    return { t: +t.toFixed(3), df: +df.toFixed(2), p: +p.toFixed(4), note: "" };
  }

  function sigLevel(p) {
    if (p == null) return { label: "-", stars: "" };
    if (p < 0.001) return { label: "***", stars: "***" };
    if (p < 0.01) return { label: "**", stars: "**" };
    if (p < 0.05) return { label: "*", stars: "*" };
    return { label: "ns", stars: "ns" };
  }

  // 两组某指标的比较统计（用于统计图与检验标注）
  function compareStats(plants, metric, unit) {
    const lv = plants.filter(pl => pl.group === "L").map(pl => pl[metric]);
    const rv = plants.filter(pl => pl.group === "R").map(pl => pl[metric]);
    const L = sampleStats(lv), R = sampleStats(rv);
    const test = welchTTest(lv, rv);
    const sig = sigLevel(test.p);
    return {
      metric, unit: unit || "px",
      L: { values: lv, mean: +L.mean.toFixed(1), std: +L.std.toFixed(1), n: L.n },
      R: { values: rv, mean: +R.mean.toFixed(1), std: +R.std.toFixed(1), n: R.n },
      t: test.t, df: test.df, p: test.p,
      sig: sig.label, stars: sig.stars, method: "Welch t 检验（双侧）", note: test.note || "",
    };
  }

  function drawAnnotations(src, plants, p, calib) {
    const canvas = src.clone();
    const W = canvas.cols, H = canvas.rows;
    const colors = { L: [191, 212, 45, 255], R: [35, 166, 245, 255] }; // BGR + alpha：L 蓝绿 teal，R 暖橙
    const clampI = (v, lo, hi) => Math.round(Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo)));
    plants.forEach(pl => {
      const [x0, y0, bw, bh] = pl.bbox;
      const c = colors[pl.group];
      const x1 = clampI(x0, 0, W - 1), y1 = clampI(y0, 0, H - 1);
      const x2 = clampI(x0 + bw, 0, W - 1), y2 = clampI(y0 + bh, 0, H - 1);
      cv.rectangle(canvas, new cv.Point(x1, y1), new cv.Point(x2, y2), c, 2);
      cv.putText(canvas, `#${pl.id} ${pl.group}`, new cv.Point(x1, Math.max(18, y1 - 6)),
        cv.FONT_HERSHEY_SIMPLEX, 0.5, c, 1, cv.LINE_AA);
      if (p.show_measure) {
        const cx = clampI(pl.cx, 0, W - 1);
        const yt = clampI(pl.leaf_top_y, 0, H - 1);
        const yb = clampI(pl.root_tip_y, 0, H - 1);
        cv.rectangle(canvas, new cv.Point(cx, yt), new cv.Point(cx, yb), [0, 255, 0, 255], 1);
        const txt = `H ${pl.height_px.toFixed(0)}px  Root ${pl.root_length_px.toFixed(0)}px`;
        cv.putText(canvas, txt, new cv.Point(x1, clampI(y2 + 16, 18, H - 1)),
          cv.FONT_HERSHEY_SIMPLEX, 0.4, [230, 230, 230, 255], 1, cv.LINE_AA);
      }
    });
    // 叶/根横向分界线（可调）
    const sy = Math.round(H * (Math.min(100, Math.max(0, p.split_y || 55)) / 100));
    cv.rectangle(canvas, new cv.Point(0, sy), new cv.Point(W - 1, sy), [200, 0, 200, 255], 1);

    // 标定参考线（用细矩形代替 line，规避绑定兼容问题）
    if (calib && calib.p1 && calib.p2) {
      const a = calib.p1, b = calib.p2;
      cv.rectangle(canvas,
        new cv.Point(clampI(a[0], 0, W - 1), clampI(a[1], 0, H - 1)),
        new cv.Point(clampI(b[0], 0, W - 1), clampI(b[1], 0, H - 1)),
        [255, 255, 0, 255], 3);
    }
    if (calib && calib.circle) {
      const c = calib.circle;
      cv.circle(canvas, new cv.Point(clampI(c.cx, 0, W - 1), clampI(c.cy, 0, H - 1)),
        clampI(c.r, 1, Math.min(W, H) / 2), [0, 255, 255, 255], 3);
    }
    return canvas;
  }

  function generateReport(result, p, condL = "对照组", condR = "处理组") {
    const s = result.summary;
    if (s.ALL.count === 0) return "未检测到幼苗，请调整前景阈值或最小面积后重试。";
    const L = s.L, R = s.R;
    const st = result.stats;
    const lines = [];
    lines.push("【幼苗发芽观察记录】");
    lines.push(`共检测到 ${s.ALL.count} 株幼苗（${condL} ${L.count || 0} 株 / ${condR} ${R.count || 0} 株）。`);

    // 组内描述：各组主根长 均值 ± 样本标准差（不涉及组间比较）
    if (st && st.L.n > 0 && st.R.n > 0) {
      lines.push(`· 组内主根长：${condL} ${st.L.mean} ± ${st.L.std} px（n=${st.L.n}）；${condR} ${st.R.mean} ± ${st.R.std} px（n=${st.R.n}）。`);
    }

    // 组间比较：主根长与叶面积，Welch 双侧 t 检验
    let concl = "两组主根长数据不足，无法比较。";
    if (st && st.p != null) {
      const sigText = st.sig === "ns" ? "差异不显著"
        : st.sig === "*" ? "差异显著"
        : st.sig === "**" ? "差异高度显著" : "差异极显著";
      lines.push(`· 主根长组间比较：${st.method}，t=${st.t}，df=${st.df}，p=${st.p}（${st.sig}），${sigText}。`);
      if (L.root_length_px && R.root_length_px) {
        const diff = (R.root_length_px - L.root_length_px) / L.root_length_px * 100;
        const dir = diff > 0 ? "长于" : "短于";
        concl = `${condR}主根长${dir}${condL} ${Math.abs(diff).toFixed(1)}%。`;
        if (st.sig === "ns") concl += "组间主根长差异不显著。";
      }
    }
    const lt = result.leafStats;
    if (lt && lt.L.n > 0 && lt.R.n > 0 && lt.p != null) {
      const sigTextLeaf = lt.sig === "ns" ? "差异不显著"
        : lt.sig === "*" ? "差异显著"
        : lt.sig === "**" ? "差异高度显著" : "差异极显著";
      lines.push(`· 叶面积组间比较：${lt.method}，t=${lt.t}，df=${lt.df}，p=${lt.p}（${lt.sig}），${sigTextLeaf}。`);
    }
    lines.push("结论：" + concl);
    return lines.join("\n");
  }

  return { defaultParams, analyze, generateReport, summarize, compareStats, welchTTest, sigLevel };
})();

window.Analyzer = Analyzer;
