/* 前端交互：图片载入、调参、标定、渲染、导出（CSV / Excel / PNG） */
let imgEl = null;          // 已加载的 HTMLImageElement
let lastResult = null;
let lastParams = null;     // 最近一次分析参数（供实时绘制分界线等）
let activeCalib = null;    // 当前标定配置
let pickPoints = [];       // 两点标定暂存
let picking = false;
let debounceTimer = null;
const excluded = new Set(); // 被排除（不参与统计）的植株 id

// 视窗缩放平移与图层开关
const view = { zoom: 1, panX: 0, panY: 0 };
const layers = { bbox: true, leafMask: false, rootMask: false, skeleton: false, heightLine: true, label: true, maskAlpha: 60 };
let cleanCv = null, leafCv = null, rootCv = null, skelCv = null; // 原图 1:1 离屏图层（底图/叶mask/根mask/骨架）

const $ = id => document.getElementById(id);

// 纳入统计的植株（排除集合之外）
function activePlants() {
  return lastResult ? lastResult.plants.filter(p => !excluded.has(p.id)) : [];
}

// 滑杆配置：键, 标签, 类型, 最小, 最大, 步长
const SLIDERS = [
  ["gray_thresh",  "前景灰度阈值",   "int",   20, 120, 1],
  ["contrast",     "对比度",         "int",   0, 200, 5],
  ["close_kernel", "连通核尺寸",     "int",   3,  15,  2],
  ["min_area",     "最小面积",       "int",   50, 2000, 10],
  ["min_height",   "最小高度(px)",   "int",   40, 400, 10],
  ["leaf_sat_min", "茎叶饱和度下限", "int",   20, 120, 5],
  ["leaf_h_min",   "叶色相下限",     "int",   10, 30,  1],
  ["leaf_h_max",   "叶色相上限",     "int",   30, 50,  1],
  ["leaf_min_area","子叶最小面积",   "int",   5,  80,  1],
  ["min_skel_len", "骨架最短长度(px)","int",   3,  80,  1],
  ["skel_bridge",  "骨架桥接间距(px)","int",   3,  60,  1],
  ["spur_len",     "毛刺剪枝长度(px)","int",   0,  40,  1],
  ["split_y",      "叶/根分界线(%)",  "int",  10,  90,  1],
  ["split_x",      "分组分界x(-1中线)","int", -1, 2000, 10],
];

// —— OpenCV 引擎就绪 —— //
function engineReady() {
  try { const m = new cv.Mat(); m.delete(); return true; }
  catch (e) { return false; }
}
function cvReady() {
  return new Promise(resolve => {
    if (typeof cv === "undefined") { setTimeout(resolve, 100); return; }
    if (cv.ready && typeof cv.ready.then === "function") { cv.ready.then(resolve); return; }
    if (engineReady()) { resolve(); return; }
    cv.onRuntimeInitialized = () => resolve();
    const t = setInterval(() => {
      if (engineReady()) { clearInterval(t); resolve(); }
    }, 100);
    setTimeout(() => { clearInterval(t); resolve(); }, 15000);
  });
}

function buildSliders() {
  const def = Analyzer.defaultParams();
  const box = $("sliders");
  SLIDERS.forEach(([key, label, type, lo, hi, step]) => {
    const div = document.createElement("div");
    div.className = "slider";
    div.innerHTML = `
      <div class="top"><span>${label}</span><b id="val_${key}">${def[key]}</b></div>
      <input type="range" id="s_${key}" min="${lo}" max="${hi}" step="${step}" value="${def[key]}" data-key="${key}">`;
    box.appendChild(div);
    div.querySelector("input").addEventListener("input", e => {
      $("val_" + key).textContent = e.target.value;
      schedule();
    });
  });
}

function collectParams() {
  const out = {};
  SLIDERS.forEach(([key]) => { out[key] = $("s_" + key).value; });
  return out;
}

function schedule() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => { if (imgEl) runAnalyze(); }, 350);
}

