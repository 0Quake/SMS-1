var acc = null;
var acc_d = null;
var vel_d = {};

//
//   初期化・イベント登録
//

//UI操作（RTC同期・タブ切替）のイベント登録
function initIndex() {
  document.getElementById("rtc_sync").addEventListener("click", function () {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return alert("センサーに接続されていません。");
    }
    var d = new Date();
    var YYYYMMDDhhmmss = [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()]
      .map(n => String(n).padStart(2, '0')).join('');
    socket.send(`CALIBTIME${YYYYMMDDhhmmss}`);
    setTimeout(function () {
      alert("時刻を同期しました。");
    }, 300);
  });

  document.getElementsByName("tab").forEach(function (el) {
    el.addEventListener("change", function () {
      document.getElementById("graph_wrap").style.display = this.value === "pref" ? "none" : "block";
      document.getElementById("pref_wrap").style.display = this.value === "pref" ? "block" : "none";
    });
  });
}
initIndex();

//
//   画面描画・代表値更新
//

//受信バッファから3軸加速度・DC除去・速度波形を再構成し描画・代表値を更新
function update_view() {
  acc = null;
  if (packBuff.length > 0) {
    acc = { x: [], y: [], z: [], r: [] };
    packBuff.forEach(function (packet) {
      var data = getDecodedPacket(packet);
      if (!data) return;
      acc.x.push(...data.x);
      acc.y.push(...data.y);
      acc.z.push(...data.z);

      for (let i = 0; i < data.x.length; i++) {
        acc.r.push(Math.hypot(data.x[i], data.y[i], data.z[i]));
      }
    });
    acc.x = acc.x.slice(-sample_num);
    acc.y = acc.y.slice(-sample_num);
    acc.z = acc.z.slice(-sample_num);
    acc.r = acc.r.slice(-sample_num);
  }

  //各軸&合成 加速度DC除去
  acc_d = null;
  if (acc) {
    acc_d = {
      x: DCRemoval(acc.x),
      y: DCRemoval(acc.y),
      z: DCRemoval(acc.z),
      r: []
    };
    for (let i = 0; i < acc.x.length; i++) {
      acc_d.r.push(Math.hypot(acc_d.x[i], acc_d.y[i], acc_d.z[i]));
    }
  }

  //各軸&合成 速度の計算（前後1秒の過渡応答を除いてDC除去）
  if (acc_d) {
    vel_d = {
      x: DCRemoval(acc2vel(acc_d.x), sampling_freq),
      y: DCRemoval(acc2vel(acc_d.y), sampling_freq),
      z: DCRemoval(acc2vel(acc_d.z), sampling_freq),
      r: []
    };
    for (let i = 0; i < vel_d.x.length; i++) {
      vel_d.r.push(Math.hypot(vel_d.x[i], vel_d.y[i], vel_d.z[i]));
    }
  } else {
    vel_d = null;
  }


  //各種グラフ描画
  var lastPktLen = packBuff.at(-1)?.length ?? 0;
  graph_source = (acc && last_repDate) ? {
    acc,
    acc_d,
    vel_d,
    startDate: Number(last_repDate) + ((lastPktLen - sample_num) / sampling_freq * 1000),
    len: sample_num,
    cacheKey: uidCounter,
    isRealtime: true
  } : null;
  draw_graphs();

  if (last_recDate) {
    update_representative_value();
  }

  update_level_meter();
}

var smoothScroll_timeout;
var smoothScroll_enabled = false;
function smoothScroll_anm() {
  if (smoothScroll_enabled) {
    if (last_recDate) smoothScroll_offset = Math.floor(sampling_freq * (Date.now() - last_recDate) / 1000);
    else smoothScroll_offset = 0
    draw_graphs();
  }

  if (smoothScroll_timeout) clearTimeout(smoothScroll_timeout);
  smoothScroll_timeout = setTimeout(function () {
    requestAnimationFrame(smoothScroll_anm)
  }, smoothScroll_enabled ?
    (xzoomfactor < 0.4 ? 33 : 80) :
    500)
}

