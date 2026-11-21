        var record_threshold = 99;
        function update_record_threshold(val) {
            if (!isFinite(val)) return false;
            if (val === null || val.trim() === "") return false;

            record_threshold = Number(val).toFixed(1);
            localStorage.setItem('logger_threshold_shindo', record_threshold)
            document.getElementById("d_threshold").innerText = record_threshold;
            return true;
        }

        var localThresh = localStorage.getItem('logger_threshold_shindo');
        if (localThresh !== null) update_record_threshold(localThresh);

        document.getElementById("change_threshold").addEventListener("click", function () {
            var val = window.prompt("新しい閾値を入力してください。\nこの震度を超えているとき、データを記録します。", record_threshold);
            var res = update_record_threshold(val);
            if (!res) alert("不正な入力のため無視されました。半角数字で入力してください。")
        });

        var Suspended = true;
        document.getElementById("rec_btn").addEventListener("click", function () {
            Suspended = !Suspended;
            if (Suspended) recording = false;
            update_status();
        });
        function update_status() {
            var btn = document.getElementById("rec_btn");
            var status = document.getElementById("status");
            btn.classList.remove("rec", "pause", "stop");
            if (recording) {
                btn.classList.add("rec");
                btn.title = "記録中：クリックして停止"
                status.innerText = "記録記録中";
            } else if (!Suspended) {
                btn.classList.add("pause");
                btn.title = "待機中：クリックして停止"
                status.innerText = "記録待機中";
            } else {
                btn.classList.add("stop");
                btn.title = "停止中：クリックして開始"
                status.innerText = "記録停止中";
            }
        }

        var acc = null;
        var acc_d = null;
        function update_view() {
            acc = null;
            if (packBuff.length > 0) {
                acc = { x: [], y: [], z: [] };
                packBuff.forEach(function (packet) {
                    var data = decode_packet(packet.body);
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

            if (last_recDate) update_representative_value();
        }

        var current_int = -999;
        var recording = false;
        var update_representative_value = throttle(function () {
            var Int = calc_shindo();
            document.getElementById("d_obsint").innerText = (Int || Int == 0) ? Int.toFixed(1) : "-";

            //JMA震度計算
            var kaikyu = shindo_kaikyu(Int);
            document.getElementById("shindo_val").innerText = kaikyu
            document.getElementById("shindo").style.background = shindoColor[kaikyu].background;
            document.getElementById("shindo").style.color = shindoColor[kaikyu].color;

            current_int = Int;

            recording = Int >= record_threshold && !Suspended;
            update_status();
            if (recording) {
                idb_add();
            }
        }, 300)

        function idb_add() {
            var dataToRec = packBuff.filter(function (p) {
                return !p.recorded
            })
            if (dataToRec.length == 0) return;

            const openRequest = indexedDB.open("WaveformDatabase", 2);
            openRequest.onupgradeneeded = (e) => {
                const _db = e.target.result;
                _db.onerror = (e) => {
                    console.warn("DB読み込み失敗", e);
                }
                if (!_db.objectStoreNames.contains("Store1")) {
                    const objectStore = _db.createObjectStore("Store1", { keyPath: "uid" });
                    objectStore.transaction.oncomplete = function (_e) {
                        //console.log("ObjectStore 作成完了");
                    }
                }
            }

            openRequest.onerror = (e) => {
                console.error(e);
            }

            openRequest.onsuccess = (_e1) => {
                const _iDB = _e1.target.result;
                _iDB.onversionchange = () => {
                    _iDB.close();
                    alert("DBが更新されたためクローズした。");
                };

                addSomeRecord(_iDB);
            }

            function addSomeRecord(_iDb) {
                const _tx = _iDb.transaction(["Store1"], "readwrite");
                const _objStr = _tx.objectStore("Store1");

                dataToRec.forEach(function (_addObj) {
                    _addObj.recorded = true
                    const _dbReq = _objStr.add(_addObj);
                    _dbReq.onsuccess = (_e) => {/* console.log(_e); console.log(`登録成功:${_addObj.uid}`);*/ };
                    _dbReq.onerror = (_e) => { /*console.log("保存失敗 or 保存済", _e); */ };
                })
                _tx.oncomplete = () => {
                    _iDb.close();
                    loadWindow();
                };
            }
        }

        // ==========================================
        // データ管理・波形ビュー (data.html)
        // ==========================================
        function loadWindow() {
            {
                const openRequest = indexedDB.open("WaveformDatabase", 2);
                openRequest.onupgradeneeded = (e) => {
                    const _db = e.target.result;
                    _db.onerror = (e) => {
                        console.warn("DB読み込み失敗", e);
                    }
                    if (!_db.objectStoreNames.contains("Store1")) {
                        const objectStore = _db.createObjectStore("Store1", { keyPath: "uid" });
                        objectStore.transaction.oncomplete = function (_e) {
                            //console.log("ObjectStore 作成完了");
                        }
                    }
                }
                openRequest.onsuccess = (_e1) => {
                    const _iDB = _e1.target.result;
                    _iDB.onversionchange = () => _iDB.close();
                    const _tx = _iDB.transaction(["Store1"]);
                    const _objStore = _tx.objectStore("Store1");
                    const _reqs = _objStore.getAll();
                    _reqs.onsuccess = (_e) => {
                        if (_e.target.result !== undefined) {

                            const _resArr = _e.target.result;
                            if (Array.isArray(_resArr)) {
                                drawItem(_resArr);
                                return;
                            }
                        }
                        console.warn("リスト取得失敗");
                    }
                    _tx.oncomplete = () => _iDB.close();
                }
            }

        }

        function process_groups(group) {

            var groupData = {
                x: [],
                y: [],
                z: [],
                length: 0,
                startDate: 0,
                endDate: 0,
                maxInt: -99,
            }
            group.packets.forEach(function (packet) {
                groupData.x.push(...packet.decoded.x)
                groupData.y.push(...packet.decoded.y)
                groupData.z.push(...packet.decoded.z)

                if (packet.int && !Number.isNaN(packet.int)) groupData.maxInt = Math.max(groupData.maxInt, packet.int)
            });

            groupData.length = groupData.x.length
            groupData.startDate = group.packets.at(0).decoded.reportDate
            groupData.endDate = group.packets.at(-1).decoded.reportDate

            return groupData;
        }

        var waveform_to_draw;
        var groupData_to_draw;
        var view_sample_num = 0;//波形描画時用のダミー（ロガーのsample_numと分離）
        function drawItem(_resArr) {
            _resArr = _resArr.sort((a, b) => a.receiveDate - b.receiveDate)//時系列ソート
            var groups = []
            _resArr.forEach(function (packet, i) {
                packet.decoded = decode_packet(packet.body)

                if (packet.prev_uid && _resArr[i - 1] && packet.prev_uid == _resArr[i - 1].uid) {
                    groups[groups.length - 1].packets.push(packet)
                } else {
                    groups.push({
                        packets: [packet]
                    })
                }
            });


            groups.forEach(function (group) {
                group.decoded = process_groups(group);
            })

            document.getElementById("items").innerHTML = ""
            if (groups.length === 0) {
                document.getElementById("items").innerText = "データがありません。";
                return;
            }
            var prevDate = "";
            var dialog_dataControl = document.getElementById("dialog_dataControl");

            groups.reverse().forEach(function (group) {
                var dateStr = group.decoded.startDate.toLocaleDateString("ja-jp")
                if (prevDate != dateStr) {
                    var h3 = document.createElement("h3")
                    h3.innerText = dateStr
                    document.getElementById('items').appendChild(h3);

                    prevDate = dateStr
                }


                var template = document.getElementById('template1');
                var clone = template.content.cloneNode(true);

                var len = group.decoded.length / sampling_freq
                var lenStr = `${Math.floor(len / 60)}m${String(Math.round(len % 60)).padStart(2, '0')}s`;

                clone.querySelector(".d_title").innerText = `${group.decoded.startDate.toLocaleTimeString("ja-jp")} (${lenStr})`

                var kaikyu = shindo_kaikyu(group.decoded.maxInt);
                clone.querySelector(".maxInt").innerText = kaikyu;
                var c = shindoColor[kaikyu];
                clone.querySelector(".maxInt").style.background = c.background
                clone.querySelector(".maxInt").style.color = c.color

                clone.querySelector(".btn_menu").addEventListener("click", function (e) {
                    e.stopPropagation();


                    // 前のボタンにアンカーが残っていれば消す（同時に1つだけアンカーを存在させる）
                    activeBtn?.style.removeProperty('anchor-name');

                    // 今回クリックされたボタンをアンカーにする
                    this.style.anchorName = '--active-trigger';
                    activeBtn = this;
                    ctrlGroup = group;

                    dialog_dataControl.showModal();
                });
                var itemEl = clone.querySelector(".record_item");
                itemEl.addEventListener("click", function () {
                    view_sample_num = group.decoded.x.length;
                    waveform_to_draw = {
                        x: DCRemoval(group.decoded.x),
                        y: DCRemoval(group.decoded.y),
                        z: DCRemoval(group.decoded.z),
                        r: []
                    }
                    groupData_to_draw = group;
                    for (let i = 0; i < waveform_to_draw.x.length; i++) {
                        waveform_to_draw.r.push(Math.sqrt(waveform_to_draw.x[i] ** 2 + waveform_to_draw.y[i] ** 2 + waveform_to_draw.z[i] ** 2));
                    }

                    document.getElementById("set-h-zoom").value = 0;
                    xzoomfactor = 1;
                    x_scroll = 0.5;

                    document.getElementById("view_ttl").innerText = `波形ビュー：${group.decoded.startDate.toLocaleString("ja-jp")}`;

                    document.getElementById("detail_content").innerText = `記録時間：${group.decoded.startDate.toLocaleString("ja-jp")}～${group.decoded.endDate.toLocaleString("ja-jp")}\nサンプル数：${group.decoded.length}\n震度：${shindo_kaikyu(group.decoded.maxInt)} (${group.decoded.maxInt.toFixed(1)})`

                    //グラフの縦軸範囲自動決定
                    var max_amp = 0.001;
                    [...waveform_to_draw.x, ...waveform_to_draw.y, ...waveform_to_draw.z, ...waveform_to_draw.r]
                        .forEach(function (val) {
                            if (max_amp < Math.abs(val)) max_amp = Math.abs(val);
                        });
                    set_vertical_max(max_amp);

                    draw_graphs();

                    document.getElementById("waveform_view").showModal();
                })
                itemEl.addEventListener("keydown", function (e) {
                    if (e.target.closest("button")) return;
                    if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        this.click();
                    }
                })

                document.getElementById('items').appendChild(clone);
            })
        }

        let activeBtn = null;
        let ctrlGroup = null; // 保存・削除ダイアログの対象グループ

        // ダイアログが閉じたらクリーンアップ（backdropクリックやEscで閉じた時も発火する）
        dialog_dataControl.addEventListener('close', () => {
            activeBtn?.style.removeProperty('anchor-name');
            activeBtn = null;
        });

        document.getElementById("di_close").addEventListener("click", function () {
            document.getElementById("waveform_view").close();
        });

        document.querySelector(".d_del").addEventListener("click", function (e) {
            e.stopPropagation();
            if (ctrlGroup) deleteGroup(ctrlGroup);
            dialog_dataControl.close();
        });
        document.querySelector(".d_dl").addEventListener("click", function (e) {
            e.stopPropagation();
            if (ctrlGroup) saveGroup(ctrlGroup);
            dialog_dataControl.close();
        });

        window.addEventListener("scroll", function () {
            if (dialog_dataControl.open) dialog_dataControl.close();
        })

        // グループの削除
        function deleteGroup(group) {
            if (confirm("削除しますか？")) {
                dialog_dataControl.close();
                {
                    const openRequest = indexedDB.open("WaveformDatabase", 2);
                    openRequest.onupgradeneeded = (e) => {
                        const _db = e.target.result;
                        _db.onerror = (e) => {
                            console.warn("DB読み込み失敗", e);
                        }
                        if (!_db.objectStoreNames.contains("Store1")) {
                            const objectStore = _db.createObjectStore("Store1", { keyPath: "uid" });
                            objectStore.transaction.oncomplete = function (_e) {
                                //console.log("ObjectStore 作成完了");
                            }
                        }
                    }
                    openRequest.onsuccess = (_e1) => {
                        const _iDB = _e1.target.result;
                        _iDB.onversionchange = () => _iDB.close();
                        const _tx = _iDB.transaction(["Store1"], "readwrite");
                        const _objStore = _tx.objectStore("Store1");
                        group.packets.forEach(function (packet) {
                            const _dbReq = _objStore.delete(packet.uid);
                            _dbReq.onsuccess = (_e) => {
                                console.warn("削除成功");
                            };
                            _dbReq.onerror = (_e) => {
                                console.log("削除失敗 or 削除済");
                            };
                        })
                        _tx.oncomplete = () => {
                            _iDB.close();
                            loadWindow();
                        };
                    }
                }
            }
        }

        // グループのCSV保存
        function saveGroup(group) {
            var fileName_d = `SMS-1_AutoSaved_${group.decoded.startDate.toLocaleString("ja-jp").replaceAll("/", "-").replaceAll(" ", "-")}`
            var fileName = prompt("保存するファイル名を指定", fileName_d);
            if (fileName) {
                var csv = create_csv(group)

                let blob = new Blob([csv], { type: "text/csv" });
                let link = document.createElement("a");
                link.href = window.URL.createObjectURL(blob);
                link.download = fileName;
                link.click();
            }
        }

        function create_csv(g) {
            try {
                var stDate = decode_packet(g.packets.at(0).body).reportDate
                var endDate = decode_packet(g.packets.at(-1).body).reportDate
                var sid = decode_packet(g.packets.at(0).body).sid

                var csv = `sensor_id:#${sid}; sampling_frequency:${sampling_freq}Hz; data_length:${g.decoded.length}; data_start:${stDate.toLocaleString("ja-jp")}; data_end:${endDate.toLocaleString("ja-jp")}; Intensity:-; MaxIntensity:${g.decoded.maxInt};,,\n`;
                csv += "x_acceleration[gal],y_acceleration[gal],z_acceleration[gal]\n";


                for (let i = 0; i < g.decoded.x.length; i++) {
                    csv += [g.decoded.x[i].toFixed(3), g.decoded.y[i].toFixed(3), g.decoded.z[i].toFixed(3)].join(",") + "\n";
                }
                return csv;
            } catch (err) {
                alert("書き出しに失敗しました。")
                return "書き出しエラー"
            }
        }
        document.getElementById("removeAll").addEventListener("click", function () {
            if (confirm("すべて削除しますか？")) {
                const DBDeleteRequest = window.indexedDB.deleteDatabase("WaveformDatabase");

                DBDeleteRequest.onerror = (event) => {
                    console.error("削除エラー");
                };

                DBDeleteRequest.onsuccess = (event) => {
                    loadWindow()
                };
            }
        })

        window.addEventListener("load", loadWindow)

        function draw_graphs() {
            var waveform = waveform_to_draw;
            if (!waveform) return;

            var start_index = Math.round(view_sample_num * ((1 - xzoomfactor) * x_scroll));
            var end_index = Math.round(view_sample_num * ((1 - xzoomfactor) * x_scroll + xzoomfactor));

            var data_start_date = Number(groupData_to_draw.decoded.startDate);
            var data_end_date = Number(groupData_to_draw.decoded.endDate);

            var start_date = data_start_date + (data_end_date - data_start_date) * (start_index / view_sample_num)
            var end_date = data_end_date - ((data_end_date - data_start_date) * ((view_sample_num - end_index) / view_sample_num))

            document.getElementById("date_start").innerText = new Date(start_date).toLocaleTimeString("ja-jp")
            document.getElementById("date_range").innerText = `Δt=${Math.round((end_date - start_date) / 1000)}s`
            document.getElementById("date_end").innerText = new Date(end_date).toLocaleTimeString("ja-JP")

            draw_waveform(waveform.x, canvas_x, ctx_x);
            draw_waveform(waveform.y, canvas_y, ctx_y);
            draw_waveform(waveform.z, canvas_z, ctx_z);
            draw_waveform(waveform.r, canvas_r, ctx_r);
        }
