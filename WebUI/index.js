var current_tab = "acc";

var acc = null;
var acc_d = null;
var vel_d = {};

//
//   初期化・イベント登録
//

//UI操作（ズーム自動・RTC同期・タブ切替・ロガー起動）のイベント登録
function initIndex() {
  document.getElementById("auto-v-max").addEventListener("change", function () {
    document.getElementById("set-v-zoom").disabled = this.checked;
    if (this.checked) draw_graphs();
  });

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
      current_tab = this.value;
      document.getElementById("graph_wrap").style.display = this.value == "pref" ? "none" : "block";
      document.getElementById("pref_wrap").style.display = this.value == "pref" ? "block" : "none";
      draw_graphs();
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
      var data = decode_packet(packet.body);
      if (!data) return;
      acc.x.push(...data.x);
      acc.y.push(...data.y);
      acc.z.push(...data.z);

      for (let i = 0; i < data.x.length; i++) {
        acc.r.push(Math.sqrt(data.x[i] ** 2 + data.y[i] ** 2 + data.z[i] ** 2));
      }
    });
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
      acc_d.r.push(Math.sqrt(acc_d.x[i] ** 2 + acc_d.y[i] ** 2 + acc_d.z[i] ** 2));
    }
  }

  //各軸&合成 速度の計算
  if (acc_d) {
    vel_d = {
      x: DCRemoval(acc2vel(acc_d.x)),
      y: DCRemoval(acc2vel(acc_d.y)),
      z: DCRemoval(acc2vel(acc_d.z)),
      r: []
    };
    for (let i = 0; i < vel_d.x.length; i++) {
      vel_d.r.push(Math.sqrt(vel_d.x[i] ** 2 + vel_d.y[i] ** 2 + vel_d.z[i] ** 2));
    }
  } else {
    vel_d = null;
  }


  //各種グラフ描画
  draw_graphs();

  if (last_recDate) {
    update_representative_value();
  }

  update_level_meter();
}

