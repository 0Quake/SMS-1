var current_tab = "acc";

var acc = null;
var acc_d = null;
var vel_d = {};
var current_int = -999;

//
//   初期化・イベント登録
//

//UI操作（ズーム自動・RTC同期・タブ切替・ロガー起動）のイベント登録
function initIndex() {
    document.getElementById("auto-v-max").addEventListener("change", function () {
        document.getElementById("set-v-zoom").disabled = this.checked;
    });

    document.getElementById("rtc_sync").addEventListener("click", function () {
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

    document.getElementById("open_logger").addEventListener("click", function () {
        window.open('./logger.html', '_blank', 'noopener,noreferrer');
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
        var xx = Math.asin(Math.max(-1, Math.min(1, acc.x.at(-1) / GRAVITY_GAL))) * 180 / Math.PI;
        var yy = -Math.asin(Math.max(-1, Math.min(1, acc.y.at(-1) / GRAVITY_GAL))) * 180 / Math.PI;
        var rr = Math.sqrt(xx ** 2 + yy ** 2);
        if (rr > gauge_max) {
            xx = xx / rr * gauge_max;
            yy = yy / rr * gauge_max;
        }
        document.getElementById("bubble").style.left = Math.max(-1, Math.min(1, xx / gauge_max)) * 50 + 50 + "%";
        document.getElementById("bubble").style.top = Math.max(-1, Math.min(1, yy / gauge_max)) * 50 + 50 + "%";
        document.getElementById("show_katamuki").innerText = rr.toFixed(2);
    }
}

//震度・PGA・PGV・MMI・CWA震度などサマリーカードの代表値を更新（300ms間引き）
var update_representative_value = throttle(function () {
    //各種代表値
    var Int = calc_shindo();
    document.getElementById("d_obsint").innerText = `(${Int ? Int.toFixed(1) : "-.-"})`;
    var pga10 = Math.max(...acc_d.r.slice(-sampling_freq * 10));
    document.getElementById("d_pga10").innerText = pga10.toFixed(1);
    var pgv10 = Math.max(...vel_d.r.slice(sampling_freq).slice(-sampling_freq * 10));
    document.getElementById("d_pgv10").innerText = pgv10.toFixed(1);

    var pga60 = Math.max(...acc_d.r);
    document.getElementById("d_pga60").innerText = pga60.toFixed(1);
    var pgv60 = Math.max(...vel_d.r.slice(sampling_freq));
    document.getElementById("d_pgv60").innerText = pgv60.toFixed(1);

    update_mmi_card();

    //台湾震度計算
    var twInt = calcTWInt();
    document.getElementById("d_twInt_val").innerText = twInt;
    document.getElementById("d_twInt").style.background = shindoColor[twInt].background;
    document.getElementById("d_twInt").style.color = shindoColor[twInt].color;

    //JMA震度計算
    var kaikyu = shindo_kaikyu(Int);
    document.getElementById("shindo_val").innerText = kaikyu;
    document.getElementById("shindo").style.background = shindoColor[kaikyu].background;
    document.getElementById("shindo").style.color = shindoColor[kaikyu].color;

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
    var estimated_mmi = 1.215 + (9.796 - 1.215) / (1 + (4.128 / pgv60_h) ** 0.524);
    var mmi_index = Math.min(12, Math.max(1, Math.round(estimated_mmi)));

    document.getElementById("d_mmi_val").innerText = `${mmi_table[mmi_index]} (${estimated_mmi.toFixed(1)})`;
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
    if (!waveform?.x) return;

    waveform = format_wave(waveform);//ゼロ埋めORトリム

    var start_index = Math.round(sample_num * ((1 - xzoomfactor) * x_scroll));
    var end_index = Math.round(sample_num * ((1 - xzoomfactor) * x_scroll + xzoomfactor));

    var data_start_date = last_repDate - (sample_num / sampling_freq * 1000);
    var data_end_date = last_repDate;

    var start_date = data_start_date + (data_end_date - data_start_date) * (start_index / sample_num);
    var end_date = data_end_date - ((data_end_date - data_start_date) * ((sample_num - end_index) / sample_num));

    document.getElementById("date_start").innerText = new Date(start_date).toLocaleTimeString("ja-jp");
    document.getElementById("date_range").innerText = `Δt=${Math.round((end_date - start_date) / 1000)}s`;
    document.getElementById("date_end").innerText = new Date(end_date).toLocaleTimeString("ja-JP");

    //グラフの縦軸範囲自動決定
    if (document.getElementById("auto-v-max").checked) {
        var max_amp = 0.001;
        [...waveform.x, ...waveform.y, ...waveform.z, ...waveform.r]
            .forEach(function (val) {
                if (max_amp < Math.abs(val)) {
                    max_amp = Math.abs(val);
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
        el.innerText = unit;
    });

    draw_waveform(waveform.x, canvas_x, ctx_x);
    draw_waveform(waveform.y, canvas_y, ctx_y);
    draw_waveform(waveform.z, canvas_z, ctx_z);
    draw_waveform(waveform.r, canvas_r, ctx_r);
}

//波形配列を表示ウィンドウ長(sample_num)に合わせて先頭ゼロ埋めまたは末尾トリム
function format_wave(wave) {
    if (wave.x.length >= sample_num) {
        //パケット単位の都合ではみ出た部分を切る
        wave.x = wave.x.slice(-sample_num);
        wave.y = wave.y.slice(-sample_num);
        wave.z = wave.z.slice(-sample_num);
        wave.r = wave.r.slice(-sample_num);
    } else {
        //足りない部分をゼロ埋め
        while (wave.x.length < sample_num) {
            wave.x.unshift(0);
            wave.y.unshift(0);
            wave.z.unshift(0);
            wave.r.unshift(0);
        }
    }
    return wave;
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

        vel_tw.x = filter_wave(vel_tw.x, filterFunc2_taiwan);
        vel_tw.y = filter_wave(vel_tw.y, filterFunc2_taiwan);
        vel_tw.z = filter_wave(vel_tw.z, filterFunc2_taiwan);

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
//0.075HzHPF (3次バターワース, fc = 0.075Hz)
function filterFunc2_taiwan(freq) {
    const u = (freq / 0.075) ** 3;
    return u / Math.sqrt(1 + u * u);
    //矩形　return 0.075 < freq ? 1 : 0;
}
//自作気象庁近似フィルタ：https://www.jma.go.jp/jma/kishou/know/jishin/kyoshin/kaisetsu/calc_wave.html
function jma_lowcut(freq) {
    return (freq ** 3.03 * 137) / Math.sqrt(1 + (freq ** 3.03 * 137) ** 2) * (1 / (Math.sqrt(1 + (freq ** 2.265 * 10 ** -4.82) ** 2))) ** (1 / 0.002);
}
