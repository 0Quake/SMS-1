var record_threshold = 99;
var Suspended = true;
var acc = null;
var acc_d = null;
var recording = false;
var manualRecording = false;
var autoRecordBlocked = false;
var recordStartTime = null;
var postTriggerEndTime = null;

var groupData_to_draw;

let ctrlGroup = null; // 保存・削除ダイアログの対象グループ
let needsReload = false;
let pendingIdbWrites = 0;

var dialog_dataControl = document.getElementById("dialog_dataControl");
var dialog_headerMenu = document.getElementById("dialog_headerMenu");


//
//   初期化・イベント登録
//

//閾値復元・起動時DB読込・録画ボタン・ダイアログ等のイベント登録
function initLogger() {
  var localThresh = localStorage.getItem('logger_threshold_shindo');
  if (localThresh !== null) {
    update_record_threshold(localThresh);
  }

  window.addEventListener("load", loadWindow);

  document.getElementById("change_threshold").addEventListener("click", function () {
    var val = window.prompt("新しい閾値を入力してください。\nこの震度を超えているとき、データを記録します。", record_threshold);
    if (val === null) return;
    var res = update_record_threshold(val);
    if (!res) {
      alert("不正な入力のため無視されました。半角数字で入力してください。");
    }
  });

  document.getElementById("rec_btn").addEventListener("click", function () {
    if (Suspended || !wsConnected) return;
    if (recording) {
      stopRecording(!manualRecording);
    } else {
      manualRecording = true;
      autoRecordBlocked = false;
      recording = true;
      update_status();
      idb_add();
    }
  });

  document.getElementById("power_btn").addEventListener("click", function () {
    Suspended = !Suspended;
    if (Suspended) {
      stopRecording(false);
    } else {
      update_status();
    }
  });

  document.getElementById("header_menu_btn").addEventListener("click", function (e) {
    e.stopPropagation();
    openMenuDialog(dialog_headerMenu, this);
  });

  ["connect", "disconnect"].forEach(function (id) {
    document.getElementById(id).addEventListener("click", function () {
      dialog_headerMenu.close();
    });
  });

  document.getElementById("removeAll").addEventListener("click", function (e) {
    e.stopPropagation();
    dialog_headerMenu.close();
    if (prompt("すべての記録データを削除しますか？\n削除する場合「Remove」と入力してください。") == "Remove") {
      const DBDeleteRequest = window.indexedDB.deleteDatabase("WaveformDatabase");

      DBDeleteRequest.onerror = (event) => {
        console.error("削除エラー");
      };

      DBDeleteRequest.onblocked = (event) => {
        alert("他のタブ等でデータベースが使用中のため削除できませんでした。");
      };

      DBDeleteRequest.onsuccess = (event) => {
        packBuff.forEach(function (p) { p.recorded = false; });
        loadWindow();
      };
    }
  });

  // ダイアログが閉じたらクリーンアップ（backdropクリックやEscで閉じた時も発火する）
  dialog_dataControl.addEventListener('close', () => {
    if (needsReload && !document.getElementById("waveform_view").open) {
      needsReload = false;
      loadWindow();
    }
  });
  document.getElementById("waveform_view").addEventListener('close', () => {
    graph_source = null;
    if (needsReload && !dialog_dataControl.open) {
      needsReload = false;
      loadWindow();
    }
  });

  document.getElementById("di_close").addEventListener("click", function () {
    document.getElementById("waveform_view").close();
  });
  document.getElementById("view_menu").addEventListener("click", function (e) {
    e.stopPropagation();
    if (groupData_to_draw) openDataControlMenu(this, groupData_to_draw);
  });

  document.getElementById("record_memo").addEventListener("input", function () {
    document.getElementById("memo_status").textContent = "編集中";
  });

  document.getElementById("record_memo").addEventListener("change", function () {
    if (!groupData_to_draw) return;
    var targetGroup = groupData_to_draw;
    var savedValue = this.value;
    targetGroup.memo = savedValue;
    document.getElementById("memo_status").textContent = "保存中";
    saveGroupMeta(targetGroup, function () {
      if (groupData_to_draw === targetGroup && document.getElementById("record_memo").value === savedValue) {
        document.getElementById("memo_status").textContent = "保存済";
      }
    });
  });

  if (!('closedBy' in HTMLDialogElement.prototype)) {
    ["dialog_dataControl", "dialog_headerMenu", "waveform_view"].forEach(function (id) {
      const dlg = document.getElementById(id);
      let pressedOutside = false;
      const isOutside = (e) => {
        const r = dlg.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      dlg.addEventListener("pointerdown", function (e) {
        pressedOutside = isOutside(e);
      });
      dlg.addEventListener("pointerup", function (e) {
        if (pressedOutside && isOutside(e)) {
          e.stopPropagation();
          this.close();
        }
        pressedOutside = false;
      });
    });
  }

  document.querySelector(".d_rename").addEventListener("click", function (e) {
    e.stopPropagation();
    dialog_dataControl.close();
    if (ctrlGroup) {
      var name = prompt("計測データの名前を入力", ctrlGroup.name || "");
      if (name !== null) {
        ctrlGroup.name = name;
        if (groupData_to_draw === ctrlGroup) {
          document.getElementById("view_ttl").textContent = `波形ビュー：${ctrlGroup.name || "名称未設定"}`;
        }
        saveGroupMeta(ctrlGroup);
      }
    }
  });
  document.querySelector(".d_del").addEventListener("click", function (e) {
    e.stopPropagation();
    dialog_dataControl.close();
    if (ctrlGroup && deleteGroup(ctrlGroup)) {
      document.getElementById("waveform_view").close();
    }
  });
  document.querySelector(".d_dl").addEventListener("click", function (e) {
    e.stopPropagation();
    if (ctrlGroup) saveGroup(ctrlGroup);

    dialog_dataControl.close();
  });

  window.addEventListener("scroll", function () {
    if (dialog_dataControl.open) {
      dialog_dataControl.close();
    }
    if (dialog_headerMenu.open) {
      dialog_headerMenu.close();
    }
  });
}
initLogger();

//
//   ロガー記録制御
//

//記録開始震度の閾値を検証してlocalStorage・表示へ反映
function update_record_threshold(val) {
  if (!isFinite(val)) return false;
  if (val === null || String(val).trim() === "") {
    return false;
  }

  record_threshold = Number(Number(val).toFixed(1));
  localStorage.setItem('logger_threshold_shindo', record_threshold.toFixed(1));
  document.getElementById("status_threshold").textContent = record_threshold.toFixed(1);
  return true;
}

//記録状態を停止し、必要なら自動フック抑止と一覧再読込を行う
function stopRecording(blockAuto) {
  var wasRecording = recording;
  recording = false;
  manualRecording = false;
  postTriggerEndTime = null;
  autoRecordBlocked = Boolean(blockAuto);
  update_status();
  if (wasRecording && pendingIdbWrites === 0) refreshListIfIdle();
}

//接続状態変化時に記録停止とボタン表示更新を行う
function onConnectionChange(connected) {
  if (!connected) {
    stopRecording(false);
  } else {
    update_status();
  }
}

//録画ボタン・電源ボタンのアイコン・ツールチップ・ステータス表示を更新
function update_status() {
  var recBtn = document.getElementById("rec_btn");
  var powerBtn = document.getElementById("power_btn");
  var status = document.getElementById("status");
  var statusTextEl = document.getElementById("status_main");
  var bufferNotificationEl = document.getElementById("status_buffer");
  var recLabel;
  var statusText;
  var bufferText = "";
  var powerLabel = Suspended ? "ロガーOFF" : "ロガーON";
  var isActiveRec = !Suspended && wsConnected && recording;

  recBtn.classList.remove("rec", "pause");
  recBtn.classList.add(isActiveRec ? "rec" : "pause");
  recBtn.disabled = Suspended || !wsConnected;
  powerBtn.classList.remove("on", "off");
  powerBtn.classList.add(Suspended ? "off" : "on");

  if (Suspended) {
    recLabel = "記録開始（ロガーOFFのため無効）";
    statusText = "記録停止中";
  } else if (!wsConnected) {
    recLabel = "記録開始（未接続のため無効）";
    statusText = "自動記録待機中";
  } else if (recording) {
    if (!recordStartTime) recordStartTime = Date.now();
    var sec = Math.floor((Date.now() - recordStartTime) / 1000);
    var mm = String(Math.floor(sec / 60)).padStart(2, "0");
    var ss = String(sec % 60).padStart(2, "0");
    recLabel = manualRecording ? "記録中：クリックで停止" : "記録中：クリックで次回検知まで停止";
    statusText = `記録中（${mm}:${ss}）`;
    if (!manualRecording && postTriggerEndTime) {
      var rem = Math.max(0, Math.ceil((postTriggerEndTime - Date.now()) / 1000));
      bufferText = `バッファ記録中：${String(rem).padStart(2, "0")}s`;
    }
  } else {
    recLabel = "待機中：クリックで手動記録を開始";
    statusText = "自動記録待機中";
  }

  if (!isActiveRec) recordStartTime = null;
  status.setAttribute("aria-live", isActiveRec ? "off" : "polite");
  if (statusTextEl && statusTextEl.textContent !== statusText) statusTextEl.textContent = statusText;
  if (bufferNotificationEl && bufferNotificationEl.textContent !== bufferText) bufferNotificationEl.textContent = bufferText;
  recBtn.setAttribute("aria-label", recLabel);
  if (recBtn.disabled) {
    recBtn.removeAttribute("title");
  } else {
    recBtn.title = recLabel;
  }
  powerBtn.title = powerLabel;
  powerBtn.setAttribute("aria-label", powerLabel);
}

//受信バッファから3軸加速度・DC除去を更新し代表値・録画判定へ渡す
function update_view() {
  acc = null;
  if (packBuff.length > 0) {
    acc = { x: [], y: [], z: [] };
    packBuff.forEach(function (packet) {
      var data = getDecodedPacket(packet);
      if (!data) return;
      acc.x.push(...data.x);
      acc.y.push(...data.y);
      acc.z.push(...data.z);
    });
  }

  //各軸 加速度DC除去
  acc_d = null;
  if (acc) {
    acc_d = {
      x: DCRemoval(acc.x),
      y: DCRemoval(acc.y),
      z: DCRemoval(acc.z)
    };
  }

  if (last_recDate) {
    update_representative_value();
  }
}

//現在の計測震度を算出し閾値超過かつ待機解除中ならIndexedDBへ記録（200ms間引き）
var update_representative_value = throttle(function () {
  var Int = calc_shindo();
  document.getElementById("status_shindo").textContent = Number.isFinite(Int) ? Int.toFixed(1) : "-";

  //JMA震度計算
  var kaikyu = shindo_kaikyu(Int);
  var shindoEl = document.getElementById("shindo");
  document.getElementById("shindo_val").textContent = kaikyu;
  shindoEl.setAttribute("aria-label", `現在の震度 ${shindoLabel[kaikyu] || kaikyu}`);
  shindoEl.style.background = shindoColor[kaikyu].background;
  shindoEl.style.color = shindoColor[kaikyu].color;

  current_int = Int;
  packBuff.forEach(function (p) {
    if (!p.recorded && (p.int === -999 || Number.isNaN(p.int))) {
      p.int = current_int;
    }
  });
  if (packBuff.length > 0) packBuff.at(-1).int = current_int;

  var prevRecording = recording;
  var aboveThreshold = Int >= record_threshold;
  if (!aboveThreshold) {
    autoRecordBlocked = false;
  }

  var now = Date.now();
  if (aboveThreshold) {
    postTriggerEndTime = null;
  } else if (recording && !manualRecording && !postTriggerEndTime) {
    postTriggerEndTime = now + 60000;
  }

  var postTriggerActive = Boolean(postTriggerEndTime && now < postTriggerEndTime);
  if (postTriggerEndTime && now >= postTriggerEndTime) {
    postTriggerEndTime = null;
  }

  var autoRecordActive = (aboveThreshold || postTriggerActive) && !autoRecordBlocked;
  recording = !Suspended && wsConnected && (manualRecording || autoRecordActive);
  update_status();
  if (recording) {
    idb_add();
  } else if (prevRecording && pendingIdbWrites === 0) {
    refreshListIfIdle();
  }
}, 200);

//ダイアログが開いていなければ一覧を再読込、開いていれば閉じた後に再読込を予約
function refreshListIfIdle() {
  if (!dialog_dataControl.open && !document.getElementById("waveform_view").open) {
    needsReload = false;
    loadWindow();
  } else {
    needsReload = true;
  }
}

//
//   IndexedDB 操作
//

//IndexedDB(WaveformDatabase)を開きStore1・GroupMeta初期化後にコールバックを実行
function openWaveformDB(onSuccess, onVersionChange, onError) {
  const openRequest = indexedDB.open("WaveformDatabase", 3);
  openRequest.onupgradeneeded = (e) => {
    const _db = e.target.result;
    _db.onerror = (e) => {
      console.warn("DB読み込み失敗", e);
    };
    if (!_db.objectStoreNames.contains("Store1")) {
      const objectStore = _db.createObjectStore("Store1", { keyPath: "uid" });
      objectStore.transaction.oncomplete = function (_e) {
        //console.log("ObjectStore 作成完了");
      };
    }
    if (!_db.objectStoreNames.contains("GroupMeta")) {
      _db.createObjectStore("GroupMeta", { keyPath: "headUid" });
    }
  };
  openRequest.onerror = (e) => {
    console.error(e);
    if (onError) onError(e);
  };
  openRequest.onsuccess = (_e1) => {
    const _iDB = _e1.target.result;
    _iDB.onversionchange = () => {
      _iDB.close();
      if (onVersionChange) onVersionChange();
    };
    onSuccess(_iDB);
  };
}

//未保存パケットをIndexedDBへ追記し一覧を再描画
function idb_add() {
  var dataToRec = packBuff.filter(function (p) {
    return !p.recorded;
  });
  if (dataToRec.length === 0) return;
  dataToRec.forEach(function (_addObj) { _addObj.recorded = true; });


  pendingIdbWrites++;
  openWaveformDB((_iDB) => {
    addSomeRecord(_iDB);
  }, () => {
    pendingIdbWrites = Math.max(0, pendingIdbWrites - 1);
    alert("DBが更新されたためクローズしました。");
  }, () => {
    pendingIdbWrites = Math.max(0, pendingIdbWrites - 1);
    dataToRec.forEach(function (_addObj) { _addObj.recorded = false; });
  });

  function addSomeRecord(_iDb) {
    const _tx = _iDb.transaction(["Store1"], "readwrite");
    const _objStr = _tx.objectStore("Store1");

    dataToRec.forEach(function (_addObj) {
      const _dbReq = _objStr.put(_addObj);
      _dbReq.onsuccess = (_e) => {/* console.log(_e); console.log(`登録成功:${_addObj.uid}`);*/ };
      _dbReq.onerror = (_e) => { /*console.log("保存失敗 or 保存済", _e); */ };
    });
    _tx.oncomplete = () => {
      _iDb.close();
      pendingIdbWrites = Math.max(0, pendingIdbWrites - 1);
      if (!recording && pendingIdbWrites === 0) {
        refreshListIfIdle();
      }
    };
    _tx.onerror = _tx.onabort = () => {
      pendingIdbWrites = Math.max(0, pendingIdbWrites - 1);
      dataToRec.forEach(function (_addObj) { _addObj.recorded = false; });
      _iDb.close();
    };
  }
}

//IndexedDBから全記録パケットとメタデータを取得し一覧を描画
function loadWindow() {
  openWaveformDB((_iDB) => {
    let packetsRes;
    let metaRes;
    const _tx = _iDB.transaction(["Store1", "GroupMeta"]);
    _tx.objectStore("Store1").getAll().onsuccess = (_e) => {
      packetsRes = _e.target.result;
    };
    _tx.objectStore("GroupMeta").getAll().onsuccess = (_e) => {
      metaRes = _e.target.result;
    };
    _tx.oncomplete = () => {
      _iDB.close();
      if (Array.isArray(packetsRes)) {
        const metaMap = new Map();
        if (Array.isArray(metaRes)) {
          metaRes.forEach(function (m) {
            metaMap.set(m.headUid, m);
          });
        }
        drawItem(packetsRes, metaMap);
        return;
      }
      console.warn("リスト取得失敗");
    };
  });
}

//指定グループの名前・メモをIndexedDB(GroupMeta)へ保存
function saveGroupMeta(group, onComplete) {
  if (!group || group.headUid === undefined) return;
  openWaveformDB((_iDB) => {
    const _tx = _iDB.transaction(["GroupMeta"], "readwrite");
    const _metaStore = _tx.objectStore("GroupMeta");
    if (group.name || group.memo) {
      _metaStore.put({
        headUid: group.headUid,
        name: group.name || "",
        memo: group.memo || ""
      });
    } else {
      _metaStore.delete(group.headUid);
    }
    _tx.oncomplete = () => {
      _iDB.close();
      if (onComplete) onComplete();
      refreshListIfIdle();
    };
  });
}

//指定グループの全パケットとメタデータをIndexedDBから削除し一覧を再描画
function deleteGroup(group) {
  if (confirm("削除しますか？")) {
    needsReload = false;
    dialog_dataControl.close();
    openWaveformDB((_iDB) => {
      const _tx = _iDB.transaction(["Store1", "GroupMeta"], "readwrite");
      const _objStore = _tx.objectStore("Store1");
      group.packets.forEach(function (packet) {
        const _dbReq = _objStore.delete(packet.uid);
        _dbReq.onsuccess = (_e) => {
          console.warn("削除成功");
        };
        _dbReq.onerror = (_e) => {
          console.log("削除失敗 or 削除済");
        };
      });
      if (group.headUid !== undefined) {
        _tx.objectStore("GroupMeta").delete(group.headUid);
      }
      _tx.oncomplete = () => {
        _iDB.close();
        loadWindow();
      };
    });
    return true;
  }
  return false;
}

//
//   データ一覧・波形ビュー
//

//グループ内のパケットを結合し開始/終了時刻・最大震度を算出
function process_groups(group) {

  var groupData = {
    x: [],
    y: [],
    z: [],
    length: 0,
    startDate: 0,
    endDate: 0,
    maxInt: -99,
  };
  group.packets.forEach(function (packet) {
    groupData.x.push(...packet.decoded.x);
    groupData.y.push(...packet.decoded.y);
    groupData.z.push(...packet.decoded.z);

    if (typeof packet.int === "number" && Number.isFinite(packet.int) && packet.int > -10) {
      groupData.maxInt = Math.max(groupData.maxInt, packet.int);
    }
  });

  groupData.length = groupData.x.length;
  var firstPkt = group.packets[0].decoded;
  var lastPkt = group.packets.at(-1).decoded;
  groupData.startDate = new Date(Number(firstPkt.reportDate));
  groupData.endDate = new Date(Number(lastPkt.reportDate) + (lastPkt.length / sampling_freq) * 1000);

  return groupData;
}

//保存済みパケットを時系列ソートしprev_uidの連続性でイベント単位にグループ化
function groupPackets(_resArr, metaMap) {
  _resArr = _resArr.sort((a, b) => a.receiveDate - b.receiveDate || a.uid - b.uid);//時系列ソート
  var groups = [];
  var prevPacket = null;
  _resArr.forEach(function (packet) {
    packet.decoded = decode_packet(packet.body);
    if (!packet.decoded) return;

    if (packet.prev_uid && prevPacket && packet.prev_uid === prevPacket.uid) {
      groups.at(-1).packets.push(packet);
    } else {
      groups.push({
        packets: [packet]
      });
    }
    prevPacket = packet;
  });


  groups.forEach(function (group) {
    group.headUid = group.packets[0].uid;
    var meta = metaMap ? metaMap.get(group.headUid) : null;
    group.name = meta ? meta.name : "";
    group.memo = meta ? meta.memo : "";
    group.decoded = process_groups(group);
  });

  return groups;
}

//IndexedDBから読み込んだ記録一覧を日付見出し付きでDOM描画
function drawItem(_resArr, metaMap) {
  var groups = groupPackets(_resArr, metaMap);

  document.getElementById("items").replaceChildren();
  if (groups.length === 0) {
    document.getElementById("items").textContent = "データがありません。";
    return;
  }
  var prevDate = "";
  var currentList = null;

  groups.reverse().forEach(function (group) {
    var dateStr = group.decoded.startDate.toLocaleDateString("ja-jp");
    if (prevDate !== dateStr) {
      var h2 = document.createElement("h2");
      h2.textContent = `${dateStr} のデータ`;
      document.getElementById('items').appendChild(h2);

      currentList = document.createElement("ul");
      currentList.className = "record_list";
      document.getElementById('items').appendChild(currentList);

      prevDate = dateStr;
    }

    currentList.appendChild(createRecordElement(group));
  });
}

//コンテキストメニューダイアログをボタン位置基準で開く
function openMenuDialog(dlg, btn) {
  dlg.showModal();
  const rect = btn.getBoundingClientRect();
  const dlgRect = dlg.getBoundingClientRect();
  let top = rect.top;
  let left = rect.left - dlgRect.width;
  if (left < 5) left = rect.right; // 画面左端からはみ出る場合は右側に表示
  if (top + dlgRect.height > window.innerHeight - 5) top = window.innerHeight - dlgRect.height - 5; // 画面下端はみ出し防止
  dlg.style.top = `${top}px`;
  dlg.style.left = `${left}px`;
}

//操作メニューダイアログをボタン位置基準で開く
function openDataControlMenu(btn, group) {
  ctrlGroup = group;
  openMenuDialog(dialog_dataControl, btn);
}

//1イベント分のリスト行DOMをテンプレートから生成しメニュー・モーダルイベントを登録
function createRecordElement(group) {
  var template = document.getElementById('template1');
  var clone = template.content.cloneNode(true);

  var totalSec = Math.round(group.decoded.length / sampling_freq);
  var lenStr = `Len ${Math.floor(totalSec / 60)}m${String(totalSec % 60).padStart(2, '0')}s`;
  var stTimeStr = formatTimeCs(group.decoded.startDate);
  var edTimeStr = formatTimeCs(group.decoded.endDate);

  var name = group.name || "名称未設定";

  clone.querySelector(".d_title").textContent = name;
  clone.querySelector(".d_subtitle").textContent = `${stTimeStr}～${edTimeStr} (${lenStr})`;

  var kaikyu = shindo_kaikyu(group.decoded.maxInt);
  var maxIntEl = clone.querySelector(".maxInt");
  maxIntEl.textContent = kaikyu;
  maxIntEl.setAttribute("aria-label", `震度 ${shindoLabel[kaikyu] || kaikyu}`);
  var c = shindoColor[kaikyu];
  maxIntEl.style.background = c.background;
  maxIntEl.style.color = c.color;

  var menuBtn = clone.querySelector(".btn_menu");
  menuBtn.setAttribute("aria-label", `${name} の操作メニューを開く`);
  menuBtn.addEventListener("click", function (e) {
    e.stopPropagation();
    openDataControlMenu(this, group);
  });
  clone.querySelector(".record_open_btn").addEventListener("click", function () {
    openRecordView(group);
  });

  return clone;
}

//選択した記録イベントの加速度・DC除去・速度波形を準備し波形ビューモーダルを表示
function openRecordView(group) {
  var dec = group.decoded;
  var view_acc = {
    x: dec.x,
    y: dec.y,
    z: dec.z,
    r: []
  };
  var view_acc_d = {
    x: DCRemoval(dec.x),
    y: DCRemoval(dec.y),
    z: DCRemoval(dec.z),
    r: []
  };
  var view_vel_d = {
    x: DCRemoval(acc2vel(view_acc_d.x)),
    y: DCRemoval(acc2vel(view_acc_d.y)),
    z: DCRemoval(acc2vel(view_acc_d.z)),
    r: []
  };
  for (let i = 0; i < dec.x.length; i++) {
    view_acc.r.push(Math.hypot(view_acc.x[i], view_acc.y[i], view_acc.z[i]));
    view_acc_d.r.push(Math.hypot(view_acc_d.x[i], view_acc_d.y[i], view_acc_d.z[i]));
    view_vel_d.r.push(Math.hypot(view_vel_d.x[i], view_vel_d.y[i], view_vel_d.z[i]));
  }
  groupData_to_draw = group;
  graph_source = {
    acc: view_acc,
    acc_d: view_acc_d,
    vel_d: view_vel_d,
    startDate: Number(dec.startDate),
    len: dec.x.length,
    cacheKey: Number(dec.startDate),
    isRealtime: false
  };

  document.getElementById("auto-v-max").checked = true;
  resetHzoom(false);

  document.getElementById("view_ttl").textContent = `波形ビュー：${group.name || "名称未設定"}`;

  var maxIntStr = group.decoded.maxInt > -10 ? `${shindo_kaikyu(group.decoded.maxInt)} (${group.decoded.maxInt.toFixed(1)})` : "? (-)";
  var meta = buildGroupMeta(group);
  var detailEl = document.getElementById("detail_content");
  detailEl.textContent = "";
  var appendLine = function (label, text, point) {
    detailEl.appendChild(document.createTextNode(label));
    if (point) {
      var a = document.createElement("a");
      var lat = point.lat.toFixed(7);
      var lon = point.lon.toFixed(7);
      a.href = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=17/${lat}/${lon}`;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = text;
      detailEl.appendChild(a);
    } else {
      detailEl.appendChild(document.createTextNode(text));
    }
    detailEl.appendChild(document.createElement("br"));
  };
  appendLine("記録時間：", `${formatDateTimeCs(group.decoded.startDate)}～${formatDateTimeCs(group.decoded.endDate)}`);
  appendLine("サンプル数：", `${group.decoded.length}`);
  appendLine("震度：", maxIntStr);
  appendLine("時刻ソース：", meta.timeSrcStr);
  appendLine("GNSS測位：", `${meta.fixCount}/${meta.totalPkts}`);
  appendLine("GNSS開始：", meta.gpsStartStr, meta.gpsStart);
  appendLine("GNSS終了：", meta.gpsEndStr, meta.gpsEnd);
  appendLine("GNSS平均：", meta.gpsAvgStr, meta.gpsAvg);
  document.getElementById("record_memo").value = group.memo || "";
  document.getElementById("memo_status").textContent = "";

  const dlg = document.getElementById("waveform_view");
  dlg.showModal();
  dlg.scrollTop = 0;
  draw_graphs();
}

//
//   CSV 出力
//

//指定グループをCSVファイルとしてダウンロード保存
function saveGroup(group) {
  var safeName = ((group.name || "").trim() || "名称未設定").replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "_");
  var fileName_d = `SMS-1_${group.decoded.startDate.toLocaleString("ja-jp").replace(/[\/ :]/g, "-")}_${safeName}.csv`;
  var fileName = prompt("保存するファイル名を指定", fileName_d);
  if (fileName) {
    if (!fileName.toLowerCase().endsWith(".csv")) fileName += ".csv";
    var csv = create_csv(group);
    if (!csv) return;

    let blob = new Blob([csv], { type: "text/csv" });
    let link = document.createElement("a");
    link.href = window.URL.createObjectURL(blob);
    link.download = fileName;
    link.click();
    setTimeout(() => window.URL.revokeObjectURL(link.href), 1000);
  }
}

//グループのメタデータ・GNSS集計を生成（詳細表示・CSV出力共通）
function buildGroupMeta(g) {
  var stDate = g.decoded.startDate;
  var endDate = g.decoded.endDate;
  var sid = g.packets[0].decoded.sid;
  var maxInt = g.decoded.maxInt > -10 ? g.decoded.maxInt : "-";

  // GNSS 集計（有効パケットのみ対象、未測位時は 0/0/0）
  var totalPkts = g.packets.length;
  var fixPkts = g.packets.filter(function (p) { return p.decoded && p.decoded.gpsFix; });
  var hasGpsTime = g.packets.some(function (p) { return p.decoded && p.decoded.timeSource === 1; });
  var timeSrcStr = hasGpsTime ? "GNSS" : "RTC";
  var fmtGps = function (lat, lon, alt) { return `${lat.toFixed(7)}/${lon.toFixed(7)}/${alt.toFixed(3)}`; };
  var gpsStartStr = "0/0/0";
  var gpsEndStr = "0/0/0";
  var gpsAvgStr = "0/0/0";
  var gpsStart = null;
  var gpsEnd = null;
  var gpsAvg = null;
  if (fixPkts.length > 0) {
    var fp = fixPkts[0].decoded;
    var lp = fixPkts.at(-1).decoded;
    var sumLat = 0, sumLon = 0, sumAlt = 0;
    fixPkts.forEach(function (p) {
      sumLat += p.decoded.lat;
      sumLon += p.decoded.lon;
      sumAlt += p.decoded.alt;
    });
    gpsStart = { lat: fp.lat, lon: fp.lon, alt: fp.alt };
    gpsEnd = { lat: lp.lat, lon: lp.lon, alt: lp.alt };
    gpsAvg = { lat: sumLat / fixPkts.length, lon: sumLon / fixPkts.length, alt: sumAlt / fixPkts.length };
    gpsStartStr = fmtGps(gpsStart.lat, gpsStart.lon, gpsStart.alt);
    gpsEndStr = fmtGps(gpsEnd.lat, gpsEnd.lon, gpsEnd.alt);
    gpsAvgStr = fmtGps(gpsAvg.lat, gpsAvg.lon, gpsAvg.alt);
  }

  return {
    timeSrcStr: timeSrcStr,
    fixCount: fixPkts.length,
    totalPkts: totalPkts,
    gpsStartStr: gpsStartStr,
    gpsEndStr: gpsEndStr,
    gpsAvgStr: gpsAvgStr,
    gpsStart: gpsStart,
    gpsEnd: gpsEnd,
    gpsAvg: gpsAvg,
    csvCol1: `sensor_id:#${sid}; sampling_frequency:${sampling_freq}Hz; data_length:${g.decoded.length}; data_start:${formatDateTimeCs(stDate)}; data_end:${formatDateTimeCs(endDate)}; Intensity:-; MaxIntensity:${maxInt}; time_source:${timeSrcStr}; gps_fix:${fixPkts.length}/${totalPkts}; gps_start:${gpsStartStr}; gps_end:${gpsEndStr}; gps_avg:${gpsAvgStr};`
  };
}

//グループ波形データからヘッダ付きCSV文字列を生成
function create_csv(g) {
  try {
    var meta = buildGroupMeta(g);
    var col1 = meta.csvCol1;
    if (/[",\r\n]/.test(col1)) {
      col1 = `"${col1.replace(/"/g, '""')}"`;
    }

    var name = (g.name || "").trim() || "名称未設定";
    var memo = g.memo || "";
    var metaCol = `name:${name}; memo: ${memo};`;
    if (/[",\r\n]/.test(metaCol)) {
      metaCol = `"${metaCol.replace(/"/g, '""')}"`;
    }

    var csv = [];
    csv.push(`${col1},${metaCol}`);
    csv.push("x_acceleration[gal],y_acceleration[gal],z_acceleration[gal]");

    for (let i = 0; i < g.decoded.x.length; i++) {
      csv.push([g.decoded.x[i].toFixed(3), g.decoded.y[i].toFixed(3), g.decoded.z[i].toFixed(3)].join(","));
    }
    return csv.join("\n");
  } catch (err) {
    alert("書き出しに失敗しました。");
    return null;
  }
}
