import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { minify } from "html-minifier-terser";

const MINIFY_OPTIONS = {
  collapseWhitespace: true,
  conservativeCollapse: false,
  removeComments: true,
  removeRedundantAttributes: true,
  removeScriptTypeAttributes: true,
  removeStyleLinkTypeAttributes: true,
  useShortDoctype: true,
  minifyCSS: true,
  minifyJS: true,
};

const files = process.argv.slice(2);

if (files.length === 0) {
  console.log("使い方: HTML ファイルを minify_gzip.bat にドラッグ＆ドロップしてください。");
  process.exit(1);
}

let hasError = false;

for (const inputPath of files) {
  const resolved = path.resolve(inputPath);
  const ext = path.extname(resolved).toLowerCase();

  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    console.error(`[SKIP] ファイルが見つかりません: ${inputPath}`);
    hasError = true;
    continue;
  }

  if (ext !== ".html" && ext !== ".htm") {
    console.warn(`[SKIP] HTML ファイルではありません: ${path.basename(resolved)}`);
    continue;
  }

  try {
    const raw = fs.readFileSync(resolved, "utf8");
    const rawBytes = Buffer.byteLength(raw, "utf8");

    const minified = await minify(raw, MINIFY_OPTIONS);
    const minBuf = Buffer.from(minified, "utf8");
    const gzBuf = zlib.gzipSync(minBuf, { level: 9 });

    const outPath = `${resolved}.gz`;
    fs.writeFileSync(outPath, gzBuf);

    const ratio = ((1 - gzBuf.length / rawBytes) * 100).toFixed(1);
    console.log(
      `[OK] ${path.basename(outPath)}  (${rawBytes.toLocaleString()} B -> min ${minBuf.length.toLocaleString()} B -> gz ${gzBuf.length.toLocaleString()} B, -${ratio}%)`
    );
  } catch (err) {
    console.error(`[ERROR] ${path.basename(resolved)}: ${err.message}`);
    hasError = true;
  }
}

if (hasError) {
  process.exit(1);
}
