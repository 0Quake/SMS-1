if (!Array.prototype.at) {
  Array.prototype.at = function (n) { n = Math.trunc(n) || 0; if (n < 0) n += this.length; return (n < 0 || n >= this.length) ? undefined : this[n]; };
}

var sampling_freq = 100;
var sample_num = 6000;
var FFT_num = 8192;
const GRAVITY_GAL = 980.665;

var shindoColor = {
  "?": { background: "rgb(191, 191, 191)", color: "rgb(68, 68, 68)", },
  0: { background: "rgb(80, 81, 83)", color: "rgb(194, 195, 197)", },
  1: { background: "rgb(157, 175, 194)", color: "rgb(61, 64, 89)", },
  2: { background: "rgb(89, 123, 171)", color: "rgb(0, 1, 6)", },
  3: { background: "rgb(69, 72, 130)", color: "rgb(216, 217, 235)", },
  4: { background: "rgb(217, 215, 98)", color: "rgb(67, 67, 71)", },
  "5-": { background: "rgb(224, 157, 0)", color: "rgb(38, 38, 38)", },
  "5+": { background: "rgb(232, 93, 19)", color: "rgb(0, 0, 0)", },
  "6-": { background: "rgb(194, 26, 0)", color: "rgb(255, 255, 255)", },
  "6+": { background: "rgb(128, 0, 21)", color: "rgb(255, 255, 255)", },
  7: { background: "rgb(165, 0, 194)", color: "rgb(255, 255, 255)", },
};

var shindoLabel = {
  "?": "不明",
  0: "0",
  1: "1",
  2: "2",
  3: "3",
  4: "4",
  "5-": "5弱",
  "5+": "5強",
  "6-": "6弱",
  "6+": "6強",
  7: "7",
};

var lpgmColor = {
  "0": shindoColor["0"],
  "1": shindoColor["3"],
  "2": shindoColor["5-"],
  "3": shindoColor["6-"],
  "4": shindoColor["7"],
}

var socket;
var reconnect_timer;
var manual_disconnect = false;
var wsConnected = false;
var windowLoaded = false;
var initialDataReady = false;
var packBuff = [];
const packetCache = new WeakMap();
var last_repDate = null;
var last_recDate = null;
var last_seq = null;
var uidCounter = 0;
var current_int = -999;

var vertical_max = 1;
var xzoomfactor = 1;
var x_scroll = 0.5;
var drag_startX = null;
var origin_scroll = 0;

const canvas_x = document.getElementById("waveform_x");
const canvas_y = document.getElementById("waveform_y");
const canvas_z = document.getElementById("waveform_z");
const canvas_r = document.getElementById("waveform_res");
const ctx_x = canvas_x.getContext("2d", { willReadFrequently: true });
const ctx_y = canvas_y.getContext("2d", { willReadFrequently: true });
const ctx_z = canvas_z.getContext("2d", { willReadFrequently: true });
const ctx_r = canvas_r.getContext("2d", { willReadFrequently: true });

//
//   初期化・イベント登録
//

//スプラッシュ画面を削除
function hideSplash() {
  document.getElementById("splash")?.remove();
  for (const el of document.body.children) el.inert = false;
}

function updateLoadingStatus(str) {
  const el = document.getElementById("splash_status");
  if (el) el.textContent = str;
}