// —— 图片载入 —— //
const loadFile = e => {
  const f = e.target.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => {
    const im = new Image();
    im.onload = () => { imgEl = im; runAnalyze(); };
    im.src = reader.result;
  };
  reader.readAsDataURL(f);
  e.target.value = ""; // 重置，允许重复选择同一张图
};
$("cameraBtn").onclick = () => $("fileCamera").click();
$("pickBtn").onclick = () => $("fileGallery").click();
$("fileCamera").onchange = loadFile;
$("fileGallery").onchange = loadFile;
$("analyzeBtn").onclick = () => { if (imgEl) runAnalyze(); };

function runAnalyze() {
  if (!imgEl) { $("err").textContent = "请先拍照或选择图片。"; return; }
  $("err").textContent = "";
  excluded.clear();
  const params = collectParams();
  params.cond_l = $("condL").value;
  params.cond_r = $("condR").value;
  params.calib = activeCalib;
  lastParams = params;
  try {
    lastResult = Analyzer.analyze(imgEl, params);
    cleanCv = leafCv = rootCv = skelCv = null;
    render(lastResult, true);
  } catch (e) {
    console.error(e);
    $("err").textContent = "分析失败：" + e;
  }
}

// —— 渲染 —— //
function paintMask(canvas, mask, rgb) {
  const ctx = canvas.getContext("2d");
  const w = mask.cols, h = mask.rows;
  const img = ctx.createImageData(w, h);
  for (let i = 0; i < mask.data.length; i++) {
    const o = i * 4;
    if (mask.data[i] === 255) {
      img.data[o] = rgb[0]; img.data[o + 1] = rgb[1]; img.data[o + 2] = rgb[2]; img.data[o + 3] = 140;
    } else { img.data[o + 3] = 0; }
  }
  ctx.putImageData(img, 0, 0);
}

function buildLayers(d) {
  const [w, h] = d.image_size;
  cleanCv = document.createElement("canvas"); cleanCv.width = w; cleanCv.height = h;
  leafCv = document.createElement("canvas"); leafCv.width = w; leafCv.height = h;
  rootCv = document.createElement("canvas"); rootCv.width = w; rootCv.height = h;
  skelCv = document.createElement("canvas"); skelCv.width = w; skelCv.height = h;
  // 干净底图直接从原始图片元素绘制，绕过 OpenCV 通道顺序，保证 RGB 颜色正确
  cleanCv.getContext("2d").drawImage(imgEl, 0, 0, w, h);
  paintMask(leafCv, d.leafMask, [120, 220, 90]);   // 叶 绿黄
  paintMask(rootCv, d.rootMask, [45, 212, 191]);    // 根 蓝绿 teal
  paintMask(skelCv, d.rootSkeleton, [255, 84, 84]);  // 骨架 亮红
  d.base.delete(); d.leafMask.delete(); d.rootMask.delete(); d.rootSkeleton.delete();
}

function fitView() {
  const canvas = $("preview");
  const cw = canvas.clientWidth, ch = canvas.clientHeight;
  if (!cw || !ch || !cleanCv) return;
  const iw = cleanCv.width, ih = cleanCv.height;
  view.zoom = Math.min(cw / iw, ch / ih);
  view.panX = (cw - iw * view.zoom) / 2;
  view.panY = (ch - ih * view.zoom) / 2;
}