window.addEventListener("load", function () {
  smoothScroll_anm();
});
document.getElementById("graph_smoothScroll")?.addEventListener('change', (e) => {
  smoothScroll_enabled = document.getElementById("graph_smoothScroll").checked;
  if (!smoothScroll_enabled) smoothScroll_offset = 0;
  draw_graphs();
});

//最新加速度から傾斜角を算出し水平器バブルの位置と角度表示を更新
function update_level_meter() {
  if (acc && acc.x.length > 0) {
    var gauge_max = 5;//deg
    var xx = Math.asin(clip(acc.x.at(-1) / GRAVITY_GAL, -1, 1)) * 180 / Math.PI;
    var yy = -Math.asin(clip(acc.y.at(-1) / GRAVITY_GAL, -1, 1)) * 180 / Math.PI;
    var rr = Math.hypot(xx, yy);
    if (rr > gauge_max) {
      xx = xx / rr * gauge_max;
      yy = yy / rr * gauge_max;
    }
    document.getElementById("bubble").style.left = clip(xx / gauge_max, -1, 1) * 50 + 50 + "%";
    document.getElementById("bubble").style.top = clip(yy / gauge_max, -1, 1) * 50 + 50 + "%";
    document.getElementById("show_katamuki").textContent = rr.toFixed(2);
  }
}

//震度・PGA・PGV・MMI・CWA震度などサマリーカードの代表値を更新（300ms間引き）
var update_representative_value = throttle(function () {
  if (!acc_d || !vel_d || !vel_d.r) return;
  //JMA震度計算
  var Int = calc_shindo();
  document.getElementById("d_obsint").textContent = `(${Number.isFinite(Int) ? Int.toFixed(1) : "-.-"})`;

  //物理指標計算
  var acc10 = acc_d.r.slice(-sampling_freq * 10);
  var pga10 = arrayMax(acc10);
  document.getElementById("d_pga10").textContent = pga10.toFixed(1);
  var vel_valid = vel_d.r.slice(sampling_freq, -sampling_freq);
  var vel10 = vel_valid.slice(-sampling_freq * 10);
  var pgv10 = arrayMax(vel10);
  document.getElementById("d_pgv10").textContent = pgv10.toFixed(1);

  var pga60 = arrayMax(acc_d.r);
  document.getElementById("d_pga60").textContent = pga60.toFixed(1);
  var pgv60 = arrayMax(vel_valid);
  document.getElementById("d_pgv60").textContent = pgv60.toFixed(1);

  update_mmi_card();

  //台湾震度計算
  var twInt = calcTWInt();
  document.getElementById("d_twInt_val").textContent = twInt;
  document.getElementById("d_twInt").style.background = shindoColor[twInt].background;
  document.getElementById("d_twInt").style.color = shindoColor[twInt].color;

  //JMA震度階級計算
  var kaikyu = shindo_kaikyu(Int);
  var shindoEl = document.getElementById("shindo");
  var obsStr = Number.isFinite(Int) ? `（計測震度 ${Int.toFixed(1)}）` : "";
  document.getElementById("shindo_val").textContent = kaikyu;
  shindoEl.setAttribute("aria-label", `現在の震度 ${shindoLabel[kaikyu] || kaikyu}${obsStr}`);
  shindoEl.style.background = shindoColor[kaikyu].background;
  shindoEl.style.color = shindoColor[kaikyu].color;


  //SI値計算
  document.getElementById("d_si").textContent = calcSI(acc_d.x, acc_d.y).toFixed(2);

  //長周期地震動階級計算
  var lpgm = calclpgm(acc_d.x, acc_d.y);
  var lpgmC = lpgmColor[String(lpgm)];

  document.getElementById("d_lpgm_val").textContent = lpgm.toFixed(0);
  document.getElementById("d_lpgm").style.background = lpgmC.background;
  document.getElementById("d_lpgm").style.color = lpgmC.color;



  current_int = Int;

}, 300);