//共通イベント登録・遅延計測タイマー・Canvas リサイズ監視の初期化
function initCommon() {
  if (document.getElementById("splash")) {
    for (const el of document.body.children) {
      if (el.id !== "splash" && el.tagName !== "SCRIPT") el.inert = true;
    }
  }

  window.addEventListener("load", function () {
    windowLoaded = true;
    wsConnect();
    if (initialDataReady) {
      hideSplash();
    } else {
      setTimeout(function () {
        if (document.getElementById("splash")) {
          hideSplash();
          connection_status("エラー");
        }
      }, 2000);
    }
  });

  setInterval(function () {
    if (last_repDate) var dt = last_repDate;
    else if (last_recDate) var dt = last_recDate;
    else return;
    document.getElementById("d_latency").textContent = ((new Date() - dt) / 1000).toFixed(1) + "秒";
  }, 100);

  document.getElementById("connect").addEventListener("click", function () {
    manual_disconnect = false;
    if (reconnect_timer) {
      clearTimeout(reconnect_timer);
    }
    wsConnect();
  });
  document.getElementById("disconnect").addEventListener("click", function () {
    manual_disconnect = true;
    if (reconnect_timer) {
      clearTimeout(reconnect_timer);
    }
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      socket.close();
    } else {
      connection_status("切断");
    }
  });

  document.getElementById("set-v-zoom").addEventListener("input", throttle(setVzoom, 50));
  document.getElementById("set-v-zoom").addEventListener("change", setVzoom);
  document.getElementById("set-h-zoom").addEventListener("input", throttle(setHzoom, 50));
  document.getElementById("set-h-zoom").addEventListener("change", setHzoom);
  document.getElementById("set-h-zoom").addEventListener("dblclick", resetHzoom);

  document.querySelectorAll(".cvs_wrap canvas").forEach((el) => {
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      drag_startX = e.clientX;
      origin_scroll = x_scroll;
      document.body.classList.add("grabbing");
    });
    el.addEventListener("dblclick", resetHzoom);
  });
  window.addEventListener('pointerup', endCanvasDrag);
  window.addEventListener('pointercancel', endCanvasDrag);
  window.addEventListener('blur', endCanvasDrag);
  window.addEventListener('pointermove', pointermove);

  const resizeObserver = new ResizeObserver(entries => {
    var resized = false;
    entries.forEach(entry => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) {
        var pixratio = window.devicePixelRatio || 1;
        entry.target.width = Math.round(width * pixratio);
        entry.target.height = Math.round(height * pixratio);
        resized = true;
      }
    });
    if (resized) draw_graphs();
  });
  document.querySelectorAll('canvas').forEach(function (el) {
    resizeObserver.observe(el);
  });
}
initCommon();

//
//   ネットワーク
//

//WebSocket接続の開始と再接続・エラーイベント登録
function wsConnect() {
  manual_disconnect = false;
  if (reconnect_timer) {
    clearTimeout(reconnect_timer);
    reconnect_timer = null;
  }
  const prevSocket = socket;
  const ws = new WebSocket("ws://192.168.4.1:80/ws");
  ws.binaryType = 'arraybuffer';
  socket = ws;
  if (prevSocket && (prevSocket.readyState === WebSocket.OPEN || prevSocket.readyState === WebSocket.CONNECTING)) {
    prevSocket.close();
  }
  connection_status("接続中");
  updateLoadingStatus("地震計に接続中");

  ws.addEventListener("open", (event) => {
    if (ws !== socket) return;
    packBuff = [];
    last_seq = null;
    last_recDate = null;
    connection_status("接続済");
    updateLoadingStatus("地震計との接続が確立");
    const splashProgress = document.getElementById("splash_progress");
    if (splashProgress && !initialDataReady) splashProgress.value = 0.2;
  });
  ws.addEventListener("close", (event) => {
    if (ws !== socket) return;
    if (reconnect_timer) {
      clearTimeout(reconnect_timer);
    }
    if (event.code === 1008) {
      connection_status("接続制限");
      return alert("同時接続数制限に達しました。他の端末を切断してから再接続してください。");
    }
    connection_status("切断");

    if (!manual_disconnect) {
      reconnect_timer = setTimeout(wsConnect, 1000);
    }
  });
  ws.addEventListener("error", (event) => {
    if (ws !== socket) return;
    connection_status("エラー");
    if (reconnect_timer) {
      clearTimeout(reconnect_timer);
    }

    if (!manual_disconnect) {
      reconnect_timer = setTimeout(wsConnect, 1000);
    }
  });
  ws.addEventListener("message", (event) => {
    if (ws !== socket) return;
    if (event.data instanceof ArrayBuffer) {
      //バイナリの場合
      handleData(event.data);
      connection_status("受信中");
    }
  });
}