function drawPreview() {
  const canvas = $("preview");
  const ctx = canvas.getContext("2d");
  const cw = canvas.clientWidth, ch = canvas.clientHeight;
  if (!cw || !ch || !cleanCv) return;
  if (canvas.width !== cw) { canvas.width = cw; canvas.height = ch; }
  const iw = cleanCv.width, ih = cleanCv.height;
  const lw = Math.max(1.2, 2 / view.zoom);
  const fs = Math.max(11, 13 / view.zoom);

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, cw, ch);
  ctx.translate(view.panX, view.panY);
  ctx.scale(view.zoom, view.zoom);

  ctx.drawImage(cleanCv, 0, 0, iw, ih);

  // 叶/根分界线（实时绘制，跟随缩放平移）
  if (lastParams) {
    const syPct = Math.min(100, Math.max(0, parseInt(lastParams.split_y, 10) || 55));
    const sy = Math.round(ih * syPct / 100);
    ctx.strokeStyle = "rgba(200, 0, 200, .85)";
    ctx.lineWidth = Math.max(1, 1.2 / view.zoom);
    ctx.beginPath();
    ctx.moveTo(0, sy); ctx.lineTo(iw, sy); ctx.stroke();
  }

  const maskAlpha = layers.maskAlpha / 100;
  if (layers.leafMask) { ctx.globalAlpha = maskAlpha; ctx.drawImage(leafCv, 0, 0, iw, ih); }
  if (layers.rootMask) { ctx.globalAlpha = maskAlpha; ctx.drawImage(rootCv, 0, 0, iw, ih); }
  if (layers.skeleton) { ctx.globalAlpha = maskAlpha; ctx.drawImage(skelCv, 0, 0, iw, ih); }
  ctx.globalAlpha = 1;

  lastResult.plants.forEach(p => {
    const [x, y, bw, bh] = p.bbox;
    const ex = excluded.has(p.id);
    const col = p.group === "L" ? "#2dd4bf" : "#f5a623";
    if (layers.bbox) {
      ctx.strokeStyle = ex ? "rgba(255,96,96,.9)" : col;
      ctx.lineWidth = lw;
      ctx.strokeRect(x, y, bw, bh);
    }
    if (layers.label) {
      ctx.fillStyle = ex ? "#ff6060" : col;
      ctx.font = fs + "px sans-serif";
      ctx.textAlign = "left";
      ctx.fillText(`#${p.id} ${p.group}`, x, Math.max(14, y - 6));
    }
    if (layers.heightLine) {
      ctx.strokeStyle = "#4cd97b";
      ctx.lineWidth = Math.max(1, 1.2 / view.zoom);
      ctx.beginPath();
      ctx.moveTo(p.cx, p.leaf_top_y); ctx.lineTo(p.cx, p.root_tip_y); ctx.stroke();
    }
    if (ex) {
      ctx.fillStyle = "rgba(110,120,132,.55)";
      ctx.fillRect(x, y, bw, bh);
    }
  });
}

function render(d, rebuild = false) {
  if (rebuild || !cleanCv) buildLayers(d);
  if (rebuild) fitView();
  drawPreview();

  // 标定徽章
  const cb = d.calibration;
  $("ppmText").textContent = `${cb.px_per_mm.toFixed(2)} px/mm`;
  $("calibNote").textContent = cb.method + "：" + cb.detail;

  const L = d.summary.L, R = d.summary.R;
  const nameL = $("condL").value, nameR = $("condR").value;
  const card = (g, cls, name) => `
    <div class="stat ${cls}">
      <h3>${name}（n=${g.count || 0}）</h3>
      <div class="kv"><span>平均株高</span><b>${g.height_px ?? "-"} px</b></div>
      <div class="kv"><span>平均根长</span><b>${g.root_length_px ?? "-"} px</b></div>
      <div class="kv"><span>平均叶面积</span><b>${g.leaf_area_px ?? "-"} px</b></div>
      <div class="kv"><span>平均根面积</span><b>${g.root_area_px ?? "-"} px</b></div>
      <div class="kv"><span>平均叶块数</span><b>${g.mean_leaf_count ?? "-"}</b></div>
    </div>`;
  $("summary").innerHTML = card(L, "L", nameL) + card(R, "R", nameR);

  const tb = document.querySelector("#tbl tbody");
  tb.innerHTML = "";
  d.plants.forEach(p => {
    const isEx = excluded.has(p.id);
    const tr = document.createElement("tr");
    if (isEx) tr.classList.add("excluded");
    tr.innerHTML = `
      <td><input type="checkbox" class="inc" data-id="${p.id}" ${isEx ? "" : "checked"}></td>
      <td>${p.id}</td>
      <td class="${p.group === "L" ? "tagL" : "tagR"}">${p.group}</td>
      <td>${p.height_px}</td><td>${p.root_length_px}</td>
      <td>${p.leaf_area_px}</td><td>${p.root_area_px}</td><td>${p.leaf_count}</td>`;
    tb.appendChild(tr);
  });
  tb.querySelectorAll(".inc").forEach(cb => {
    cb.addEventListener("change", e => {
      const id = +e.target.dataset.id;
      if (e.target.checked) excluded.delete(id); else excluded.add(id);
      refreshAfterExclusion();
    });
  });

  $("report").textContent = d.report;
  drawRootChart(d);
  drawLeafChart(d);
}

