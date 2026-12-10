/* 前端交互：图片载入、调参、标定、渲染、导出（CSV / Excel / PNG） */
let imgEl = null;          // 已加载的 HTMLImageElement
let lastResult = null;
let activeCalib = null;    // 当前标定配置
let pickPoints = [];       // 两点标定暂存
let picking = false;
let debounceTimer = null;
const excluded = new Set(); // 被排除（不参与统计）的植株 id

const $ = id => document.getElementById(id);

// 纳入统计的植株（排除集合之外）
function activePlants() {
  return lastResult ? lastResult.plants.filter(p => !excluded.has(p.id)) : [];
}

// 滑杆配置：键, 标签, 类型, 最小, 最大, 步长
const SLIDERS = [
  ["gray_thresh",  "前景灰度阈值",   "int",   20, 120, 1],
  ["close_kernel", "连通核尺寸",     "int",   3,  15,  2],
  ["min_area",     "最小面积",       "int",   50, 2000, 10],
  ["min_height",   "最小高度(px)",   "int",   40, 400, 10],
  ["leaf_sat_min", "茎叶饱和度下限", "int",   20, 120, 5],
  ["leaf_h_min",   "叶色相下限",     "int",   10, 30,  1],
  ["leaf_h_max",   "叶色相上限",     "int",   30, 50,  1],
  ["leaf_min_area","子叶最小面积",   "int",   5,  80,  1],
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
$("pickBtn").onclick = () => $("file").click();
$("file").onchange = e => {
  const f = e.target.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => {
    const im = new Image();
    im.onload = () => { imgEl = im; runAnalyze(); };
    im.src = reader.result;
  };
  reader.readAsDataURL(f);
};
$("analyzeBtn").onclick = () => { if (imgEl) runAnalyze(); };

function runAnalyze() {
  if (!imgEl) { $("err").textContent = "请先拍照或选择图片。"; return; }
  $("err").textContent = "";
  excluded.clear();
  const params = collectParams();
  params.cond_l = $("condL").value;
  params.cond_r = $("condR").value;
  params.calib = activeCalib;
  try {
    lastResult = Analyzer.analyze(imgEl, params);
    render(lastResult);
  } catch (e) {
    console.error(e);
    $("err").textContent = "分析失败：" + e;
  }
}

// —— 渲染 —— //
function render(d) {
  const canvas = $("preview");
  canvas.width = d.image_size[0];
  canvas.height = d.image_size[1];
  cv.imshow(canvas, d.annotated);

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

  // 图上把排除株淡化并加红框
  const ctx = $("preview").getContext("2d");
  d.plants.forEach(p => {
    if (!excluded.has(p.id)) return;
    const [x, y, bw, bh] = p.bbox;
    ctx.fillStyle = "rgba(110,120,132,.55)";
    ctx.fillRect(x, y, bw, bh);
    ctx.strokeStyle = "rgba(255,96,96,.9)"; ctx.lineWidth = 1;
    ctx.strokeRect(x, y, bw, bh);
  });

  $("report").textContent = d.report;
  drawRootChart(d);
}

// 排除/恢复后基于纳入植株重算汇总、检验与报告
function refreshAfterExclusion() {
  if (!lastResult) return;
  const filtered = activePlants();
  const p = lastResult.params;
  lastResult.summary = Analyzer.summarize(filtered, p);
  lastResult.stats = Analyzer.compareStats(filtered, "root_length_px", "px");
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
    { g: s.L, name: nameL, color: "#3fa9f5", cx: padL + plotW * 0.28 },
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

// —— 两点标定 —— //
$("pickTwoBtn").onclick = () => {
  if (!imgEl) { $("err").textContent = "请先上传图片。"; return; }
  picking = true; pickPoints = [];
  $("stage").classList.add("pick");
  $("calibNote").textContent = "依次在图上点击参考线的两个端点。";
};

$("stage").onclick = e => {
  if (!picking || !imgEl) return;
  const canvas = $("preview");
  const rect = canvas.getBoundingClientRect();
  const x = Math.round((e.clientX - rect.left) * canvas.width / rect.width);
  const y = Math.round((e.clientY - rect.top) * canvas.height / rect.height);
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
  const a = document.createElement("a");
  a.href = $("rootChart").toDataURL("image/png");
  a.download = "root_length_comparison.png";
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

  // Sheet2 分组汇总
  const L = d.summary.L, R = d.summary.R;
  const metricRows = [
    ["指标", `${nameL}均值`, `${nameL}标准差`, `${nameR}均值`, `${nameR}标准差`, `${nameR}/${nameL}`],
    ["株高(px)", L.height_px, L.height_px_std, R.height_px, R.height_px_std, pct(R.height_px, L.height_px)],
    ["根长(px)", L.root_length_px, L.root_length_px_std, R.root_length_px, R.root_length_px_std, pct(R.root_length_px, L.root_length_px)],
    ["叶面积(px)", L.leaf_area_px, L.leaf_area_px_std, R.leaf_area_px, R.leaf_area_px_std, pct(R.leaf_area_px, L.leaf_area_px)],
    ["根面积(px)", L.root_area_px, L.root_area_px_std, R.root_area_px, R.root_area_px_std, pct(R.root_area_px, L.root_area_px)],
    ["平均叶块数", L.mean_leaf_count, "-", R.mean_leaf_count, "-", "-"],
  ];
  // 根长组间显著性检验
  const st = d.stats;
  metricRows.push([]);
  metricRows.push(["根长组间检验", st.method]);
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

// —— 启动 —— //
(async function init() {
  buildSliders();
  await cvReady();
  $("loading").style.display = "none";
})();
