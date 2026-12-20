<!--
========================================================================
【分担メモ：root/README.md】（プロジェクトの顔・単独で成立する窓口）
========================================================================
目的：Qiita記事未読者にも一撃で概要・魅力・成果が伝わり、各詳細文書へ案内するハブ。

予定章立て：
# About
- サムネイル
- これはなにか（3行概要・主要スペック概要表）
- 優位性・精度概要・実測の成果ハイライト（※「結果」のみ提示し、詳細な数式・手法は SPECS.md へ）
  - 代表的な実測図 1 枚、成果数字（静穏時 12.5-15.8 μg/√Hz、451.9 gal 非飽和＆0Hz応答等 ※内蔵電池テスト詳細は SPECS.md へ）
  - samples/（実測 CSV サンプル）への直接リンク
- 他 MD・関連リソースへのリンク
  - 作り方・部品・書き込み → HOW_TO_BUILD.md
  - ハード/ソフト仕様・演算・精度検証 → SPECS.md
  - 実測サンプルデータ → samples/

# 使い方
- 基本的な操作（3画面タッチUI、QR2段階接続、WebUI・ロガーの操作概要）
- 電源運用（内蔵電池・モバイルバッテリー／USB-C外部給電対応 ※長くなりすぎたら適宜別ファイルへ分離）

# 出典
- 参考文献（出典 / References）、使用 OSS・アセット、ライセンス、免責事項・法規注意（既存内容維持）
========================================================================
-->

# SMS-1 自作地震計プロジェクト

M5Stack CoreS3 SE + ADXL355 による自作地震計ファームウェアおよび Web クライアント（リアルタイム波形・スペクトログラム表示・震度計算・IndexedDB ロガー）。

## ディレクトリ構成

- `Firmware/` : ESP32-S3 用ファームウェア（[Firmware.ino](Firmware/Firmware.ino)）
- `WebUI/` : マイクロ SD 配信用 Web クライアント（`index.html`, `logger.html` および `.html.gz`）
- `tools/` : WebUI の CSS/JS インライン化・minify・gzip 圧縮スクリプト（`minify_gzip.mjs`）
- `LLM/` : 開発ドキュメント・進捗メモ・実測データ解析スクリプト



## 使い方
初回は時刻合わせをしてね



## 参考文献

### 地震指標・信号処理
- **気象庁計測震度**: 気象庁 (1996). 「計測震度の算出方法」（平成8年気象庁告示第4号）. https://www.data.jma.go.jp/eqev/data/kyoshin/kaisetsu/calc_sindo.html
- **速度波形フィルタ**: 気象庁. 「強震波形（加速度波形）から速度・変位波形を計算する方法」. https://www.jma.go.jp/jma/kishou/know/jishin/kyoshin/kaisetsu/calc_wave.html
- **長周期地震動階級**: 気象庁. 「長周期地震動について」. https://www.jma.go.jp/jma/kishou/know/jishin/choshuki/
- **推定 MMI**: Worden, C. B., Gerstenberger, M. C., Rhoades, D. A., & Wald, D. J. (2012). *Probabilistic Relationships between Ground-Motion Parameters and Modified Mercalli Intensity in California.* Bulletin of the Seismological Society of America, 102(1), 204–221. DOI: `10.1785/0120110156`
- **台湾 CWA 震度階級**: 交通部中央氣象署 (2020). 「台湾・中央氣象署「震度新分級 應變更實用」」.　https://www.cwa.gov.tw/Data/service/Newsbb/CH/1081218earthquakepress.pdf
- **SI 値**: Housner, G. W. (1959). *Behavior of structures during earthquakes.* Journal of the Engineering Mechanics Division, ASCE, 85(EM4), 109–129.＊＊＊これはOAでなく読んだことないので正しいのに置き換え＊＊＊
- **応答スペクトル（Nigam-Jennings 法）**: Nigam, N. C., & Jennings, P. C. (1969). *Calculation of response spectra from strong-motion earthquake records.* Bulletin of the Seismological Society of America, 59(2), 909–922. DOI: `10.1785/BSSA0590020909`
- **応答スペクトル実装参考**: 構造計画研究所 (2020). 「Pythonで応答スペクトルを計算してみよう」. https://resp-blog.kke.co.jp/2020/04/06/program_tips_python_spectrum/

### ハードウェア
- **ADXL355**: Analog Devices. *ADXL354/ADXL355 Low Noise, Low Drift, Low Power, 3-Axis MEMS Accelerometers Datasheet*.

## 使用 OSS・アセット

- **Free FFT and convolution** (`WebUI/fft.js`) — Project Nayuki (MIT License). https://www.nayuki.io/page/free-small-fft-in-multiple-languages
- **M5Unified** — M5Stack (MIT License).
- **ESP-DSP** — Espressif Systems (Apache-2.0 License).
- **ESPAsyncWebServer / AsyncTCP** — 各使用フォークのライセンスに準拠.
- **html-minifier-terser** (`tools/`) — (MIT License).
- **Material Symbols Rounded** (`WebUI/*.html` アイコン) — Google LLC (Apache-2.0 License). https://fonts.google.com/icons
- **Viridis Colormap** (`WebUI/common.js`) — Stéfan van der Walt & Nathaniel Smith / Matplotlib (CC0 1.0).

## 免責事項・ご利用上の注意

- 本機は研究・学習・個人利用を目的とした自作機であり、気象業務法に基づく検定済み震度計ではありません。表示値（計測震度・長周期地震動階級・MMI・CWA震度・SI値等）は参考値であり、防災判断には公的機関の発表情報をご利用ください。
- 日本国内で Wi-Fi 機能を使用する場合は、技術基準適合証明（技適）を取得した正規の M5Stack CoreS3 SE を使用してください。
- [Firmware.ino](Firmware/Firmware.ino) 内の `WIFI_PWD` はサンプル値のため、ビルド前に各自の環境に合わせて変更してください。
