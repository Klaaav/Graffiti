// Publishes the Depth Parallax model next to the site as verified parts.
//
// The Graffiti 2.0 installer no longer carries depth_model.onnx (~95 MB); it
// downloads it during setup (ui/src-tauri/windows/fetch_depth_model.ps1).
// Cloudflare Workers static assets allow at most 25 MiB per file, so the model
// is written to dist/depth/ as 20 MiB parts plus manifest.json with the
// SHA-256 of every part and of the whole file.
//
// Runs after `astro build`. Source: the repository's tracked depth_model.onnx.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const source = resolve(here, '../../depth_model.onnx');
const outDir = resolve(here, '../dist/depth');
const PART_BYTES = 20 * 1024 * 1024;
// Must match $ExpectedSha256 in fetch_depth_model.ps1.
const EXPECTED_SHA256 = 'afb6a5c28f3b6bf1618c6e43f02073ef9dfdc70e937502d51603e57b0a1df10c';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

const model = await readFile(source).catch(() => {
  throw new Error(`depth model not found at ${source}`);
});
const total = sha256(model);
if (total !== EXPECTED_SHA256) {
  throw new Error(`depth_model.onnx hash ${total} does not match the one the app expects (${EXPECTED_SHA256})`);
}

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });
const parts = [];
for (let offset = 0, i = 0; offset < model.length; offset += PART_BYTES, i++) {
  const chunk = model.subarray(offset, Math.min(offset + PART_BYTES, model.length));
  const name = `depth_model.onnx.part${String(i).padStart(3, '0')}`;
  await writeFile(join(outDir, name), chunk);
  parts.push({ name, size: chunk.length, sha256: sha256(chunk) });
}
const manifest = { file: 'depth_model.onnx', size: model.length, sha256: total, parts };
await writeFile(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`depth model: ${parts.length} parts, ${(model.length / 1048576).toFixed(1)} MiB -> dist/depth/`);