//水平2軸の最大加速度(PGA)・最大速度(PGV)からWorden et al. (2012)のGMICE＋逆分散加重で推定MMIとカード配色を更新
function update_mmi_card() {
  var mmi_table = [null, "Ⅰ", "Ⅱ", "Ⅲ", "Ⅳ", "Ⅴ", "Ⅵ", "Ⅶ", "Ⅷ", "Ⅸ", "Ⅹ", "Ⅺ", "Ⅻ"];
  var mmi_color = [null, ["rgb(80, 81, 83)", "rgb(194, 195, 197)",], ["rgb(157, 175, 194)", "rgb(61, 64, 89)",], ["rgb(89, 123, 171)", "rgb(0, 1, 6)",], ["rgb(69, 72, 130)", "rgb(216, 217, 235)",], ["rgb(217, 215, 98)", "rgb(67, 67, 71)",], ["rgb(224, 157, 0)", "rgb(38, 38, 38)",], ["rgb(232, 93, 19)", "rgb(0, 0, 0)",], ["rgb(194, 26, 0)", "rgb(255, 255, 255)",], ["rgb(128, 0, 21)", "rgb(255, 255, 255)",], ["rgb(165, 0, 194)", "rgb(255, 255, 255)",], ["rgb(165, 0, 194)", "rgb(255, 255, 255)",], ["rgb(165, 0, 194)", "rgb(255, 255, 255)",],];

  var pga60_h = 0;
  for (let i = 0; i < acc_d.x.length; i++) {
    var ax = Math.abs(acc_d.x[i]);
    var ay = Math.abs(acc_d.y[i]);
    if (ax > pga60_h) pga60_h = ax;
    if (ay > pga60_h) pga60_h = ay;
  }

  var pgv60_h = 0;
  for (let i = sampling_freq; i < vel_d.x.length - sampling_freq; i++) {
    var vx = Math.abs(vel_d.x[i]);
    var vy = Math.abs(vel_d.y[i]);
    if (vx > pgv60_h) pgv60_h = vx;
    if (vy > pgv60_h) pgv60_h = vy;
  }
  if (!Number.isFinite(pga60_h) || pga60_h <= 0 || !Number.isFinite(pgv60_h) || pgv60_h <= 0) {
    document.getElementById("d_mmi_val").textContent = "-";
    document.getElementById("d_mmi").style.background = "";
    document.getElementById("d_mmi").style.color = "";
    return;
  }

  var logPga = Math.log10(pga60_h);
  var mmi_pga = (logPga <= 1.57) ? (1.78 + 1.55 * logPga) : (-1.60 + 3.70 * logPga);

  var logPgv = Math.log10(pgv60_h);
  var mmi_pgv = (logPgv <= 0.53) ? (3.78 + 1.47 * logPgv) : (2.89 + 3.16 * logPgv);

  // Worden et al. (2012) の標準偏差 (SMMI_PGA = 0.66, SMMI_PGV = 0.63) による逆分散加重
  var w_pga = 1 / (0.66 ** 2);
  var w_pgv = 1 / (0.63 ** 2);
  var estimated_mmi = clip((mmi_pga * w_pga + mmi_pgv * w_pgv) / (w_pga + w_pgv), 1, 12);
  var mmi_index = Math.round(estimated_mmi);

  document.getElementById("d_mmi_val").textContent = `${mmi_table[mmi_index]} (${estimated_mmi.toFixed(1)})`;
  document.getElementById("d_mmi").style.background = mmi_color[mmi_index][0];
  document.getElementById("d_mmi").style.color = mmi_color[mmi_index][1];
}

//
//   震度・速度計算
//