// 排除/恢复后基于纳入植株重算汇总、检验与报告
function refreshAfterExclusion() {
  if (!lastResult) return;
  const filtered = activePlants();
  const p = lastResult.params;
  lastResult.summary = Analyzer.summarize(filtered, p);
  lastResult.stats = Analyzer.compareStats(filtered, "root_length_px", "px");
  lastResult.leafStats = Analyzer.compareStats(filtered, "leaf_area_px", "px");
  lastResult.report = Analyzer.generateReport(
    { summary: lastResult.summary, stats: lastResult.stats }, p,
    $("condL").value, $("condR").value
  );
  render(lastResult);
}

// —— 根长组间统计图（Canvas 手绘）—— //
function drawRootChart(d) {
  const cv = $("rootChart");
  const ctx = cv.getContext("2d");
  const s = d.stats;
  const W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  const nameL = $("condL").value, nameR = $("condR").value;

  if (!s || (s.L.n === 0 && s.R.n === 0)) {
    ctx.fillStyle = "#9db2bf"; ctx.font = "13px sans-serif"; ctx.textAlign = "center";
    ctx.fillText("暂无两组根长数据", W / 2, H / 2);
    return;
  }

  const padL = 66, padR = 24, padT = 58, padB = 58;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const baseY = padT + plotH;
  const yMax = Math.max(s.L.mean + s.L.std, s.R.mean + s.R.std, 1) * 1.18;
  const yToPx = v => baseY - v / yMax * plotH;

  // 坐标轴
  ctx.strokeStyle = "#2c3945"; ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padL, padT); ctx.lineTo(padL, baseY); ctx.lineTo(W - padR, baseY);
  ctx.stroke();

  // Y 轴刻度
  ctx.fillStyle = "#9db2bf"; ctx.font = "11px sans-serif"; ctx.textAlign = "right";
  for (let k = 0; k <= 2; k++) {
    const v = yMax * k / 2, y = yToPx(v);
    ctx.beginPath(); ctx.moveTo(padL - 4, y); ctx.lineTo(padL, y); ctx.stroke();
    ctx.fillText(v.toFixed(0), padL - 8, y + 4);
  }
  // Y 轴标题（纵向）
  ctx.save();
  ctx.translate(16, padT + plotH / 2); ctx.rotate(-Math.PI / 2);
  ctx.textAlign = "center"; ctx.fillStyle = "#9db2bf"; ctx.font = "12px sans-serif";
  ctx.fillText("主根长 (px)", 0, 0);
  ctx.restore();

  const groups = [
    { g: s.L, name: nameL, color: "#14b8a6", cx: padL + plotW * 0.28 },
    { g: s.R, name: nameR, color: "#f5a623", cx: padL + plotW * 0.72 },
  ];
  const barW = 84;

  groups.forEach(gr => {
    const m = gr.g.mean, sd = gr.g.std;
    const yTop = yToPx(m);
    // 柱体
    ctx.globalAlpha = 0.85;
    ctx.fillStyle = gr.color;
    ctx.fillRect(gr.cx - barW / 2, yTop, barW, baseY - yTop);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = gr.color;
    ctx.strokeRect(gr.cx - barW / 2, yTop, barW, baseY - yTop);
    // 误差棒
    const yHi = yToPx(m + sd), yLo = yToPx(Math.max(0, m - sd));
    ctx.strokeStyle = "#e8eef2"; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(gr.cx, yHi); ctx.lineTo(gr.cx, yLo); ctx.stroke();
    const cap = 11;
    ctx.beginPath(); ctx.moveTo(gr.cx - cap, yHi); ctx.lineTo(gr.cx + cap, yHi); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(gr.cx - cap, yLo); ctx.lineTo(gr.cx + cap, yLo); ctx.stroke();
    // 原始散点（确定性 jitter）
    gr.g.values.forEach((v, i) => {
      const off = ((i * 37) % 21 - 10) * 1.7;
      ctx.fillStyle = "rgba(255,255,255,.85)";
      ctx.beginPath(); ctx.arc(gr.cx + off, yToPx(v), 4.5, 0, Math.PI * 2); ctx.fill();
    });
    // 柱顶均值 ± SD
    ctx.fillStyle = "#e8eef2"; ctx.textAlign = "center"; ctx.font = "12px sans-serif";
    ctx.fillText(`${m} ± ${sd}`, gr.cx, yHi - 10);
    // 柱下组名与样本量
    ctx.fillStyle = "#9db2bf"; ctx.font = "12px sans-serif";
    ctx.fillText(`${gr.name} (n=${gr.g.n})`, gr.cx, baseY + 22);
  });

  // 显著性横线与标注
  const topY = padT + 6;
  const x1 = groups[0].cx, x2 = groups[1].cx;
  ctx.strokeStyle = "#e8eef2"; ctx.lineWidth = 1.2;
  ctx.beginPath(); ctx.moveTo(x1, topY); ctx.lineTo(x2, topY); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(x1, topY); ctx.lineTo(x1, topY + 6); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(x2, topY); ctx.lineTo(x2, topY + 6); ctx.stroke();
  ctx.fillStyle = "#e8eef2"; ctx.textAlign = "center"; ctx.font = "bold 14px sans-serif";
  const pTxt = s.p == null ? "" : `p=${s.p}`;
  ctx.fillText(`${s.sig}${pTxt ? "  " + pTxt : ""}`, (x1 + x2) / 2, topY - 8);
}

