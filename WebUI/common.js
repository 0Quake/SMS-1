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
var total_samples = 0;
var current_int = -999;
var wsConnectedAt = null;
var rxPackets = 0;
var rxBytes = 0;
var droppedPackets = 0;
var rateWindow = [];

var vertical_max = 1;
var xzoomfactor = 1;
var x_scroll = 0;
var smoothScroll_offset = 0;
var drag_startX = null;
var origin_scroll = 0;
var current_tab = "acc";
var graphType = "waveform";
var remove_g = true;
var graph_source = null;
var spec_max_db = 10;

const axes = ["x", "y", "z", "r"].reduce((acc, axis) => {
  const canvas = document.getElementById(`waveform_${axis}`);
  const wrap = canvas.closest(".wf_wrap");
  acc[axis] = {
    canvas,
    ctx: canvas.getContext("2d", { willReadFrequently: true }),
    cursorCanvas: document.getElementById(`CursorLine_${axis}`),
    vMaxEl: wrap?.querySelector(".v_max"),
    vMinEl: wrap?.querySelector(".v_min"),
    min: axis === "r" ? 0 : -1,
    max: 1,
  };
  return acc;
}, {});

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
    const connTimeEl = document.getElementById("d_conn_time");
    if (connTimeEl) {
      if (wsConnected && wsConnectedAt) {
        const sec = Math.max(0, Math.floor((Date.now() - wsConnectedAt) / 1000));
        const hh = String(Math.floor(sec / 3600)).padStart(2, "0");
        const mm = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
        const ss = String(sec % 60).padStart(2, "0");
        connTimeEl.textContent = `${hh}:${mm}:${ss}`;
      } else {
        connTimeEl.textContent = "-";
      }
    }
    if (last_repDate) var dt = last_repDate;
    else if (last_recDate) var dt = last_recDate;
    else return;
    const latEl = document.getElementById("d_latency");
    if (latEl) {
      if (document.getElementById("d_last_time")) {
        latEl.textContent = ((dt - Date.now()) / 1000).toFixed(1) + " s";
      } else {
        latEl.textContent = ((Date.now() - dt) / 1000).toFixed(1) + "秒";
      }
    }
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
  document.getElementById("set-v-zoom").addEventListener("dblclick", function () {
    const autoVMax = document.getElementById("auto-v-max");
    if (autoVMax) autoVMax.checked = true;
    this.disabled = true;
    draw_graphs();
  });
  document.getElementById("set-spec-gain")?.addEventListener("input", throttle(setSpecGain, 50));
  document.getElementById("set-spec-gain")?.addEventListener("change", setSpecGain);
  document.getElementById("set-spec-gain")?.addEventListener("dblclick", function () {
    this.value = this.defaultValue;
    spec_max_db = Number(this.value);
    draw_graphs();
  });
  document.getElementById("set-h-zoom").addEventListener("input", throttle(setHzoom, 50));
  document.getElementById("set-h-zoom").addEventListener("change", setHzoom);
  document.getElementById("set-h-zoom").addEventListener("dblclick", resetHzoom);
  document.getElementById("auto-v-max")?.addEventListener("change", function () {
    document.getElementById("set-v-zoom").disabled = this.checked;
    if (this.checked) draw_graphs();
  });
  document.querySelectorAll('input[name="graph_type"]').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      graphType = e.currentTarget.value;
      draw_graphs();
    });
  });
  document.getElementById("graph_remove_g")?.addEventListener('change', (e) => {
    remove_g = e.currentTarget.checked;
    draw_graphs();
  });
  document.querySelectorAll('input[name="tab"]').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      current_tab = e.currentTarget.value;
      draw_graphs();
    });
  });

  document.querySelectorAll(".cvs_outer canvas").forEach((el) => {
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activePointers.size === 1) {
        drag_startX = e.clientX;
        origin_scroll = x_scroll;
        document.body.classList.add("grabbing");
        if (e.pointerType === "mouse" && xzoomfactor !== 1) clearCursorLines();
      } else if (activePointers.size === 2) {
        drag_startX = null;
        touchCursorWrap = null;
        clearCursorLines();
        const { dist, midRatio } = getPinchState(el);
        pinch_startDist = dist;
        pinch_origin_zf = xzoomfactor;
        pinch_anchor = x_scroll + xzoomfactor * midRatio;
      }
    });
    el.addEventListener("touchstart", (e) => {
      if (e.touches.length >= 2) e.preventDefault();
    }, { passive: false });
    el.addEventListener("touchmove", (e) => {
      if (e.touches.length >= 2) e.preventDefault();
    }, { passive: false });
    el.addEventListener("gesturestart", (e) => e.preventDefault());
    el.addEventListener("dblclick", resetHzoom);
  });
  window.addEventListener('pointerdown', (e) => {
    const wrapper = e.target?.closest?.(".cvs_wrap");
    if (!wrapper) {
      clearCursorLines();
      return;
    }
    if (e.pointerType !== "mouse" && activePointers.size === 1) {
      touchCursorWrap = wrapper;
    }
  });
  window.addEventListener('pointerup', endCanvasDrag);
  window.addEventListener('pointercancel', endCanvasDrag);
  window.addEventListener('blur', endCanvasDrag);
  window.addEventListener('pointermove', pointermove);
  document.addEventListener('mouseleave', clearCursorLines);
  window.addEventListener('blur', clearCursorLines);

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
  //radio,checkboxのオートコンプリートキャンセル
  document.querySelectorAll('input').forEach((el) => {
    if (el.type === "checkbox" || el.type === "radio") {
      el.checked = el.defaultChecked;
    } else if (el.type === "range") {
      el.value = el.defaultValue;
    }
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
  const ws = new WebSocket(`ws://192.168.4.1/ws`);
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
    total_samples = 0;
    last_seq = null;
    last_recDate = null;
    wsConnectedAt = Date.now();
    rxPackets = 0;
    rxBytes = 0;
    droppedPackets = 0;
    rateWindow = [];
    connection_status("接続済");
    updateLoadingStatus("地震計との接続が確立");
    const splashProgress = document.getElementById("splash_progress");
    if (splashProgress && !initialDataReady) splashProgress.value = 0.2;
  });
  ws.addEventListener("close", (event) => {
    if (ws !== socket) return;
    wsConnectedAt = null;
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
    wsConnectedAt = null;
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

  if (!is_history && sequence !== (last_seq + 1) % 256 && last_recDate) {//%256でuint8のオーバーフローを再現
    //データ欠損の際はデータクリア
    droppedPackets += (sequence - last_seq - 1 + 256) % 256;
    packBuff = [];
    total_samples = 0;
  }

  last_recDate = new Date();
  rxPackets++;
  rxBytes += data.byteLength;
  if (!is_history) {
    const nowMs = last_recDate.getTime();
    const recMs = decoded_p.reportDate.getTime();
    rateWindow.push({ t: nowMs, rt: recMs, n: length });
    while (rateWindow.length > 0 && nowMs - rateWindow[0].t > 10000) {
      rateWindow.shift();
    }
  }
  smoothScroll_offset = 0;
  total_samples += length;
  last_seq = sequence;

  const prev_uid = packBuff.at(-1)?.uid ?? null;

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
  updateConnectionStats(decoded_p, is_history);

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

//バイナリパケット（32Bヘッダ＋3軸Float32波形）をデコード
function decode_packet(packet) {
  if (!packet || packet.byteLength <= 32 || (packet.byteLength - 32) % 12 !== 0) {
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
  var ms = view.getUint16(8, true);

  if (month >= 0 && month < 12 && day >= 1 && day <= 31 && hour < 24 && minute < 60 && second < 60 && ms < 1000) {
    var reportDate = new Date(year, month, day, hour, minute, second, ms);
  } else {
    var reportDate = new Date();
  }

  var sequence = view.getUint8(10);
  var flags = view.getUint8(11);
  var timeSource = view.getUint8(12);
  var gpsSats = view.getUint8(13);
  var hdop = view.getUint16(14, true) / 100;
  var gpsFix = (flags & 0x02) !== 0;
  var lat = gpsFix ? view.getInt32(16, true) / 1e7 : 0;
  var lon = gpsFix ? view.getInt32(20, true) / 1e7 : 0;
  var alt = gpsFix ? view.getInt32(24, true) / 1000 : 0;

  //float32arrayに（先頭32Bヘッダをスキップ）
  const floatArray = new Float32Array(packet, 32);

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
    ms: ms,
    timeSource: timeSource,
    gpsFix: gpsFix,
    gpsSats: gpsSats,
    hdop: hdop,
    lat: lat,
    lon: lon,
    alt: alt,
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
  const wsDialogMsg = document.getElementById("ws_dialog_msg");
  const shouldShow = (str === "切断" || str === "エラー" || str === "接続制限");
  if (!wsConnected && !shouldShow) return;
  if (wsDialogMsg) {
    wsDialogMsg.textContent = wsConnected ? "" : "本体と通信できません。接続を確認してください。";
  }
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

//受信統計・GNSS表示の更新（index.html向け）
function updateConnectionStats(decoded_p, is_history) {
  const r = decoded_p.reportDate;
  const hh = String(r.getHours()).padStart(2, "0");
  const mm = String(r.getMinutes()).padStart(2, "0");
  const ss = String(r.getSeconds()).padStart(2, "0");
  const ms = String(r.getMilliseconds()).padStart(3, "0");

  const lastTimeHmsEl = document.getElementById("d_last_time_hms");
  if (lastTimeHmsEl) {
    lastTimeHmsEl.textContent = `${hh}:${mm}:${ss}`;
  }

  const lastTimeEl = document.getElementById("d_last_time");
  if (!lastTimeEl) return;

  lastTimeEl.textContent = `${hh}:${mm}:${ss}.${ms}`;

  if (!is_history) {
    const diffEl = document.getElementById("d_time_diff");
    if (diffEl && last_recDate) {
      const diffSec = (r.getTime() - last_recDate.getTime()) / 1000;
      const sign = diffSec >= 0 ? "+" : "";
      diffEl.textContent = `${sign}${diffSec.toFixed(1)} s`;
    }

    const rateEl = document.getElementById("d_rate");
    if (rateEl) {
      if (rateWindow.length >= 2) {
        const first = rateWindow[0];
        const last = rateWindow[rateWindow.length - 1];
        const dtRxSec = (last.t - first.t) / 1000;
        const dtRecSec = (last.rt - first.rt) / 1000;
        let sumRxN = 0;
        for (let k = 1; k < rateWindow.length; k++) sumRxN += rateWindow[k].n;
        let sumRecN = 0;
        for (let k = 0; k < rateWindow.length - 1; k++) sumRecN += rateWindow[k].n;

        const rxStr = dtRxSec > 0.2 ? `${(sumRxN / dtRxSec).toFixed(2).padStart(6, "0")}Hz` : "-";
        const recStr = (dtRecSec > 0.2 && dtRecSec < 60) ? `${(sumRecN / dtRecSec).toFixed(2).padStart(6, "0")}Hz` : "-";
        rateEl.textContent = `記録：${recStr} / 受信：${rxStr}`;
      } else {
        rateEl.textContent = "-";
      }
    }
  }

  const srcEl = document.getElementById("d_time_src");
  if (srcEl) {
    srcEl.textContent = decoded_p.timeSource === 1 ? "GNSS" : "RTC";
  }

  const pktEl = document.getElementById("d_pkt");
  if (pktEl) {
    const sizeStr = rxBytes >= 1048576
      ? `${(rxBytes / 1048576).toFixed(2)} MB`
      : `${(rxBytes / 1024).toFixed(1)} KB`;
    pktEl.textContent = `${rxPackets} pkt / ${sizeStr} (欠損 ${droppedPackets} pkt)`;
  }

  const gpsEl = document.getElementById("d_gps_status");
  if (gpsEl) {
    if (decoded_p.gpsFix) {
      gpsEl.textContent = `3D Fix (${decoded_p.gpsSats}機 / HDOP ${decoded_p.hdop.toFixed(2)})`;
    } else if (decoded_p.gpsSats > 0) {
      gpsEl.textContent = `未測位 (${decoded_p.gpsSats}機)`;
    } else {
      gpsEl.textContent = "未測位";
    }
  }

  const latlonEl = document.getElementById("d_latlon");
  if (latlonEl) {
    if (decoded_p.gpsFix) {
      const sLat = decoded_p.lat >= 0 ? "+" : "-";
      const sLon = decoded_p.lon >= 0 ? "+" : "-";
      const sAlt = decoded_p.alt >= 0 ? "+" : "-";
      const latAbs = Math.abs(decoded_p.lat).toFixed(5);
      const lonAbs = Math.abs(decoded_p.lon).toFixed(5);
      const altAbs = Math.abs(decoded_p.alt).toFixed(1);
      const latFix = decoded_p.lat.toFixed(5);
      const lonFix = decoded_p.lon.toFixed(5);
      latlonEl.textContent = `${sLat}${latAbs}${sLon}${lonAbs}${sAlt}${altAbs}/`;
      latlonEl.href = `https://www.openstreetmap.org/?mlat=${latFix}&mlon=${lonFix}#map=17/${latFix}/${lonFix}`;
    } else {
      latlonEl.textContent = "-";
      latlonEl.removeAttribute("href");
    }
  }
}

//
//   波形描画・操作
//

//波形描画 draw_spectrogram互換
function draw_waveform(wave, canvas, ctx, axis) {
  if (!wave) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  drawScale(canvas, ctx, wave.length, axis);

  ctx.lineWidth = 2;
  ctx.lineJoin = "round";
  ctx.strokeStyle = "#FFF";
  ctx.beginPath();

  var { start_index, end_index } = getMetaData();
  if (end_index <= start_index) return;
  const paddingSize = Math.min(smoothScroll_offset, sample_num);
  const waveWithOffset = [
    ...wave,
    ...new Array(paddingSize).fill(null)
  ].slice(-wave.length)

  var trimed_data = waveWithOffset.slice(start_index, end_index);

  var max_points = 6000;
  if (trimed_data.length > max_points) {
    var mabiki = Math.ceil(trimed_data.length / (max_points / 2));
    var mabikiData = [];

    for (let i = 0; i < trimed_data.length; i += mabiki) {
      if (trimed_data[i] === null) {
        mabikiData.push(null, null);
        continue;
      }
      var bucketEnd = Math.min(i + mabiki, trimed_data.length);
      var minVal = trimed_data[i], maxVal = trimed_data[i];
      var minIdx = i, maxIdx = i;
      for (let j = i + 1; j < bucketEnd; j++) {
        if (trimed_data[j] === null) break;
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

  const { min: scaleMin, max: scaleMax } = axes[axis];
  for (let i = 0; i < trimed_data.length; i++) {
    if (trimed_data[i] === null) break;
    const x = lerp(0, 0, trimed_data.length - 1, canvas.width, i);
    const y = lerp(scaleMin, canvas.height, scaleMax, 0, trimed_data[i]);

    if (i === 0) {
      ctx.moveTo(x, y);
      if (trimed_data.length === 1) ctx.lineTo(canvas.width, y);
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.stroke();
}

//表示範囲のサンプルインデックス・時刻メタデータを算出
function getMetaData() {
  var len = graph_source?.len ?? 0;
  var start_index = Math.round(len * x_scroll);
  var end_index = Math.round(len * (x_scroll + xzoomfactor));

  var data_start_date = graph_source?.startDate ?? 0;
  var data_end_date = data_start_date + (len / sampling_freq * 1000);

  var start_date = lerp(0, data_start_date, len, data_end_date, start_index);
  var end_date = lerp(0, data_start_date, len, data_end_date, end_index);

  return {
    len,
    start_index,
    end_index,
    data_start_date,
    data_end_date,
    start_date,
    end_date,
  };
}

//時刻を HH:MM:SS.ccに整形
function formatTimeCs(ts) {
  const d = new Date(ts);
  const cs = String(Math.floor(d.getMilliseconds() / 10)).padStart(2, "0");
  return `${d.toLocaleTimeString("ja-JP", { hour12: false })}.${cs}`;
}

//日時を YYYY/MM/DD HH:MM:SS.ccに整形
function formatDateTimeCs(ts) {
  const d = new Date(ts);
  const cs = String(Math.floor(d.getMilliseconds() / 10)).padStart(2, "0");
  return `${d.toLocaleDateString("ja-JP")} ${d.toLocaleTimeString("ja-JP", { hour12: false })}.${cs}`;
}

//選択中モードの波形・スペクトログラム・時間軸・単位を更新し4軸Canvasを描画
var waveform_showing;
function draw_graphs() {
  if (!graph_source) return;
  if (current_tab === "acc") {
    document.getElementById("graph_remove_g").disabled = false;
    waveform_showing = remove_g ? graph_source.acc_d : graph_source.acc;
  } else if (current_tab === "spd") {
    document.getElementById("graph_remove_g").disabled = true;
    waveform_showing = graph_source.vel_d;
  }
  if (!waveform_showing?.x || graph_source.len <= 0) return;

  if (graph_source.isRealtime) {
    waveform_showing = format_wave(waveform_showing);//ゼロ埋めORトリム
  }

  var { start_index, end_index, start_date, end_date } = getMetaData();

  var dt = (end_index - start_index) / sampling_freq;
  document.getElementById("date_start").textContent = formatTimeCs(start_date);
  document.getElementById("date_range").textContent = `Δt=${dt < 10 ? dt.toFixed(2) : dt.toFixed(1)}s`;
  document.getElementById("date_end").textContent = formatTimeCs(end_date);

  const vZoomWrap = document.getElementById("v_zoom_wrap");
  const specZoomWrap = document.getElementById("spec_zoom_wrap");
  const legend = document.getElementById("spec_legend");
  const cvsRWrap = document.getElementById("cvs_outer_r");

  if (graphType === "waveform") {
    if (vZoomWrap) vZoomWrap.style.display = "";
    if (specZoomWrap) specZoomWrap.style.display = "none";
    if (legend) legend.style.display = "none";
    if (cvsRWrap) cvsRWrap.style.height = "";
    document.getElementById("set-v-zoom").disabled = document.getElementById("auto-v-max").checked;
    document.getElementById("auto-v-max").disabled = false;

    //グラフの縦軸範囲自動決定
    if (document.getElementById("auto-v-max").checked) {
      auto_vertical_max(waveform_showing);
    } else {
      set_vertical_max(vertical_max, false); // 手動時はラベルのみ復元
    }

    //グラフの単位表示
    if (current_tab === "acc") {
      var unit = "[cm/s^2]";
    } else if (current_tab === "spd") {
      var unit = "[cm/s]";
    } else {
      var unit = "";
    }
    document.querySelectorAll(".graph_unit").forEach(function (el) {
      el.textContent = unit;
    });

    for (const [axis, a] of Object.entries(axes)) {
      a.min = axis === "r" ? 0 : -vertical_max;
      a.max = vertical_max;
      const vm_str = Number(vertical_max.toPrecision(1));
      if (a.vMaxEl) a.vMaxEl.textContent = "+" + vm_str;
      if (a.vMinEl) a.vMinEl.textContent = a.min === 0 ? "0" : "-" + vm_str;
      draw_waveform(waveform_showing[axis], a.canvas, a.ctx, axis);
    }
  } else if (graphType === "spectrogram") {
    if (vZoomWrap) vZoomWrap.style.display = "none";
    if (specZoomWrap) specZoomWrap.style.display = "";
    if (cvsRWrap) cvsRWrap.style.height = "150px";
    const [minDb, maxDb] = getSpecDbRange();
    document.getElementById("set-spec-gain")?.setAttribute("aria-valuetext", `上限 ${maxDb} dB（表示範囲 ${minDb} 〜 ${maxDb} dB）`);
    if (legend) {
      legend.style.display = "flex";
      document.getElementById("spec_min_db").textContent = `${minDb} dB`;
      document.getElementById("spec_max_db").textContent = `${maxDb} dB`;
    }

    document.querySelectorAll(".graph_unit").forEach(function (el) {
      el.textContent = "[Hz]";
    });

    for (const [axis, a] of Object.entries(axes)) {
      a.min = 0;
      a.max = 50;
      if (a.vMaxEl) a.vMaxEl.textContent = "50";
      if (a.vMinEl) a.vMinEl.textContent = "0";
      draw_spectrogram(waveform_showing[axis], a.canvas, a.ctx, axis);
    }
  }
  if (cursorState) drawCursorLine();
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

//スペクトログラム描画 draw_spectrogram互換
const cvs = document.createElement("canvas");
const offCtx = cvs.getContext("2d");
const resolution_x = 300;
// winSize_L > winSize_H前提で書いてるので注意
const winSize_L = 2 ** 7;
const winSize_H = 2 ** 6;
function draw_spectrogram(wave, canvas, ctx, axis) {
  if (!wave) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const frame_full = mixedSpectrogramFrame(wave, axis);
  //スムーズスクロール分とグリッドからあふれた最新データ分はoffsetで開けておく
  const gridStep = sample_num / resolution_x;
  const offset_x = (graph_source?.isRealtime)
    ? (resolution_x / wave.length) * ((total_samples % gridStep) + smoothScroll_offset)
    : 0;
  const sx = resolution_x * x_scroll + offset_x;
  const sw = resolution_x * xzoomfactor;
  if (sw <= 0 || sx >= resolution_x) return;

  cvs.width = resolution_x;
  cvs.height = winSize_L / 2;
  const imgData = makeSpectrogramImg(resolution_x, frame_full, winSize_L);
  offCtx.putImageData(imgData, 0, 0);
  ctx.imageSmoothingEnabled = true; // ぼかす
  ctx.drawImage(cvs, sx, 0, sw, cvs.height, 0, 0, canvas.width, canvas.height);

  drawScale(canvas, ctx, wave.length, axis);
}

const CMAP_VIRIDIS = [
  [68, 1, 84],
  [71, 45, 123],
  [59, 82, 139],
  [44, 114, 142],
  [33, 145, 140],
  [40, 174, 128],
  [94, 201, 98],
  [173, 220, 48],
  [253, 231, 37],
];

//制御点配列から256段階のRGBルックアップテーブルを生成
function buildColorLut(stops) {
  const lut = new Array(256);
  const last = stops.length - 1;
  for (let i = 0; i < 256; i++) {
    const pos = (i / 255) * last;
    const idx = Math.min(last - 1, Math.floor(pos));
    const frac = pos - idx;
    const c0 = stops[idx];
    const c1 = stops[idx + 1];
    lut[i] = [
      Math.round(lerp(0, c0[0], 1, c1[0], frac)),
      Math.round(lerp(0, c0[1], 1, c1[1], frac)),
      Math.round(lerp(0, c0[2], 1, c1[2], frac)),
    ];
  }
  return lut;
}

const COLOR_LUT = buildColorLut(CMAP_VIRIDIS);

function colorMap(v) {
  if (!Number.isFinite(v)) return COLOR_LUT[0];
  const idx = clip(Math.round(v * 255), 0, 255);
  return COLOR_LUT[idx];
}

//帯域分割結合済のデータを生成。生成済みならアーカイブから返す。
var SpectrogramFrame_archive = {
  "x": {},
  "y": {},
  "z": {},
  "r": {},
}
function mixedSpectrogramFrame(wave, axis) {
  const arch = SpectrogramFrame_archive[axis];
  const isRealtime = Boolean(graph_source?.isRealtime);
  const cacheKey = graph_source ? graph_source.cacheKey : uidCounter;
  const gridStep = sample_num / resolution_x;//ウィンドウずらし幅（ウィンドウ幅とは別）
  //最新2件分のグリッドのインデックス（ロガー等の一括描画なら単グリッド）
  const currGrid = isRealtime ? Math.floor(total_samples / gridStep) * gridStep : 0;
  const lastGrid = (arch.lastSamples !== undefined) ? Math.floor(arch.lastSamples / gridStep) * gridStep : -1;
  const baseSample = total_samples - wave.length;

  const arch_valid = (//今のデータと同条件か
    arch.isRealtime === isRealtime &&
    arch.tab === current_tab &&
    arch.remove_g === remove_g
  );
  const canReuseStatic = !isRealtime && arch.sequence === cacheKey;//そのまま再利用
  const canIncremental = isRealtime && total_samples >= arch.lastSamples;//末尾につないで再利用

  //既存キャッシュの再利用または増分更新
  if (arch_valid && (canReuseStatic || canIncremental)) {
    if (!isRealtime || total_samples === arch.lastSamples) {
      return arch.frame;
    }

    //前回右端付近（加速度は片側窓幅、速度は端の特性から長めに5秒分）＋新着グリッド列のみ再計算
    const tailSamples = (current_tab === "spd") ? sampling_freq * 5 : (winSize_L / 2);
    const halfWinCols = Math.min(resolution_x - 1, Math.floor(tailSamples / gridStep));
    const updateTargets = [];
    for (let g = lastGrid - halfWinCols * gridStep; g <= currGrid; g += gridStep) {
      updateTargets.push(g - baseSample);
    }
    const updatedCols = mergeSpectrogramFrames(
      makeSpectrogramFrame(wave, updateTargets.length, winSize_L, updateTargets),
      makeSpectrogramFrame(wave, updateTargets.length, winSize_H, updateTargets)
    );

    //末尾付近の仮値を上書き更新
    const overwriteCount = halfWinCols + 1;
    for (let k = 0; k < overwriteCount; k++) {
      arch.frame[resolution_x - overwriteCount + k] = updatedCols[k];
    }
    //ずらしながら追加
    for (let k = overwriteCount; k < updatedCols.length; k++) {
      arch.frame.shift();
      arch.frame.push(updatedCols[k]);
    }
    arch.lastSamples = total_samples;
    return arch.frame;
  } else {
    //全列一括計算（初回・モード切替・静止データ）
    let centers = null;
    if (isRealtime) {
      centers = [];
      for (let i = 0; i < resolution_x; i++) {
        const gridPos = currGrid - (resolution_x - 1 - i) * gridStep;
        centers.push(gridPos - baseSample);
      }
    }
    const frame_mixed = mergeSpectrogramFrames(
      makeSpectrogramFrame(wave, resolution_x, winSize_L, centers),
      makeSpectrogramFrame(wave, resolution_x, winSize_H, centers)
    );

    SpectrogramFrame_archive[axis] = {
      isRealtime,
      sequence: cacheKey,
      lastSamples: total_samples,
      frame: frame_mixed,
      tab: current_tab,
      remove_g: remove_g
    };
    return frame_mixed;
  }
}

//L,H 2バンドのスペクトログラムをクロスオーバー
function mergeSpectrogramFrames(frame_L, frame_H) {
  const frame_mixed = [];
  for (let x = 0; x < frame_L.length; x++) {
    const spectrum = [];
    for (let yL = 0; yL < winSize_L / 2; yL++) {
      const yH = Math.min(winSize_H / 2 - 1, Math.round(yL * (winSize_H / winSize_L)));
      const freq = yL * (sampling_freq / winSize_L);
      const blend = smoothstep(5, 15, freq);//5-15Hzにかけて切り替え
      spectrum[yL] = (1 - blend) * frame_L[x][yL] + blend * frame_H[x][yH];
    }
    frame_mixed[x] = spectrum;
  }
  return frame_mixed;
}

//スペクトログラムのヘルパー FFTしてデータ生成
function makeSpectrogramFrame(wave, resolution_x, winSize, centers = null) {
  const resolution_y = winSize / 2;//半分以降の折り返し部分を捨てる

  const hann = Float32Array.from({ length: winSize }, (_, i) =>
    0.5 * (1 - Math.cos((2 * Math.PI * i) / (winSize - 1)))
  );

  const real = new Float64Array(winSize);
  const imag = new Float64Array(winSize);

  const frame = [];
  for (let i = 0; i < resolution_x; i++) {
    var padding = [0, 0];//左右が境界をはみ出す場合のゼロ埋め量
    var center = centers ? centers[i] : wave.length * (i / resolution_x);
    var leftEnd = Math.round(center - (winSize / 2));//window左端
    var rightEnd = leftEnd + winSize;//window右端 誤差で(length!=2^n)じゃなくなるとこまるのでright+winで

    if (leftEnd < 0) {
      padding[0] = 0 - leftEnd;
      leftEnd = 0;
    }
    if (wave.length < rightEnd) {
      padding[1] = rightEnd - wave.length;
      rightEnd = wave.length;
    }

    let pos = 0;
    const leftVal = wave[leftEnd];
    for (let k = 0; k < padding[0]; k++, pos++) real[pos] = leftVal * hann[pos];
    for (let k = leftEnd; k < rightEnd; k++, pos++) real[pos] = wave[k] * hann[pos];
    const rightVal = wave[rightEnd - 1];
    for (let k = 0; k < padding[1]; k++, pos++) real[pos] = rightVal * hann[pos];
    imag.fill(0);

    transform(real, imag);

    const mag_dB = new Float32Array(resolution_y);//ガベージコレクション最適化で型と長さ設定
    for (let y = 0; y < resolution_y; y++) {
      const mag = Math.hypot(real[y], imag[y]) / winSize;
      mag_dB[y] = 20 * Math.log10(mag + 1e-6);//dBに変換
    }

    frame.push(mag_dB);
  }
  return frame;
}

const SPEC_RANGE_DB = 60; // スペクトログラムのダイナミックレンジ幅[dB]

//スペクトログラムの[minDb, maxDb]を算出
function getSpecDbRange() {
  return [spec_max_db - SPEC_RANGE_DB, spec_max_db];
}

//スペクトログラム感度スライダー変更時のハンドラ
function setSpecGain() {
  spec_max_db = Number(this.value);
  draw_graphs();
}

//スペクトログラムのヘルパー ImageData生成
function makeSpectrogramImg(resolution_x, frame, winSize) {
  const resolution_y = winSize / 2;//半分以降の折り返し部分を捨てる

  const imgData = new ImageData(resolution_x, resolution_y);
  const pixels = imgData.data;
  const [minDb, maxDb] = getSpecDbRange();
  for (let x = 0; x < resolution_x; x++) {
    for (let bin = 0; bin < resolution_y; bin++) {
      const db = frame[x][bin];
      const t = clip((db - minDb) / (maxDb - minDb), 0, 1);
      const [r, g, b] = colorMap(t);
      const y = resolution_y - 1 - bin; // 上下反転をなおす
      const idx = (y * resolution_x + x) * 4;
      pixels[idx] = r;
      pixels[idx + 1] = g;
      pixels[idx + 2] = b;
      pixels[idx + 3] = 255;
    }
  }
  return imgData;
}


//グラフ背景の時間軸・振幅軸グリッドを描画
function drawScale(canvas, ctx, len = sample_num, axis = "x") {
  drawTimeGrid(canvas, ctx, len);
  drawAmplitudeGrid(canvas, ctx, axis);
}

//時間軸（縦線）のグリッド描画（表示幅に応じて間隔を自動調整）
function drawTimeGrid(canvas, ctx, len) {
  if (graphType === "waveform") {
    var colors = ["#4f4f53", "#363639"];
  } else if (graphType === "spectrogram") {
    var colors = ["#FFFFFF20", "#FFFFFF40"];
  }


  ctx.lineWidth = 1;

  var { start_index, end_index } = getMetaData();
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
      ctx.strokeStyle = colors[0];
    } else {
      ctx.strokeStyle = colors[1];
    }
    var x = lerp(start_index, 0, end_index, canvas.width, i);
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, canvas.height);
    ctx.stroke();
  }
}

//振幅軸（横線）のグリッド描画
function drawAmplitudeGrid(canvas, ctx, axis = "x") {
  //縦軸目盛
  if (graphType === "waveform") {
    var line_count = GetMaxDigit(vertical_max);
    if (line_count === 1) line_count = 5;//最大桁1のときは特例5分割
    ctx.strokeStyle = "#363639";
  } else if (graphType === "spectrogram") {
    var line_count = 5;
    ctx.strokeStyle = "#FFFFFF20";
  }

  ctx.lineWidth = 1;
  var freq = line_count > 6 ? 2 : 1;//10本以上なら一個とばしに
  for (let i = 0; i <= line_count; i += freq) {
    //半面描画の合成加速度波形グラフかどうか
    const is_halfSize = graphType === "waveform" && axes[axis]?.min === 0
    const full_height = is_halfSize ? canvas.height * 2 : canvas.height;

    var v_center = full_height * 0.5;
    var y_offset = (i / line_count / 2) * full_height;

    //上半分の目盛
    var y = v_center - y_offset
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(canvas.width, y);
    ctx.stroke();

    //半面描画の合成加速度波形グラフはここでおわり
    if (is_halfSize) continue;

    //下半分の目盛、ただし中央の2重描画防止
    if (i !== 0) {
      var y = v_center + y_offset
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(canvas.width, y);
      ctx.stroke();
    }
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

//縦軸の最大振幅を更新しズームUIへ反映
function set_vertical_max(val, syncSlider = true) {
  if (!Number.isFinite(val)) return;
  vertical_max = Math.max(MathCeilToMaxDigit(val), 0.001);//最大位までで切り上げ
  if (syncSlider) {
    var slider = document.getElementById("set-v-zoom");
    var sVal = -Math.log10(vertical_max);
    slider.value = clip(sVal, Number(slider.min), Number(slider.max));
  }
}

//縦軸ズームスライダー変更時のハンドラ
function setVzoom() {
  set_vertical_max(10 ** -this.value, false);
  draw_graphs();
}

//横軸ズームスライダー変更時のハンドラ
function setHzoom() {
  const len = (typeof view_sample_num !== "undefined" && view_sample_num > 0) ? view_sample_num : sample_num;
  const new_zf = clip(1 - Number(this.value), 2 / len, 1);

  x_scroll = clip(x_scroll + (xzoomfactor - new_zf) / 2, 0, 1 - new_zf);

  xzoomfactor = new_zf;
  draw_graphs();
}

//横軸ズームとスクロール位置を初期状態へリセット
function resetHzoom(redraw = true) {
  document.getElementById("set-h-zoom").value = 0;
  xzoomfactor = 1;
  x_scroll = 0;
  if (redraw !== false) draw_graphs();
}

//マウス位置の十字線など表示
let cursorLine_exists = false;
let lastCursorCvs = null;
let cursorState = null;
function drawCursorLine() {
  if (!cursorState || (drag_startX !== null && xzoomfactor !== 1) || activePointers.size >= 2) return;//ドラッグ・ピンチ中は描画しない
  const { axis, ratioX, ratioY } = cursorState;
  const cvs = axes[axis]?.cursorCanvas;
  if (!cvs || !graph_source || !waveform_showing?.[axis]) return;

  const x = ratioX * cvs.width;
  const y = ratioY * cvs.height;

  if (lastCursorCvs && lastCursorCvs !== cvs) {
    lastCursorCvs.getContext("2d").clearRect(0, 0, lastCursorCvs.width, lastCursorCvs.height);
  }
  lastCursorCvs = cvs;

  var ctx = cvs.getContext("2d", { willReadFrequently: true });
  ctx.clearRect(0, 0, cvs.width, cvs.height);

  cursorLine_exists = true;

  ctx.setLineDash([3, 3]);
  ctx.strokeStyle = "#888888";
  ctx.lineWidth = 1;

  ctx.beginPath();
  ctx.moveTo(x, 0);
  ctx.lineTo(x, cvs.height);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(0, y);
  ctx.lineTo(cvs.width, y);
  ctx.stroke();

  var { len, start_index, end_index, start_date, end_date } = getMetaData();

  const zeroPad_tmp = (num) => String(num).padStart(2, '0');
  const target_x_index = lerp(0, start_index, cvs.width, end_index, x);
  const target_x_date = new Date(Math.round(lerp(0, start_date, cvs.width, end_date, x) / 1000) * 1000);
  var target_x_date_str = `${zeroPad_tmp(target_x_date.getMinutes())}:${zeroPad_tmp(target_x_date.getSeconds())}`;

  const formatter = new Intl.NumberFormat('en-US', {
    signDisplay: 'always',
    minimumSignificantDigits: 4,      //A.有効桁数4桁（下限）
    maximumSignificantDigits: 4,      //B.有効桁数4桁（上限）
    minimumFractionDigits: 2,         //C.小数点以下2桁まで
    maximumFractionDigits: 2,         //C.小数点以下2桁まで
    roundingPriority: 'lessPrecision',//Cを優先
    useGrouping: false,               //カンマしない
  });

  const { min: scale_min, max: scale_max } = axes[axis];
  var target_y_scale = lerp(0, scale_min, cvs.height, scale_max, cvs.height - y);

  const chipRects = [];

  if (graphType === "waveform") {
    ctx.setLineDash([]);
    ctx.beginPath();
    const wf_val = waveform_showing?.[axis][Math.round(target_x_index)];
    const wf_y = lerp(scale_min, cvs.height, scale_max, 0, wf_val);
    ctx.arc(x, wf_y, 4, 0, Math.PI * 2);

    ctx.fillStyle = '#FFFFFF';
    ctx.fill();

    ctx.lineWidth = 2;
    ctx.strokeStyle = "#181818";
    ctx.stroke();
    TextWithRoundRect(cvs, formatter.format(wf_val), x, wf_y, chipRects);
  } else if (graphType === "spectrogram") {
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);

    ctx.fillStyle = '#FFFFFF80';
    ctx.fill();

    const frame = SpectrogramFrame_archive[axis]?.frame;
    let spec_label = "--";
    if (frame && frame.length > 0) {
      const gridStep = sample_num / resolution_x;
      const offset_x = (graph_source?.isRealtime)
        ? (resolution_x / waveform_showing[axis].length) * ((total_samples % gridStep) + smoothScroll_offset)
        : 0;
      const sx = resolution_x * x_scroll + offset_x;
      const sw = resolution_x * xzoomfactor;
      const col = clip(Math.round(sx + ratioX * sw), 0, frame.length - 1);
      const bin = clip(Math.round((1 - ratioY) * (winSize_L / 2 - 1)), 0, winSize_L / 2 - 1);
      const db = frame[col]?.[bin];
      if (Number.isFinite(db)) {
        spec_label = `${formatter.format(db)} dB`;
      }
    }
    TextWithRoundRect(cvs, spec_label, x, y, chipRects);
  }
  TextWithRoundRect(cvs, `${target_x_date_str}/${Math.round(target_x_index) - len}smp`, x, cvs.height, chipRects);
  TextWithRoundRect(cvs, formatter.format(target_y_scale), 0, y, chipRects);
}

//マウス位置の十字線など消す
function clearCursorLines() {
  if (!cursorLine_exists) return;

  Object.values(axes).forEach(({ cursorCanvas }) => {
    cursorCanvas?.getContext("2d")?.clearRect(0, 0, cursorCanvas.width, cursorCanvas.height);
  });

  cursorLine_exists = false;
  lastCursorCvs = null;
  cursorState = null;
}

//角丸四角形囲みの文字を描画（重なる場合は描画しない）
function TextWithRoundRect(canvas, text, x, y, chipRects = []) {
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const padX = 3 * dpr;
  const padY = 2 * dpr;

  ctx.save();
  ctx.font = `${Math.round(11 * dpr)}px sans-serif`;
  const str = String(text);
  const m = ctx.measureText(str);
  const ascent = m.actualBoundingBoxAscent || 10 * dpr;
  const boxW = m.width + padX * 2;
  const boxH = ascent + (m.actualBoundingBoxDescent || 2 * dpr) + padY * 2;

  const margin = 4 * dpr;

  const rx = Math.min(x + margin, canvas.width - margin - boxW);
  const ry = Math.max(y - (boxH + margin), 0);

  const overlaps = chipRects.some((r) =>
    rx < r.x + r.w + margin &&
    rx + boxW + margin > r.x &&
    ry < r.y + r.h + margin &&
    ry + boxH + margin > r.y
  );
  if (overlaps) {
    ctx.restore();
    return;
  }
  chipRects.push({ x: rx, y: ry, w: boxW, h: boxH });

  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.roundRect(rx, ry, boxW, boxH, 3 * dpr);
  ctx.fillStyle = "#181818";
  ctx.fill();
  ctx.lineWidth = Math.max(1, dpr);
  ctx.strokeStyle = "#4e4e51";
  ctx.stroke();

  ctx.fillStyle = "#ccc";
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(str, rx + padX, ry + padY + ascent);
  ctx.restore();
}


var drag_draw_raf = null;
const activePointers = new Map();
var pinch_startDist = null;
var pinch_origin_zf = 1;
var pinch_anchor = 0;

//2本指ピンチの距離とキャンバス内中点比率(0..1)を取得
function getPinchState(el) {
  const [p1, p2] = [...activePointers.values()];
  const dist = p1.x - p2.x;
  const rect = el.getBoundingClientRect();
  const midX = (p1.x + p2.x) / 2;
  const midRatio = rect.width > 0 ? clip((midX - rect.left) / rect.width, 0, 1) : 0.5;
  return { dist, midRatio };
}

let touchCursorWrap = null;

function updateCursorAt(wrapper, clientX, clientY) {
  const axis = wrapper?.dataset?.axis;
  const cvs = axes[axis]?.cursorCanvas;
  if (!cvs) return;
  const rect = cvs.getBoundingClientRect();
  cursorState = {
    axis,
    ratioX: clip((clientX - rect.left) / rect.width, 0, 1),
    ratioY: clip((clientY - rect.top) / rect.height, 0, 1),
  };
  drawCursorLine();
}

//キャンバスドラッグ状態の終了処理
function endCanvasDrag(e) {
  const isTouchEnd = e?.type === "pointerup" && e.pointerType !== "mouse" && activePointers.size === 1 && touchCursorWrap;
  const endedWrap = touchCursorWrap;
  if (e && e.pointerId !== undefined) {
    activePointers.delete(e.pointerId);
  } else {
    activePointers.clear();
  }
  if (activePointers.size < 2) pinch_startDist = null;
  if (activePointers.size === 1) {
    const [remaining] = activePointers.values();
    drag_startX = remaining.x;
    origin_scroll = x_scroll;
  } else if (activePointers.size === 0) {
    drag_startX = null;
    touchCursorWrap = null;
    document.body.classList.remove("grabbing");
    if (isTouchEnd) updateCursorAt(endedWrap, e.clientX, e.clientY);
  }
}

//横ズーム中のキャンバスドラッグ・ピンチによる時間操作処理
function pointermove(e) {
  if (activePointers.has(e.pointerId)) {
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  }
  if (activePointers.size === 2 && pinch_startDist > 10) {
    //ピンチインズーム
    var el = document.querySelector(".cvs_outer canvas");
    if (!el || !el.offsetWidth) return;
    const { dist, midRatio } = getPinchState(el);
    const scale = dist / pinch_startDist;
    const len = (typeof view_sample_num !== "undefined" && view_sample_num > 0) ? view_sample_num : sample_num;
    const new_zf = clip(pinch_origin_zf / scale, 2 / len, 1);
    xzoomfactor = new_zf;
    x_scroll = clip(pinch_anchor - new_zf * midRatio, 0, 1 - new_zf);
    document.getElementById("set-h-zoom").value = 1 - new_zf;
    if (drag_draw_raf === null) {
      drag_draw_raf = requestAnimationFrame(() => {
        drag_draw_raf = null;
        draw_graphs();
      });
    }
  } else if (drag_startX !== null && xzoomfactor !== 1) {
    if (e.pointerType === "mouse" && e.buttons === 0) {
      endCanvasDrag();
      return;
    }
    var el = document.querySelector(".cvs_outer canvas");
    var curr_x = e.clientX;
    if (!el || !el.offsetWidth || curr_x === undefined) return;
    const moved_pix = -(curr_x - drag_startX);//反転
    const moved_ratio = (moved_pix / el.offsetWidth) * xzoomfactor;
    const new_x_tmp = origin_scroll + moved_ratio;
    x_scroll = clip(new_x_tmp, 0, 1 - xzoomfactor);
    if (new_x_tmp < 0 || (1 - xzoomfactor) < new_x_tmp) {
      //限界までスクロールしたら起点を更新して、即座に逆方向スクロールできるように
      drag_startX = curr_x;
      origin_scroll = x_scroll;
    }
    if (drag_draw_raf === null) {
      drag_draw_raf = requestAnimationFrame(() => {
        drag_draw_raf = null;
        draw_graphs();
      });
    }
  } else if (e.pointerType === "mouse") {
    //十字線
    const wrapper = e.target?.closest?.(".cvs_wrap");
    if (wrapper) {
      updateCursorAt(wrapper, e.clientX, e.clientY);
    } else {
      clearCursorLines();
    }
  }
}

//最上位桁で切り上げ（縦軸最大値の丸め用）
function MathCeilToMaxDigit(a) {
  if (a === 0) return 0;

  var c = 10 ** (Math.floor(Math.log10(Math.abs(a))));//aと同じ桁数で正の10のべき乗の数
  return Math.ceil(Number((a / c).toPrecision(12))) * c; //この行のMath.roundをMath.floorにすれば切り捨て、Math.ceilにすれば切り上げになる
}

//最上位桁の数字を取得（縦軸目盛の本数決定用）
function GetMaxDigit(a) {
  if (a === 0) return 0;

  var c = 10 ** (Math.floor(Math.log10(Math.abs(a))));//aと同じ桁数で正の10のべき乗の数
  return Math.floor(Number((a / c).toPrecision(12)));
}

//
//   信号処理・FFT
//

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

//気象庁 速度波形用ローカットフィルタ（カットオフ周期5秒 = 0.2Hz, 3次バターワースHPF）
//参考：https://www.jma.go.jp/jma/kishou/know/jishin/kyoshin/kaisetsu/calc_wave.html
function jma_lowcut(freq) {
  if (freq <= 0) return 0;
  const u = (0.2 / freq) ** 3;
  return 1 / Math.sqrt(1 + u * u);
}

//非ゼロ区間の平均値を引いてDC成分除去
function DCRemoval(data, trim = 0) {
  data = Array.from(data);
  if (data.length === 0) return data;
  var start_num = 0;
  for (var i = 0; i < data.length; i++) {
    if (data[i] !== 0) {
      start_num = i;
      break;
    }
  }

  const useTrim = trim > 0 && data.length > start_num + trim * 2;
  const meanStart = useTrim ? start_num + trim : start_num;
  const meanEnd = useTrim ? data.length - trim : data.length;

  var mean = 0;
  for (var i = meanStart; i < meanEnd; i++) {
    mean += data[i];
  }
  mean /= (meanEnd - meanStart);
  for (var i = start_num; i < data.length; i++) {
    data[i] -= mean;
  }

  return data;
}

//FFT→周波数領域フィルタ乗算→IFFTによる波形フィルタリング
function filter_wave(acc, filter_func) {
  var fft_len = FFT_num;
  while (fft_len < acc.length) fft_len *= 2;
  const real = new Float64Array(fft_len);
  const imag = new Float64Array(fft_len);
  for (let i = 0; i < acc.length; i++) real[i] = acc[i];

  transform(real, imag);

  for (let i = 0; i < fft_len; i++) {
    const i_tmp = (i > fft_len / 2) ? (fft_len - i) : i;
    const freq = i_tmp * sampling_freq / fft_len;
    const filter = filter_func(freq);
    real[i] *= filter;
    imag[i] *= filter;
  }

  inverseTransform(real, imag);

  const out = new Array(acc.length);
  for (let i = 0; i < acc.length; i++) out[i] = real[i] / fft_len;
  return out;
}

//Smoothstep
function smoothstep(edge0, edge1, x) {
  const t = clip((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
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
      acc_f.r.push(Math.hypot(acc_f.x[i], acc_f.y[i], acc_f.z[i]));
    }
    var acc_s = acc_f.r.sort((a, b) => b - a);
    var idx = Math.round(0.3 * sampling_freq) - 1;
    if (acc_s.length <= idx) return NaN;
    var a = acc_s[idx];
    if (!Number.isFinite(a) || a <= 0) return NaN;
    var Int = 2 * Math.log10(a) + 0.94;
    Int = Math.trunc(Math.round(Int * 100) / 10) / 10;//小数第３位を四捨五入し、小数第２位を切り捨て

    if (Int < -10 || 100 < Int) return NaN;
    return Int;
  } catch (err) {
    return NaN;
  }
}

//気象庁計測震度用の周波数特性フィルタ（ハイカット・ローカット・周期効果）
function filterFunc_jmaint(freq) {
  if (freq === 0) return 0;//直流成分は除去する(後のFCがZeroDivisionにならないよう、例外処理する)
  var FH = 1 / Math.sqrt(1 + 0.694 * (freq / 10) ** 2 + 0.241 * (freq / 10) ** 4 + 0.0557 * (freq / 10) ** 6 + 0.009664 * (freq / 10) ** 8 + 0.00134 * (freq / 10) ** 10 + 0.000155 * (freq / 10) ** 12);
  var FL = Math.sqrt(1 - Math.exp(-((freq / 0.5) ** 3)));
  var FC = Math.sqrt(1 / freq);
  return FH * FL * FC;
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
function clip(val, min, max) {
  return Math.min(max, Math.max(min, val))
}
function arrayMax(arr) {
  if (!arr || arr.length === 0) return 0;
  let max = arr[0];
  for (let i = 1; i < arr.length; i++) {
    if (arr[i] > max) max = arr[i];
  }
  return max;
}
function lerp(x0, y0, x1, y1, x) {
  if (x1 == x0) return y0;
  return y0 + (y1 - y0) * (x - x0) / (x1 - x0);
}