//台湾CWA震度階級を算出（PGA基準、80 gal以上はPGV基準で判定）
function calcTWInt() {
  var acc_tw = {
    x: filter_wave(acc_d.x, filterFunc_taiwan),
    y: filter_wave(acc_d.y, filterFunc_taiwan),
    z: filter_wave(acc_d.z, filterFunc_taiwan),
    r: []
  };
  for (let i = 0; i < acc_tw.x.length; i++) {
    acc_tw.r.push(Math.hypot(acc_tw.x[i], acc_tw.y[i], acc_tw.z[i]));
  }


  if (acc_tw.r.length <= sampling_freq) return "?";
  var pga_t = arrayMax(acc_tw.r.slice(sampling_freq));//データはじめのスパイクを除外する為１秒分捨てる
  if (pga_t < 0.8) {
    return "0";
  } else if (pga_t < 2.5) {
    return "1";
  } else if (pga_t < 8.0) {
    return "2";
  } else if (pga_t < 25) {
    return "3";
  } else if (pga_t < 80) {
    return "4";
  } else {
    var vel_tw = {
      x: acc2vel(acc_d.x, true),
      y: acc2vel(acc_d.y, true),
      z: acc2vel(acc_d.z, true),
    };

    vel_tw.x = hpf_3rd_butterworth(vel_tw.x, 0.075, sampling_freq);
    vel_tw.y = hpf_3rd_butterworth(vel_tw.y, 0.075, sampling_freq);
    vel_tw.z = hpf_3rd_butterworth(vel_tw.z, 0.075, sampling_freq);

    vel_tw.r = [];
    for (let i = 0; i < vel_tw.x.length; i++) {
      vel_tw.r.push(Math.hypot(vel_tw.x[i], vel_tw.y[i], vel_tw.z[i]));
    }

    var pgv_t = arrayMax(vel_tw.r.slice(sampling_freq));//データはじめのスパイクを除外する為１秒分捨てる
    if (pgv_t < 15) {
      return "4";
    } else if (pgv_t < 30) {
      return "5-";
    } else if (pgv_t < 50) {
      return "5+";
    } else if (pgv_t < 80) {
      return "6-";
    } else if (pgv_t < 140) {
      return "6+";
    } else if (140 <= pgv_t) {
      return "7";
    }
  }
  return "?";
}

//10HzLPF (3次バターワース, fc = 10Hz)
function filterFunc_taiwan(freq) {
  const u = (freq / 10) ** 3;
  return 1 / Math.sqrt(1 + u * u);
  //矩形　return freq < 10 ? 1 : 0;
}
//0.075HzHPF (時間領域 3次IIRバターワース：1次+2次カスケード、双一次変換)
function hpf_3rd_butterworth(data, fc, fs) {
  if (!data || data.length === 0) return [];
  const k = Math.tan(Math.PI * fc / fs);
  const k2 = k * k;

  // 1次セクション係数
  const b0_1 = 1 / (1 + k);
  const b1_1 = -b0_1;
  const a1_1 = (k - 1) / (1 + k);

  // 2次セクション係数
  const norm = 1 / (1 + k + k2);
  const b0_2 = norm;
  const b1_2 = -2 * norm;
  const b2_2 = norm;
  const a1_2 = 2 * (k2 - 1) * norm;
  const a2_2 = (1 - k + k2) * norm;

  const out = new Array(data.length);
  let x1_1 = 0, y1_1 = 0;
  let x1_2 = 0, x2_2 = 0, y1_2 = 0, y2_2 = 0;

  for (let i = 0; i < data.length; i++) {
    const x0 = data[i];
    const y0_1 = b0_1 * x0 + b1_1 * x1_1 - a1_1 * y1_1;
    x1_1 = x0;
    y1_1 = y0_1;

    const y0_2 = b0_2 * y0_1 + b1_2 * x1_2 + b2_2 * x2_2 - a1_2 * y1_2 - a2_2 * y2_2;
    x2_2 = x1_2;
    x1_2 = y0_1;
    y2_2 = y1_2;
    y1_2 = y0_2;

    out[i] = y0_2;
  }
  return out;
}
//SI値を算出（Housner 1959: 1/2.4 ∫[0.1..2.5] Sv(T, h=0.20) dT を台形則で計算）
function calcSI(aX, aY) {
  const delta = 0.05;
  const steps = Math.round(2.4 / delta);
  let sumSvX = 0;
  let sumSvY = 0;
  const damping_constant = 0.20;
  for (let i = 0; i <= steps; i++) {
    const period = 0.1 + i * delta;
    const weight = (i === 0 || i === steps) ? 0.5 : 1.0;
    const [, svX] = nigam_jennings(period, aX, (1 / sampling_freq), damping_constant);
    const [, svY] = nigam_jennings(period, aY, (1 / sampling_freq), damping_constant);
    sumSvX += svX * weight;
    sumSvY += svY * weight;
  }
  const siX = sumSvX / steps;
  const siY = sumSvY / steps;
  return Math.max(siX, siY);//X,Yの大きいほう
}