//最新加速度から傾斜角を算出し水平器バブルの位置と角度表示を更新
function update_level_meter() {
  if (acc && acc.x.length > 0) {
    var gauge_max = 5;//deg
    var xx = Math.asin(Math.max(-1, Math.min(1, acc.x[acc.x.length - 1] / GRAVITY_GAL))) * 180 / Math.PI;
    var yy = -Math.asin(Math.max(-1, Math.min(1, acc.y[acc.y.length - 1] / GRAVITY_GAL))) * 180 / Math.PI;
    var rr = Math.sqrt(xx ** 2 + yy ** 2);
    if (rr > gauge_max) {
      xx = xx / rr * gauge_max;
      yy = yy / rr * gauge_max;
    }
    document.getElementById("bubble").style.left = Math.max(-1, Math.min(1, xx / gauge_max)) * 50 + 50 + "%";
    document.getElementById("bubble").style.top = Math.max(-1, Math.min(1, yy / gauge_max)) * 50 + 50 + "%";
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
  var pga10 = acc10.length ? Math.max(...acc10) : 0;
  document.getElementById("d_pga10").textContent = pga10.toFixed(1);
  var vel10 = vel_d.r.slice(sampling_freq).slice(-sampling_freq * 10);
  var pgv10 = vel10.length ? Math.max(...vel10) : 0;
  document.getElementById("d_pgv10").textContent = pgv10.toFixed(1);

  var pga60 = acc_d.r.length ? Math.max(...acc_d.r) : 0;
  document.getElementById("d_pga60").textContent = pga60.toFixed(1);
  var vel60 = vel_d.r.slice(sampling_freq);
  var pgv60 = vel60.length ? Math.max(...vel60) : 0;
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

//水平2軸の最大速度(PGV)から推定MMIとカード配色を更新
function update_mmi_card() {
  var mmi_table = [null, "Ⅰ", "Ⅱ", "Ⅲ", "Ⅳ", "Ⅴ", "Ⅵ", "Ⅶ", "Ⅷ", "Ⅸ", "Ⅹ", "Ⅺ", "Ⅻ"];
  var mmi_color = [null, ["rgb(80, 81, 83)", "rgb(194, 195, 197)",], ["rgb(157, 175, 194)", "rgb(61, 64, 89)",], ["rgb(89, 123, 171)", "rgb(0, 1, 6)",], ["rgb(69, 72, 130)", "rgb(216, 217, 235)",], ["rgb(217, 215, 98)", "rgb(67, 67, 71)",], ["rgb(224, 157, 0)", "rgb(38, 38, 38)",], ["rgb(232, 93, 19)", "rgb(0, 0, 0)",], ["rgb(194, 26, 0)", "rgb(255, 255, 255)",], ["rgb(128, 0, 21)", "rgb(255, 255, 255)",], ["rgb(165, 0, 194)", "rgb(255, 255, 255)",], ["rgb(165, 0, 194)", "rgb(255, 255, 255)",], ["rgb(165, 0, 194)", "rgb(255, 255, 255)",],];

  var pgv60_h = 0;
  for (let i = sampling_freq; i < vel_d.x.length; i++) {
    var ax = Math.abs(vel_d.x[i]);
    var ay = Math.abs(vel_d.y[i]);
    if (ax > pgv60_h) {
      pgv60_h = ax;
    }
    if (ay > pgv60_h) {
      pgv60_h = ay;
    }
  }
  if (!Number.isFinite(pgv60_h) || pgv60_h <= 0) {
    document.getElementById("d_mmi_val").textContent = "-";
    document.getElementById("d_mmi").style.background = "";
    document.getElementById("d_mmi").style.color = "";
    return;
  }
  var estimated_mmi = 1.215 + (9.796 - 1.215) / (1 + (4.128 / pgv60_h) ** 0.524);
  var mmi_index = Math.min(12, Math.max(1, Math.round(estimated_mmi)));

  document.getElementById("d_mmi_val").textContent = `${mmi_table[mmi_index]} (${estimated_mmi.toFixed(1)})`;
  document.getElementById("d_mmi").style.background = mmi_color[mmi_index][0];
  document.getElementById("d_mmi").style.color = mmi_color[mmi_index][1];
}

//選択中タブの波形・時間軸・単位を更新し4軸Canvasを描画
function draw_graphs() {
  var waveform;
  if (current_tab == "acc") {
    waveform = acc_d;
  } else if (current_tab == "raw") {
    waveform = acc;
  } else if (current_tab == "spd") {
    waveform = vel_d;
  }
  if (!waveform?.x || !last_repDate) return;

  waveform = format_wave(waveform);//ゼロ埋めORトリム

  var start_index = Math.round(sample_num * ((1 - xzoomfactor) * x_scroll));
  var end_index = Math.round(sample_num * ((1 - xzoomfactor) * x_scroll + xzoomfactor));

  var data_start_date = last_repDate - (sample_num / sampling_freq * 1000);
  var data_end_date = Number(last_repDate);

  var start_date = data_start_date + (data_end_date - data_start_date) * (start_index / sample_num);
  var end_date = data_end_date - ((data_end_date - data_start_date) * ((sample_num - end_index) / sample_num));

  var dt = (end_index - start_index) / sampling_freq;
  document.getElementById("date_start").textContent = new Date(start_date).toLocaleTimeString("ja-jp");
  document.getElementById("date_range").textContent = `Δt=${dt < 10 ? dt.toFixed(2) : dt.toFixed(1)}s`;
  document.getElementById("date_end").textContent = new Date(end_date).toLocaleTimeString("ja-JP");

  //グラフの縦軸範囲自動決定
  if (document.getElementById("auto-v-max").checked) {
    var max_amp = 0.001;
    [waveform.x, waveform.y, waveform.z, waveform.r].forEach(function (arr) {
      for (let i = 0; i < arr.length; i++) {
        var av = Math.abs(arr[i]);
        if (max_amp < av) max_amp = av;
      }
    });
    set_vertical_max(max_amp);
  }

  //グラフの単位表示
  document.querySelectorAll(".graph_unit").forEach(function (el) {
    if (current_tab == "acc" || current_tab == "raw") {
      var unit = "[gal]";
    } else if (current_tab == "spd") {
      var unit = "[cm/s]";
    } else {
      var unit = "";
    }
    el.textContent = unit;
  });

  draw_waveform(waveform.x, canvas_x, ctx_x);
  draw_waveform(waveform.y, canvas_y, ctx_y);
  draw_waveform(waveform.z, canvas_z, ctx_z);
  draw_waveform(waveform.r, canvas_r, ctx_r);
}

//波形配列を表示ウィンドウ長(sample_num)に合わせて先頭ゼロ埋めまたは末尾トリム（非破壊）
function format_wave(wave) {
  var len = wave.x.length;
  if (len >= sample_num) {
    //パケット単位の都合ではみ出た部分を切る
    return {
      x: wave.x.slice(-sample_num),
      y: wave.y.slice(-sample_num),
      z: wave.z.slice(-sample_num),
      r: wave.r.slice(-sample_num)
    };
  }
  //足りない部分をゼロ埋め
  var pad = new Array(sample_num - len).fill(0);
  return {
    x: pad.concat(wave.x),
    y: pad.concat(wave.y),
    z: pad.concat(wave.z),
    r: pad.concat(wave.r)
  };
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
    acc_tw.r.push(Math.sqrt(acc_tw.x[i] ** 2 + acc_tw.y[i] ** 2 + acc_tw.z[i] ** 2));
  }


  if (acc_tw.r.length <= sampling_freq) return "?";
  var pga_t = Math.max(...acc_tw.r.slice(sampling_freq));//データはじめのスパイクを除外する為１秒分捨てる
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
      vel_tw.r.push(Math.sqrt(vel_tw.x[i] ** 2 + vel_tw.y[i] ** 2 + vel_tw.z[i] ** 2));
    }

    var pgv_t = Math.max(...vel_tw.r.slice(sampling_freq));//データはじめのスパイクを除外する為１秒分捨てる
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

//台形積分により加速度波形[gal]から速度波形[cm/s]へ変換
function acc2vel(acc_waveform, bypass_jmaFilter) {
  if (!bypass_jmaFilter) {
    acc_waveform = filter_wave(acc_waveform, jma_lowcut);
  }
  var speed_waveform = [];
  var timeSpan = 1 / sampling_freq;//１データの長さ（秒）
  for (let i = 0; i < acc_waveform.length; i++) {
    var acc = acc_waveform[i];
    var oldacc = acc_waveform[i - 1] || 0;
    var oldspeed = speed_waveform[i - 1] || 0;

    speed_waveform[i] = ((acc + oldacc) * timeSpan) / 2 + oldspeed;
  }
  return speed_waveform;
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
//自作気象庁近似フィルタ：https://www.jma.go.jp/jma/kishou/know/jishin/kyoshin/kaisetsu/calc_wave.html
function jma_lowcut(freq) {
  return (freq ** 3.03 * 137) / Math.sqrt(1 + (freq ** 3.03 * 137) ** 2) * (1 / (Math.sqrt(1 + (freq ** 2.265 * 10 ** -4.82) ** 2))) ** (1 / 0.002);
}

//SI値を算出
function calcSI(aX, aY) {
  var delta = 0.05;//十分に小さい値ならいいはず
  var sumSvX = 0;
  var sumSvY = 0;
  var damping_constant = 0.20;
  for (let period = 0.1; period <= 2.5 + 1e-9; period += delta) {
    const [, svX] = nigam_jennings(period, aX, (1 / sampling_freq), damping_constant);
    const [, svY] = nigam_jennings(period, aY, (1 / sampling_freq), damping_constant);
    sumSvX += svX;
    sumSvY += svY;
  }
  const siX = sumSvX / (2.4 / delta + 1);//(積分区間÷delta + 1)で割る
  const siY = sumSvY / (2.4 / delta + 1);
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

//長周期地震動階級を算出（0.05Hz HPF適用、先頭1秒を除外）
function calclpgm(aX, aY) {
  aX = hpf_3rd_butterworth(aX, 0.05, sampling_freq);//長周期を切らないようにHPFは結構下のほうに
  aY = hpf_3rd_butterworth(aY, 0.05, sampling_freq);
  const vX = acc2vel(aX, true);
  const vY = acc2vel(aY, true);

  let maxSva = 0;
  const damping_constant = 0.05;
  for (let period = 1.6; period <= 7.8 + 1e-9; period += 0.2) {
    const svaX = calcSva(aX, vX, period, damping_constant);
    const svaY = calcSva(aY, vY, period, damping_constant);
    const offset = 1 * sampling_freq;//積分の端の特性のため1秒読み飛ばし
    for (let n = offset; n < svaX.length; n++) {
      const sva = Math.sqrt(svaX[n] ** 2 + svaY[n] ** 2);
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
  const w = 2.0 * Math.PI / period;
  const w_dt = w * dt;
  const dw = Math.sqrt(1.0 - h ** 2.0) * w;
  const dw_dt = dw * dt;
  const c = Math.cos(dw_dt);
  const s = Math.sin(dw_dt);
  const e = Math.E ** (-1.0 * h * w_dt);
  const c0 = h / Math.sqrt(1.0 - h ** 2.0);
  const c1 = c - c0 * s;
  const c2 = (2.0 * h ** 2.0 - 1.0) / (w ** 2.0 * dt);
  const c3 = s / dw;
  const c4 = (2.0 * h) / (w ** 3.0 * dt);
  const c5 = dw * s + h * w * c;
  const c6 = 1.0 / (w ** 2.0 * dt);
  const c7 = 1.0 / (w ** 2.0);

  const a11 = e * (c0 * s + c);
  const a12 = e * s / dw;
  const a21 = -1.0 * w * e * s / Math.sqrt(1.0 - h ** 2.0);
  const a22 = e * c1;
  const b11 = e * ((c2 + h / w) * c3 + (c4 + c7) * c) - c4;
  const b12 = -1.0 * e * (c2 * c3 + c4 * c) - c7 + c4;
  const b21 = e * ((c2 + h / w) * c1 - (c4 + c7) * c5) + c6;
  const b22 = -1.0 * e * (c2 * c1 - c4 * c5) - c6;

  let dis = 0.0;
  let vel = 0.0;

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