// —— 叶面积组间统计图（Canvas 手绘，均值±SD、散点 + Welch t 检验标注）—— //
function drawLeafChart(d) {
  const cv = $("leafChart");
  if (!cv) return;
  const ctx = cv.getContext("2d");
  const W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  const nameL = $("condL").value, nameR = $("condR").value;
  const s = d.leafStats;

  if (!s || (s.L.n === 0 && s.R.n === 0)) {
    ctx.fillStyle = "#9db2bf"; ctx.font = "13px sans-serif"; ctx.textAlign = "center";
    ctx.fillText("暂无两组叶面积数据", W / 2, H / 2);
    return;
  }

  const padL = 66, padR = 24, padT = 40, padB = 52;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const baseY = padT + plotH;
  const yMax = Math.max(s.L.mean + s.L.std, s.R.mean + s.R.std, 1) * 1.18;
  const yToPx = v => baseY - v / yMax * plotH;

  ctx.strokeStyle = "#2c3945"; ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padL, padT); ctx.lineTo(padL, baseY); ctx.lineTo(W - padR, baseY);
  ctx.stroke();

  ctx.fillStyle = "#9db2bf"; ctx.font = "11px sans-serif"; ctx.textAlign = "right";
  for (let k = 0; k <= 2; k++) {
    const v = yMax * k / 2, y = yToPx(v);
    ctx.beginPath(); ctx.moveTo(padL - 4, y); ctx.lineTo(padL, y); ctx.stroke();
    ctx.fillText(v.toFixed(0), padL - 8, y + 4);
  }
  ctx.save();
  ctx.translate(16, padT + plotH / 2); ctx.rotate(-Math.PI / 2);
  ctx.textAlign = "center"; ctx.fillStyle = "#9db2bf"; ctx.font = "12px sans-serif";
  ctx.fillText("叶面积 (px)", 0, 0);
  ctx.restore();

  const groups = [
    { g: s.L, name: nameL, color: "#14b8a6", cx: padL + plotW * 0.28 },
    { g: s.R, name: nameR, color: "#f5a623", cx: padL + plotW * 0.72 },
  ];
  const barW = 84;

  groups.forEach(gr => {
    const m = gr.g.mean, sd = gr.g.std;
    const yTop = yToPx(m);
    ctx.globalAlpha = 0.85;
    ctx.fillStyle = gr.color;
    ctx.fillRect(gr.cx - barW / 2, yTop, barW, baseY - yTop);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = gr.color;
    ctx.strokeRect(gr.cx - barW / 2, yTop, barW, baseY - yTop);
    const yHi = yToPx(m + sd), yLo = yToPx(Math.max(0, m - sd));
    ctx.strokeStyle = "#e8eef2"; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(gr.cx, yHi); ctx.lineTo(gr.cx, yLo); ctx.stroke();
    const cap = 11;
    ctx.beginPath(); ctx.moveTo(gr.cx - cap, yHi); ctx.lineTo(gr.cx + cap, yHi); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(gr.cx - cap, yLo); ctx.lineTo(gr.cx + cap, yLo); ctx.stroke();
    gr.g.values.forEach((v, i) => {
      const off = ((i * 37) % 21 - 10) * 1.7;
      ctx.fillStyle = "rgba(255,255,255,.85)";
      ctx.beginPath(); ctx.arc(gr.cx + off, yToPx(v), 4.5, 0, Math.PI * 2); ctx.fill();
    });
    ctx.fillStyle = "#e8eef2"; ctx.textAlign = "center"; ctx.font = "12px sans-serif";
    ctx.fillText(`${m} ± ${sd}`, gr.cx, yHi - 10);
    ctx.fillStyle = "#9db2bf"; ctx.font = "12px sans-serif";
    ctx.fillText(`${gr.name} (n=${gr.g.n})`, gr.cx, baseY + 22);
  });

  // 显著性横线与标注（Welch 双侧 t 检验）
  const topY = padT + 6;
  const x1 = groups[0].cx, x2 = groups[1].cx;
  ctx.strokeStyle = "#e8eef2"; ctx.lineWidth = 1.2;
  ctx.beginPath(); ctx.moveTo(x1, topY); ctx.lineTo(x2, topY); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(x1, topY); ctx.lineTo(x1, topY + 6); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(x2, topY); ctx.lineTo(x2, topY + 6); ctx.stroke();
  ctx.fillStyle = "#e8eef2"; ctx.textAlign = "center"; ctx.font = "bold 14px sans-serif";
  const pTxt = s.p == null ? "" : `p=${s.p}`;
  ctx.fillText(`${s.sig}${pTxt ? "  " + pTxt : ""}`, (x1 + x2) / 2, topY - 8);
}

