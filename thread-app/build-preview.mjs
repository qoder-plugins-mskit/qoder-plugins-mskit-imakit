/**
 * 生成 thread-app/preview.html：把 preview-mock.js（mock 宿主）与 app.js 内联进 app.html。
 * 只用于本地浏览器里直接打开看界面与交互，不随 Qoder 插件运行，也不会被 server.mjs 引用。
 *
 *   node build-preview.mjs [输出路径]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.resolve(process.argv[2] || path.join(HERE, "preview.html"));

const html = fs.readFileSync(path.join(HERE, "app.html"), "utf8");
const appJs = fs.readFileSync(path.join(HERE, "app.js"), "utf8").replace(/<\/script/gi, "<\\/script");
const mockJs = fs.readFileSync(path.join(HERE, "preview-mock.js"), "utf8").replace(/<\/script/gi, "<\\/script");

const placeholder = "<script>/*__APP_JS__*/</script>";
if (!html.includes(placeholder)) throw new Error("app.html 缺少 <script>/*__APP_JS__*/</script> 占位符");

const scripts = `<script>\n${mockJs}\n</script>\n<script>\n${appJs}\n</script>`;
const out = html.replace(placeholder, () => scripts);
fs.writeFileSync(outPath, out, "utf8");
console.log(`preview written: ${outPath} (${(Buffer.byteLength(out) / 1024).toFixed(1)} KB)`);
