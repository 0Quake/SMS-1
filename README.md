# SMS-1 自作地震計プロジェクト

M5Stack CoreS3 SE + ADXL355 による自作地震計ファームウェアおよび Web クライアント（リアルタイム波形・スペクトログラム表示・震度計算・IndexedDB ロガー）。

## 参考文献・原典（地震指標算出）

### 推定 MMI（改正メルカリ震度階級）
`WebUI/index.js` の `update_mmi_card()` では、USGS ShakeMap v4 で標準採用されている **Worden et al. (2012)** (`WGRW12`) のバイリニア GMICE（Ground Motion to Intensity Conversion Equations）および推定誤差の標準偏差に基づく逆分散加重を用いています。

- **原典**：
  Worden, C. B., Gerstenberger, M. C., Rhoades, D. A., & Wald, D. J. (2012).
  *Probabilistic Relationships between Ground-Motion Parameters and Modified Mercalli Intensity in California.*
  Bulletin of the Seismological Society of America (BSSA), 102(1), 204–221.
  DOI: `10.1785/0120110156`
- **採用式（水平2軸最大 PGA $[\text{cm/s}^2]$・PGV $[\text{cm/s}]$）**：
  - PGA：$\log_{10}(\text{PGA}) \le 1.57$ のとき $1.78 + 1.55 \log_{10}(\text{PGA})$、それ以外は $-1.60 + 3.70 \log_{10}(\text{PGA})$（$\sigma_{\text{MMI}} = 0.66$）
  - PGV：$\log_{10}(\text{PGV}) \le 0.53$ のとき $3.78 + 1.47 \log_{10}(\text{PGV})$、それ以外は $2.89 + 3.16 \log_{10}(\text{PGV})$（$\sigma_{\text{MMI}} = 0.63$）
  - 合成：各指標の分散の逆数（$1 / \sigma_{\text{MMI}}^2$）による加重平均（表示範囲 $1.0 \sim 12.0$ にクランプ）