// —— 两点标定 —— //
$("pickTwoBtn").onclick = () => {
  if (!imgEl) { $("err").textContent = "请先上传图片。"; return; }
  picking = true; pickPoints = [];
  $("stage").classList.add("pick");
  $("calibNote").textContent = "依次在图上点击参考线的两个端点。";
};

$("stage").onclick = e => {
  if (!picking || !imgEl) return;
  if (dragMoved) { dragMoved = false; return; }
  const canvas = $("preview");
  const rect = canvas.getBoundingClientRect();
  const mx = e.clientX - rect.left, my = e.clientY - rect.top;
  const x = Math.round((mx - view.panX) / view.zoom);
  const y = Math.round((my - view.panY) / view.zoom);
  pickPoints.push([x, y]);
  if (pickPoints.length === 2) {
    picking = false;
    $("stage").classList.remove("pick");
    $("calibNote").textContent = `已取两点 (${pickPoints[0]}) (${pickPoints[1]})，填入实际长度后应用。`;
  }
};

$("applyTwoBtn").onclick = () => {
  const real = parseFloat($("realMm").value);
  if (pickPoints.length !== 2 || !real || real <= 0) {
    $("err").textContent = "请先在图上取两点，并填写有效实际长度(mm)。"; return;
  }
  activeCalib = { mode: "points", p1: pickPoints[0], p2: pickPoints[1], real_mm: real };
  runAnalyze();
};

$("coinBtn").onclick = () => {
  const dia = parseFloat($("coinDia").value) || 25;
  activeCalib = { mode: "circle", circle_diameter_mm: dia };
  runAnalyze();
};

$("resetCalibBtn").onclick = () => {
  activeCalib = null; pickPoints = [];
  runAnalyze();
};

$("restoreBtn").onclick = () => {
  excluded.clear();
  refreshAfterExclusion();
};

// —— 导出 —— //
$("dlImg").onclick = () => {
  if (!lastResult) return;
  const a = document.createElement("a");
  a.href = $("preview").toDataURL("image/png");
  a.download = "annotated.png"; a.click();
};

$("dlCsv").onclick = () => {
  if (!lastResult) return;
  const head = ["id", "group", "height_px", "root_length_px", "leaf_area_px", "root_area_px", "leaf_count"];
  const rows = activePlants().map(p => head.map(h => p[h]).join(","));
  const csv = "﻿" + head.join(",") + "\n" + rows.join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = "seedling_data.csv"; a.click();
};

$("dlXlsx").onclick = () => {
  if (!lastResult) return;
  exportXlsx(lastResult);
};