//Sva（絶対速度応答時刻歴）を算出
function calcSva(a, v, period, damping_constant) {
  const dt = 1 / sampling_freq;
  const vRel = nigam_jennings(period, a, dt, damping_constant)[3];
  const sva_arr = new Array(vRel.length);

  for (let n = 0; n < vRel.length; n++) {
    sva_arr[n] = vRel[n] + v[n];
  }
  return sva_arr;
}

//長周期地震動階級を算出（0.05Hz HPF適用、先頭・末尾各1秒を除外）
function calclpgm(aX, aY) {
  const offset = 1 * sampling_freq;//端の特性のため先頭・末尾各1秒を除外
  if (!aX || !aY || aX.length <= offset * 2 || aY.length <= offset * 2) return 0;

  aX = hpf_3rd_butterworth(aX, 0.05, sampling_freq);//長周期を切らないようにHPFは結構下のほうに
  aY = hpf_3rd_butterworth(aY, 0.05, sampling_freq);
  const vX = acc2vel(aX, true);
  const vY = acc2vel(aY, true);

  let maxSva = 0;
  const damping_constant = 0.05;
  for (let period = 1.6; period <= 7.8 + 1e-9; period += 0.2) {
    const svaX = calcSva(aX, vX, period, damping_constant);
    const svaY = calcSva(aY, vY, period, damping_constant);
    const end = svaX.length - offset;
    for (let n = offset; n < end; n++) {
      const sva = Math.hypot(svaX[n], svaY[n]);
      if (sva > maxSva) maxSva = sva;
    }
  }

  if (maxSva < 5) return 0;
  else if (maxSva < 15) return 1;
  else if (maxSva < 50) return 2;
  else if (maxSva < 100) return 3;
  else return 4;
}


// Nigam・Jennings法による応答計算
// 参考: https://resp-blog.kke.co.jp/2020/04/06/program_tips_python_spectrum/
function nigam_jennings(period, acc0, dt, h) {
  const w = 2 * Math.PI / period;
  const w_dt = w * dt;
  const dw = Math.sqrt(1 - h ** 2) * w;
  const dw_dt = dw * dt;
  const c = Math.cos(dw_dt);
  const s = Math.sin(dw_dt);
  const e = Math.E ** (-h * w_dt);
  const c0 = h / Math.sqrt(1 - h ** 2);
  const c1 = c - c0 * s;
  const c2 = (2 * h ** 2 - 1) / (w ** 2 * dt);
  const c3 = s / dw;
  const c4 = (2 * h) / (w ** 3 * dt);
  const c5 = dw * s + h * w * c;
  const c6 = 1 / (w ** 2 * dt);
  const c7 = 1 / (w ** 2);

  const a11 = e * (c0 * s + c);
  const a12 = e * s / dw;
  const a21 = -w * e * s / Math.sqrt(1 - h ** 2);
  const a22 = e * c1;
  const b11 = e * ((c2 + h / w) * c3 + (c4 + c7) * c) - c4;
  const b12 = -e * (c2 * c3 + c4 * c) - c7 + c4;
  const b21 = e * ((c2 + h / w) * c1 - (c4 + c7) * c5) + c6;
  const b22 = -e * (c2 * c1 - c4 * c5) - c6;

  let dis = 0;
  let vel = 0;

  let dis_max = 0.0;
  let vel_max = 0.0;
  let acc_max = 0.0;
  const vel_list = new Array(acc0.length).fill(0);

  for (let n = 0; n < acc0.length - 1; n++) {
    const d = a11 * dis + a12 * vel + b11 * acc0[n] + b12 * acc0[n + 1];
    const v = a21 * dis + a22 * vel + b21 * acc0[n] + b22 * acc0[n + 1];
    const a = -2.0 * h * w * v - (w ** 2.0) * d;

    if (Math.abs(dis_max) < Math.abs(d)) dis_max = Math.abs(d);
    if (Math.abs(vel_max) < Math.abs(v)) vel_max = Math.abs(v);
    if (Math.abs(acc_max) < Math.abs(a)) acc_max = Math.abs(a);
    vel_list[n + 1] = v;

    dis = d;
    vel = v;
  }

  return [dis_max, vel_max, acc_max, vel_list];
}