//受信したバイナリパケットをバッファへ格納し画面を更新
function handleData(data) {
  var decoded_p = decode_packet(data);
  if (!decoded_p) return;

  last_repDate = decoded_p.reportDate;

  var sequence = decoded_p.sequence;
  var is_history = (decoded_p.flags & 0x01) !== 0;

  //データ数を計算
  const length = decoded_p.length;

  if (!is_history && sequence != (last_seq + 1) % 256 && last_recDate) {//%256でuint8のオーバーフローを再現
    //データ欠損の際はデータクリア
    packBuff = [];
  }

  last_recDate = new Date();
  last_seq = sequence;

  if (packBuff.length > 0 && packBuff.at(-1).uid) {
    var prev_uid = packBuff.at(-1).uid;
  } else {
    var prev_uid = null;
  }

  var pkt = {
    uid: Date.now() * 1000 + (uidCounter++ % 1000),
    prev_uid: prev_uid,
    receiveDate: new Date(),
    recorded: false,
    body: data,
    length: length,
    int: current_int
  };
  packetCache.set(pkt, decoded_p);
  packBuff.push(pkt);

  var newBuff = [];

  //ウィンドウ幅を超えるパケットを削除
  var i = packBuff.length - 1;
  var sum_length = 0;
  while (i >= 0 && sum_length < sample_num) {
    sum_length += packBuff[i].length;
    newBuff.unshift(packBuff[i]);
    i--;
  }
  packBuff = newBuff;

  sensor_status(`最終記録 ${last_repDate.toLocaleTimeString("ja-JP")} (データ長:${length})`);

  const splashProgress = document.getElementById("splash_progress");
  if (splashProgress && !initialDataReady) {
    updateLoadingStatus(`波形を受信中 ${String(Math.min(99, Math.round(sum_length / sample_num * 100))).padStart(2, '0')}%`);
    splashProgress.value = is_history ? 0.2 + 0.8 * Math.min(sum_length / sample_num, 1) : 1;
  }

  if (!is_history) {
    update_view();
    if (!initialDataReady) {
      initialDataReady = true;
      if (windowLoaded) hideSplash();
    }
  }
}

//キャッシュ済みデコード結果を取得（未登録時はデコードしてWeakMapへ保存）
function getDecodedPacket(pkt) {
  if (!pkt) return null;
  var cached = packetCache.get(pkt);
  if (cached) return cached;
  var decoded = decode_packet(pkt.body);
  if (decoded) packetCache.set(pkt, decoded);
  return decoded;
}

//バイナリパケット（先頭12Bヘッダ＋3軸Float32波形）をデコード
function decode_packet(packet) {
  if (!packet || packet.byteLength <= 12 || (packet.byteLength - 12) % 12 !== 0) {
    return null;
  }
  let view = new DataView(packet);

  // 0バイト目から uint8 として読み込む
  var sid = view.getUint8(0);
  var year = view.getUint8(1) * 100 + view.getUint8(2);
  var month = view.getUint8(3) - 1;
  var day = view.getUint8(4);
  var hour = view.getUint8(5);
  var minute = view.getUint8(6);
  var second = view.getUint8(7);

  if (month >= 0 && month < 12 && day >= 1 && day <= 31 && hour < 24 && minute < 60 && second < 60) {
    var reportDate = new Date(year, month, day, hour, minute, second);
  } else {
    var reportDate = new Date();
  }

  var sequence = view.getUint8(8);
  var flags = view.getUint8(9);

  //float32arrayに（先頭12バイト（センサー識別用とデータ長用）をスキップ）
  const floatArray = new Float32Array(packet, 12);

  //データ数を計算
  const length = floatArray.length / 3;

  var x = [];
  var y = [];
  var z = [];

  for (let i = 0; i < length; i++) {
    x.push(floatArray[i * 3 + 0]);
    y.push(floatArray[i * 3 + 1]);
    z.push(floatArray[i * 3 + 2]);
  }

  return {
    sid: sid,
    reportDate: reportDate,
    sequence: sequence,
    flags: flags,
    length: length,
    x: x,
    y: y,
    z: z
  };
}