$("dlChart").onclick = () => {
  if (!lastResult) return;
  const r = $("rootChart"), l = $("leafChart");
  const out = document.createElement("canvas");
  out.width = r.width;
  out.height = r.height + (l ? l.height + 14 : 0);
  const c = out.getContext("2d");
  c.fillStyle = "#0d1a18"; c.fillRect(0, 0, out.width, out.height);
  c.drawImage(r, 0, 0);
  if (l) c.drawImage(l, 0, r.height + 14);
  const a = document.createElement("a");
  a.href = out.toDataURL("image/png");
  a.download = "comparison_charts.png";
  a.click();
};

function exportXlsx(d) {
  const nameL = $("condL").value, nameR = $("condR").value;
  const wb = XLSX.utils.book_new();

  // Sheet1 单株明细（px + mm 双单位）
  const head1 = ["编号", "组别", "株高(px)", "株高(mm)", "根长(px)", "根长(mm)",
    "叶面积(px)", "叶面积(mm²)", "根面积(px)", "根面积(mm²)", "叶块数"];
  const rows1 = activePlants().map(p => [
    p.id, p.group === "L" ? nameL : nameR,
    p.height_px, p.height_mm, p.root_length_px, p.root_length_mm,
    p.leaf_area_px, p.leaf_area_mm2, p.root_area_px, p.root_area_mm2, p.leaf_count,
  ]);
  const ws1 = XLSX.utils.aoa_to_sheet([head1, ...rows1]);
  ws1["!cols"] = [{ wch: 6 }, { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 10 },
    { wch: 10 }, { wch: 11 }, { wch: 11 }, { wch: 11 }, { wch: 11 }, { wch: 8 }];
  XLSX.utils.book_append_sheet(wb, ws1, "单株明细");

  // Sheet2 分组汇总（组间比较仅主根长；其余指标见单株明细）
  const L = d.summary.L, R = d.summary.R;
  const metricRows = [
    ["指标", `${nameL}均值`, `${nameL}标准差`, `${nameR}均值`, `${nameR}标准差`, `${nameR}/${nameL}`],
    ["主根长(px)", L.root_length_px, L.root_length_px_std, R.root_length_px, R.root_length_px_std, pct(R.root_length_px, L.root_length_px)],
  ];
  // 主根长组间显著性检验（Welch t 检验，双侧）
  const st = d.stats;
  metricRows.push([]);
  metricRows.push(["主根长组间检验", st.method]);
  metricRows.push(["t 值", st.t, "自由度 df", st.df]);
  metricRows.push(["p 值", st.p, "显著性", st.sig]);
  const ws2 = XLSX.utils.aoa_to_sheet(metricRows);
  ws2["!cols"] = [{ wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }];
  XLSX.utils.book_append_sheet(wb, ws2, "分组汇总");

  // Sheet3 报告与标定信息
  const cb = d.calibration;
  const info = [
    ["项目", "内容"],
    ["观察报告", d.report],
    ["标定方式", cb.method],
    ["标定说明", cb.detail],
    ["比例尺(px/mm)", cb.px_per_mm],
    ["图片尺寸(px)", `${d.image_size[0]} × ${d.image_size[1]}`],
    ["检测株数", d.summary.ALL.count],
  ];
  const ws3 = XLSX.utils.aoa_to_sheet(info);
  ws3["!cols"] = [{ wch: 16 }, { wch: 60 }];
  XLSX.utils.book_append_sheet(wb, ws3, "报告与标定");

  XLSX.writeFile(wb, "seedling_analysis.xlsx");
}

function pct(b, a) {
  if (!a) return "-";
  return ((b - a) / a * 100).toFixed(1) + "%";
}

// —— 视窗缩放 / 平移 / 图层开关 —— //
let drag = null, dragMoved = false;

function zoomAt(mx, my, factor) {
  if (!cleanCv) return;
  const nz = Math.min(8, Math.max(0.2, view.zoom * factor));
  const ox = (mx - view.panX) / view.zoom, oy = (my - view.panY) / view.zoom;
  view.zoom = nz;
  view.panX = mx - ox * nz;
  view.panY = my - oy * nz;
  drawPreview();
}

