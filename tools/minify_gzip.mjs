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
  removeAttributeQuotes: true,
  removeOptionalTags: true,
  sortAttributes: true,
  sortClassName: true,
  useShortDoctype: true,
  minifyCSS: { level: 2 },
  minifyJS: {
    compress: {
      passes: 2,
    },
  },
};

const EXTERNAL_URL_RE = /^(?:https?:)?\/\/|^data:/i;

/**
 * HTML 属性値を取り出す（"val", 'val', val のすべてに対応）
 */
function getAttr(attrs, name) {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
  const m = attrs.match(re);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : null;
}

/**
 * ローカル参照の <link rel="stylesheet"> と <script src="..."> をインライン展開する
 */
function inlineAssets(html, baseDir) {
  // CSS (<link rel="stylesheet" href="...">)
  html = html.replace(/<link\b([^>]*?)\s*\/?>/gi, (match, attrs) => {
    const rel = getAttr(attrs, "rel");
    const href = getAttr(attrs, "href");
    if (!rel || rel.toLowerCase() !== "stylesheet" || !href || EXTERNAL_URL_RE.test(href)) {
      return match;
    }

    const cleanHref = href.split(/[?#]/)[0];
    const assetPath = path.resolve(baseDir, cleanHref);
    if (!fs.existsSync(assetPath) || !fs.statSync(assetPath).isFile()) {
      throw new Error(`参照された CSS が見つかりません: ${href} (${assetPath})`);
    }

    const css = fs.readFileSync(assetPath, "utf8");
    return `<style>\n${css}\n</style>`;
  });

  // JS (<script src="..."></script>): ローカルJSを1つのIIFEに結合してトップレベルもマングル可能にする
  const jsChunks = [];
  let hasJsPlaceholder = false;
  html = html.replace(/<script\b([^>]*?)>([\s\S]*?)<\/script>/gi, (match, attrs) => {
    const src = getAttr(attrs, "src");
    if (!src || EXTERNAL_URL_RE.test(src)) {
      return match;
    }

    const cleanSrc = src.split(/[?#]/)[0];
    const assetPath = path.resolve(baseDir, cleanSrc);
    if (!fs.existsSync(assetPath) || !fs.statSync(assetPath).isFile()) {
      throw new Error(`参照された JS が見つかりません: ${src} (${assetPath})`);
    }

    jsChunks.push(fs.readFileSync(assetPath, "utf8"));
    if (!hasJsPlaceholder) {
      hasJsPlaceholder = true;
      return "<!--__INLINE_JS__-->";
    }
    return "";
  });

  if (hasJsPlaceholder) {
    const bundledJs = `(function(){\n;\n${jsChunks.join("\n;\n")}\n})();`;
    html = html.replace("<!--__INLINE_JS__-->", () => `<script>\n${bundledJs}\n</script>`);
  }

  return html;
}

const targetDir = path.resolve(
  process.argv[2] ?? path.resolve(import.meta.dirname, "../WebUI")
);
const outDir = path.resolve(
  process.argv[3] ?? path.join(targetDir, "dist")
);

if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
  console.error(`[ERROR] 対象ディレクトリが見つかりません: ${targetDir}`);
  process.exit(1);
}

const htmlFiles = fs
  .readdirSync(targetDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.(html|htm)$/i.test(entry.name))
  .map((entry) => path.join(targetDir, entry.name))
  .sort();

if (htmlFiles.length === 0) {
  console.warn(`[WARN] HTML ファイルが見つかりませんでした: ${targetDir}`);
  process.exit(0);
}

fs.mkdirSync(outDir, { recursive: true });

console.log(`Target: ${targetDir}`);
console.log(`Output: ${outDir}`);

let hasError = false;

for (const resolved of htmlFiles) {
  try {
    const raw = fs.readFileSync(resolved, "utf8");
    const inlined = inlineAssets(raw, path.dirname(resolved));
    const inlinedBytes = Buffer.byteLength(inlined, "utf8");

    const minified = await minify(inlined, MINIFY_OPTIONS);
    const minBuf = Buffer.from(minified, "utf8");
    const gzBuf = zlib.gzipSync(minBuf, { level: 9 });

    const outPath = path.join(outDir, `${path.basename(resolved)}.gz`);
    fs.writeFileSync(outPath, gzBuf);

    const ratio = ((1 - gzBuf.length / inlinedBytes) * 100).toFixed(1);
    console.log(
      `[OK] ${path.basename(outPath)}  (inlined ${inlinedBytes.toLocaleString()} B -> min ${minBuf.length.toLocaleString()} B -> gz ${gzBuf.length.toLocaleString()} B, -${ratio}%)`
    );
  } catch (err) {
    console.error(`[ERROR] ${path.basename(resolved)}: ${err.message}`);
    hasError = true;
  }
}

if (hasError) {
  process.exit(1);
}