//WebSocket接続状態表示の更新
function connection_status(str) {
  var el = document.getElementById("connection_status");
  if (el.textContent === str) return;
  el.textContent = str;
  wsConnected = (str === "接続済" || str === "受信中");
  if (typeof onConnectionChange === "function") onConnectionChange(wsConnected);
  const wsDialog = document.getElementById("ws_dialog");
  if (!wsDialog) return;
  const shouldShow = (str === "切断" || str === "エラー" || str === "接続制限");
  if (!wsConnected && !shouldShow) return;
  if (typeof wsDialog.show !== "function") {
    if (wsConnected) {
      wsDialog.removeAttribute("open");
      wsDialog.style.display = "none";
    } else {
      wsDialog.setAttribute("open", "");
      wsDialog.style.display = "flex";
    }
    return;
  }
  if (wsConnected) {
    if (wsDialog.open) wsDialog.close();
  } else {
    if (!wsDialog.open) wsDialog.show();
  }
}

//センサー最終記録表示の更新（該当要素があるページのみ）
function sensor_status(status) {
  var el = document.getElementById("sensor_status");
  if (el) el.textContent = status;
}

//
//   波形描画・操作
//

//単一軸の波形をCanvasへ描画（2000点超はMin-Maxバケットで間引き）
function draw_waveform(xyz_acc, canvas, ctx) {
  if (!xyz_acc) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  drawScale(canvas, ctx, xyz_acc.length);

  ctx.lineWidth = 2;
  ctx.lineJoin = "round";
  ctx.strokeStyle = "#FFF";
  ctx.beginPath();

  var start_index = Math.round(xyz_acc.length * ((1 - xzoomfactor) * x_scroll));
  var end_index = Math.round(xyz_acc.length * ((1 - xzoomfactor) * x_scroll + xzoomfactor));
  if (end_index <= start_index) return;
  var trimed_data = xyz_acc.slice(start_index, end_index);

  var max_points = 2000;
  if (trimed_data.length > max_points) {
    var mabiki = Math.ceil(trimed_data.length / (max_points / 2));
    var mabikiData = [];

    for (let i = 0; i < trimed_data.length; i += mabiki) {
      var bucketEnd = Math.min(i + mabiki, trimed_data.length);
      var minVal = trimed_data[i], maxVal = trimed_data[i];
      var minIdx = i, maxIdx = i;
      for (let j = i + 1; j < bucketEnd; j++) {
        if (trimed_data[j] < minVal) { minVal = trimed_data[j]; minIdx = j; }
        if (trimed_data[j] > maxVal) { maxVal = trimed_data[j]; maxIdx = j; }
      }
      if (minIdx === maxIdx) {
        mabikiData.push(minVal);
      } else if (minIdx < maxIdx) {
        mabikiData.push(minVal, maxVal);
      } else {
        mabikiData.push(maxVal, minVal);
      }
    }

    trimed_data = mabikiData;
  }

  for (let i = 0; i < trimed_data.length; i++) {
    const x = trimed_data.length > 1 ? (i / (trimed_data.length - 1)) * canvas.width : 0;
    const y = ((-trimed_data[i] / (vertical_max * 2) + 0.5) * canvas.height);

    if (i == 0) {
      ctx.moveTo(x, y);
      if (trimed_data.length === 1) ctx.lineTo(canvas.width, y);
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.stroke();
}

//グラフ背景の時間軸・振幅軸グリッドを描画
function drawScale(canvas, ctx, len = sample_num) {
  drawTimeGrid(canvas, ctx, len);
  drawAmplitudeGrid(canvas, ctx);
}

//時間軸（縦線）のグリッド描画（表示幅に応じて間隔を自動調整）
function drawTimeGrid(canvas, ctx, len) {
  ctx.lineWidth = 1;

  var start_index = Math.round(len * ((1 - xzoomfactor) * x_scroll));
  var end_index = Math.round(len * ((1 - xzoomfactor) * x_scroll + xzoomfactor));
  if (end_index <= start_index) return;

  var range = (end_index - start_index) / sampling_freq;//グラフ範囲（秒）

  var freq;//sec
  if (range > 240) {
    freq = 16;
  } else if (range > 120) {
    freq = 8;
  } else if (range > 60) {
    freq = 4;
  } else if (range > 15) {
    freq = 1;
  } else if (range > 7.5) {
    freq = 0.5;
  } else {
    freq = 0.25;
  }

  var step = freq * sampling_freq;
  var step2 = freq < 1 ? sampling_freq : 10 * sampling_freq;
  var first = Math.ceil(start_index / step) * step;

  ctx.lineWidth = 1;
  for (let i = first; i <= end_index; i += step) {
    if (i % step2 === 0) {
      ctx.strokeStyle = "#4f4f53";
    } else {
      ctx.strokeStyle = "#363639";
    }
    var x = ((i - start_index) / (end_index - start_index)) * canvas.width;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, canvas.height);
    ctx.stroke();
  }
}

//振幅軸（横線）のグリッド描画
function drawAmplitudeGrid(canvas, ctx) {
  //縦軸目盛
  var line_count = GetMaxDigit(vertical_max);
  if (line_count === 1) line_count = 5;//最大桁1のときは特例5分割
  ctx.lineWidth = 1;
  ctx.strokeStyle = "#363639";
  var freq = line_count > 6 ? 2 : 1;//10本以上なら一個とばしに
  for (let i = 0; i <= line_count; i += freq) {
    var v_center = canvas.height * 0.5;
    var y_offset = (i / line_count / 2) * canvas.height;
    //下半分の目盛
    var y = v_center + y_offset
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(canvas.width, y);
    ctx.stroke();

    //上半分の目盛
    var y = v_center - y_offset
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(canvas.width, y);
    ctx.stroke();
  }
}

//4軸波形の最大振幅から縦軸の最大振幅を自動決定
function auto_vertical_max(waveform) {
  if (!waveform) return;
  var max_amp = 0.001;
  [waveform.x, waveform.y, waveform.z, waveform.r].forEach(function (arr) {
    if (!arr) return;
    for (let i = 0; i < arr.length; i++) {
      var av = Math.abs(arr[i]);
      if (max_amp < av) max_amp = av;
    }
  });
  set_vertical_max(max_amp);
}

//縦軸の最大振幅を更新しズームUIと目盛ラベルへ反映
function set_vertical_max(val, syncSlider = true) {
  if (!Number.isFinite(val)) return;
  vertical_max = Math.max(MathCeilToMaxDigit(val), 0.001);//最大位までで切り上げ
  if (syncSlider) {
    var slider = document.getElementById("set-v-zoom");
    var sVal = -Math.log10(vertical_max);
    slider.value = Math.min(Number(slider.max), Math.max(Number(slider.min), sVal));
  }

  var vm_str = Number((vertical_max).toPrecision(1));//有効桁数1桁
  document.querySelectorAll(".v_max").forEach(function (el) { el.textContent = "+" + vm_str; });
  document.querySelectorAll(".v_min").forEach(function (el) { el.textContent = "-" + vm_str; });
}

//縦軸ズームスライダー変更時のハンドラ
function setVzoom() {
  set_vertical_max(10 ** -this.value, false);
  draw_graphs();
}

//横軸ズームスライダー変更時のハンドラ
function setHzoom() {
  var len = (typeof view_sample_num !== "undefined" && view_sample_num > 0) ? view_sample_num : sample_num;
  xzoomfactor = Math.min(1, Math.max(2 / len, 1 - Number(this.value)));
  draw_graphs();
}

//横軸ズームとスクロール位置を初期状態へリセット
function resetHzoom(redraw = true) {
  document.getElementById("set-h-zoom").value = 0;
  xzoomfactor = 1;
  x_scroll = 0.5;
  if (redraw !== false) draw_graphs();
}

//キャンバスドラッグ状態の終了処理
function endCanvasDrag() {
  drag_startX = null;
  document.body.classList.remove("grabbing");
}

//横ズーム中のキャンバスドラッグによる時間スクロール処理
function pointermove(e) {
  if (drag_startX !== null && xzoomfactor !== 1) {
    if (e.pointerType === "mouse" && e.buttons === 0) {
      endCanvasDrag();
      return;
    }
    var el = document.querySelector(".cvs_wrap canvas");
    var x = e.clientX;
    if (!el || !el.offsetWidth || x === undefined) return;
    var moved_pix = x - drag_startX;

    x_scroll = Math.min(1, Math.max(0, origin_scroll - (moved_pix / el.offsetWidth * 1 / (1 - xzoomfactor) * xzoomfactor)));
    draw_graphs();
  }
}

//最上位桁で切り上げ（縦軸最大値の丸め用）
function MathCeilToMaxDigit(a) {
  if (a == 0) return 0;

  var c = 10 ** (Math.floor(Math.log10(Math.abs(a))));//aと同じ桁数で正の10のべき乗の数
  return Math.ceil(Number((a / c).toPrecision(12))) * c; //この行のMath.roundをMath.floorにすれば切り捨て、Math.ceilにすれば切り上げになる
}

//最上位桁の数字を取得（縦軸目盛の本数決定用）
function GetMaxDigit(a) {
  if (a == 0) return 0;

  var c = 10 ** (Math.floor(Math.log10(Math.abs(a))));//aと同じ桁数で正の10のべき乗の数
  return Math.floor(Number((a / c).toPrecision(12)));
}

//
//   信号処理・FFT
//

//非ゼロ区間の平均値を引いてDC成分（重力・オフセット）を除去
function DCRemoval(data) {
  data = Array.from(data);
  if (data.length === 0) return data;
  var start_num = 0;
  for (var i = 0; i < data.length; i++) {
    if (data[i] != 0) {
      start_num = i;
      break;
    }
  }

  var mean = 0;
  for (var i = start_num; i < data.length; i++) {
    mean += data[i];
  }
  mean /= (data.length - start_num);
  for (var i = start_num; i < data.length; i++) {
    data[i] -= mean;
  }

  return data;
}

//FFT→周波数領域フィルタ乗算→IFFTによる波形フィルタリング
function filter_wave(acc, filter_func) {
  var fft_len = FFT_num;
  while (fft_len < acc.length) fft_len *= 2;
  var acc_complex = new Array(fft_len);
  for (let i = 0; i < fft_len; i++) {
    acc_complex[i] = [i < acc.length ? acc[i] : 0, 0];
  }

  var fft_r = fft(acc_complex);

  fft_r.forEach(function (el, i) {
    if (i > fft_len / 2) {//ナイキスト周波数以降の値は折り返し
      var i_tmp = fft_len - i;
    } else {
      var i_tmp = i;
    }

    var freq = i_tmp * sampling_freq / fft_len;
    var filter = filter_func(freq);
    el[0] *= filter;
    el[1] *= filter;
  });

  var ifft_r = ifft(fft_r);
  ifft_r = ifft_r.map(([r]) => r);

  return ifft_r.slice(0, acc.length);
}

function expi(theta) { return [Math.cos(theta), Math.sin(theta)]; }
function iadd([ax, ay], [bx, by]) { return [ax + bx, ay + by]; }
function isub([ax, ay], [bx, by]) { return [ax - bx, ay - by]; }
function imul([ax, ay], [bx, by]) { return [ax * bx - ay * by, ax * by + ay * bx]; }
//基数2 Cooley-Tukey 再帰FFT本体（複素数演算を内包）
function fftrec(c, T, N, s = 0, w = 1) {
  if (N === 1) return [c[s]];

  const Nh = N / 2, Td = T * 2, wd = w * 2;
  const rec = fftrec(c, Td, Nh, s, wd).concat(fftrec(c, Td, Nh, s + w, wd));
  for (let i = 0; i < Nh; i++) {
    const l = rec[i], re = imul(rec[i + Nh], expi(T * i));
    [rec[i], rec[i + Nh]] = [iadd(l, re), isub(l, re)];
  }
  return rec;
}
//順離散フーリエ変換 (FFT)
function fft(f) {
  const N = f.length, T = -2 * Math.PI / N;
  return fftrec(f, T, N);
}
//逆離散フーリエ変換 (IFFT)
function ifft(F) {
  const N = F.length, T = 2 * Math.PI / N;
  return fftrec(F, T, N).map(([r, i]) => [r / N, i / N]);
}

//
//   震度関連
//

//DC除去済み加速度波形(acc_d)から気象庁計測震度を算出
function calc_shindo() {
  try {
    if (!acc_d) return NaN;
    var acc_f = {
      x: filter_wave(acc_d.x, filterFunc_jmaint),
      y: filter_wave(acc_d.y, filterFunc_jmaint),
      z: filter_wave(acc_d.z, filterFunc_jmaint),
      r: []
    };
    for (let i = 0; i < acc_f.x.length; i++) {
      acc_f.r.push(Math.sqrt(acc_f.x[i] ** 2 + acc_f.y[i] ** 2 + acc_f.z[i] ** 2));
    }
    var acc_s = acc_f.r.sort((a, b) => b - a);
    var idx = Math.round(0.3 * sampling_freq) - 1;
    if (acc_s.length <= idx) return NaN;
    var a = acc_s[idx];
    if (!Number.isFinite(a) || a <= 0) return NaN;
    var Int = 2 * Math.log10(a) + 0.94;
    Int = Math.trunc(Math.round(Int * 100) / 10) / 10;//小数第３位を四捨五入し、小数第２位を切り捨て

    if (Int < -10 || 100 < Int) {
      return NaN;
    } else {
      return Int;
    }
  } catch (err) {
    return NaN;
  }
}

//気象庁計測震度用の周波数特性フィルタ（ハイカット・ローカット・周期効果）
function filterFunc_jmaint(freq) {
  if (freq == 0) {//直流成分は除去する(後のFCがZeroDivisionにならないよう、例外処理する)
    return 0;
  } else {
    var FH = 1 / Math.sqrt(1 + 0.694 * (freq / 10) ** 2 + 0.241 * (freq / 10) ** 4 + 0.0557 * (freq / 10) ** 6 + 0.009664 * (freq / 10) ** 8 + 0.00134 * (freq / 10) ** 10 + 0.000155 * (freq / 10) ** 12);
    var FL = Math.sqrt(1 - Math.exp(-((freq / 0.5) ** 3)));
    var FC = Math.sqrt(1 / freq);
    return FH * FL * FC;
  }
}

//計測震度から震度階級文字列（0〜7）へ変換
function shindo_kaikyu(shindo) {
  if (shindo === null || shindo === undefined || Number.isNaN(shindo)) return "?";
  if (shindo < 0.5) {
    return "0";
  } else if (shindo < 1.5) {
    return "1";
  } else if (shindo < 2.5) {
    return "2";
  } else if (shindo < 3.5) {
    return "3";
  } else if (shindo < 4.5) {
    return "4";
  } else if (shindo < 5.0) {
    return "5-";
  } else if (shindo < 5.5) {
    return "5+";
  } else if (shindo < 6.0) {
    return "6-";
  } else if (shindo < 6.5) {
    return "6+";
  } else if (6.5 <= shindo) {
    return "7";
  }
  return "?";
}

//
//   ユーティリティ
//

//指定時間(limit ms)あたり最大1回に実行を間引くラッパー（末尾の呼び出しも保証）
function throttle(func, limit) {
  let inThrottle = false;
  let lastArgs = null;
  let lastThis = null;
  return function (...args) {
    if (!inThrottle) {
      func.apply(this, args);
      inThrottle = true;
      setTimeout(function timer() {
        if (lastArgs !== null) {
          const argsToRun = lastArgs;
          const thisToRun = lastThis;
          lastArgs = null;
          lastThis = null;
          func.apply(thisToRun, argsToRun);
          setTimeout(timer, limit);
        } else {
          inThrottle = false;
        }
      }, limit);
    } else {
      lastArgs = args;
      lastThis = this;
    }
  };
}