function bindViewControls() {
  const canvas = $("preview");

  canvas.addEventListener("wheel", e => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    zoomAt(e.clientX - rect.left, e.clientY - rect.top, e.deltaY < 0 ? 1.15 : 1 / 1.15);
  }, { passive: false });

  canvas.addEventListener("mousedown", e => {
    drag = { x: e.clientX, y: e.clientY, px: view.panX, py: view.panY };
    dragMoved = false;
  });
  window.addEventListener("mousemove", e => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) dragMoved = true;
    view.panX = drag.px + dx;
    view.panY = drag.py + dy;
    drawPreview();
  });
  window.addEventListener("mouseup", () => { drag = null; });

  let pinch = null;
  canvas.addEventListener("touchstart", e => {
    if (e.touches.length === 2) {
      const a = e.touches[0], b = e.touches[1];
      pinch = {
        d0: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
        mx: (a.clientX + b.clientX) / 2, my: (a.clientY + b.clientY) / 2,
        panX: view.panX, panY: view.panY, zoom: view.zoom,
      };
      drag = null;
    } else if (e.touches.length === 1) {
      const t = e.touches[0];
      drag = { x: t.clientX, y: t.clientY, px: view.panX, py: view.panY };
      dragMoved = false;
    }
  }, { passive: true });
  canvas.addEventListener("touchmove", e => {
    if (pinch && e.touches.length === 2) {
      e.preventDefault();
      dragMoved = true;
      const a = e.touches[0], b = e.touches[1];
      const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      const mx = (a.clientX + b.clientX) / 2, my = (a.clientY + b.clientY) / 2;
      const nz = Math.min(8, Math.max(0.2, pinch.zoom * d / pinch.d0));
      const ox = (pinch.mx - pinch.panX) / pinch.zoom, oy = (pinch.my - pinch.panY) / pinch.zoom;
      view.zoom = nz;
      view.panX = mx - ox * nz;
      view.panY = my - oy * nz;
      drawPreview();
    } else if (drag && e.touches.length === 1) {
      e.preventDefault();
      const t = e.touches[0];
      if (Math.abs(t.clientX - drag.x) + Math.abs(t.clientY - drag.y) > 3) dragMoved = true;
      view.panX = drag.px + (t.clientX - drag.x);
      view.panY = drag.py + (t.clientY - drag.y);
      drawPreview();
    }
  }, { passive: false });
  canvas.addEventListener("touchend", e => {
    if (e.touches.length < 2) pinch = null;
    if (e.touches.length === 0) drag = null;
  });

  $("zoomIn").onclick = () => {
    const r = canvas.getBoundingClientRect();
    zoomAt(r.width / 2, r.height / 2, 1.25);
  };
  $("zoomOut").onclick = () => {
    const r = canvas.getBoundingClientRect();
    zoomAt(r.width / 2, r.height / 2, 1 / 1.25);
  };
  $("zoomFit").onclick = () => { fitView(); drawPreview(); };

  const bind = (id, key) => {
    $(id).addEventListener("change", e => { layers[key] = e.target.checked; drawPreview(); });
  };
  bind("layerBBox", "bbox");
  bind("layerLeaf", "leafMask");
  bind("layerRoot", "rootMask");
  bind("layerSkeleton", "skeleton");
  bind("layerLine", "heightLine");
  bind("layerLabel", "label");

  $("maskAlpha").addEventListener("input", e => {
    layers.maskAlpha = +e.target.value;
    drawPreview();
  });

  // 图层面板折叠：窄屏默认收起，点按钮展开抽屉
  const panel = $("layerPanel"), toggle = $("panelToggle");
  if (window.matchMedia("(max-width:600px)").matches) panel.classList.add("collapsed");
  toggle.onclick = () => panel.classList.toggle("collapsed");

  // 主图折叠：收起图像区，给下方统计/明细留出空间
  const stagePanel = $("imagePanel"), stageTog = $("stageToggle");
  stageTog.onclick = () => {
    const c = stagePanel.classList.toggle("collapsed");
    $("stageToggleLabel").textContent = c ? "展开主图" : "折叠主图";
    if (!c) setTimeout(fitView, 0);
  };
}

// —— 启动 —— //
(async function init() {
  buildSliders();
  bindViewControls();
  await cvReady();
  window.cv = cv; // 暴露到全局，便于调试与外部调用
  $("loading").style.display = "none";
})();
