// =============================================================================
// KarmaFarm build script.
//
//   node build.js              → prod build, zipped to ~/Downloads
//   node build.js --dev        → dev build (BASE_URL → localhost:5173)
//   node build.js --lvh        → dev build against https://webmatrices.lvh.me
//                                (outputs to dist-dev/, name suffixed " (DEV)")
//   node build.js --prod       → explicit prod
//   node build.js --no-zip     → skip the zip step (load-unpacked-friendly)
//   node build.js --strip-key  → drop manifest.key for Chrome Web Store upload
//
// Unlike the other webmatrices tools, KarmaFarm doesn't substitute
// `__WM_*__` tokens at build time — its modules/wm-env.js is already ESM
// with the tool values baked in. The build script only needs to:
//   1. Copy the source tree into dist/
//   2. Patch the BASE_URL in wm-env.js for dev builds
//   3. Filter localhost host_permissions from the manifest in prod
//   4. Optionally strip manifest.key
//   5. Zip the result
//
// No core-repo copy step. The shared webmatrices-extension-core is
// referenced by modules/wm-{env,auth,download}.js as design-time
// inspiration; the actual files live in modules/ already.
// =============================================================================

const fs = require("fs");
const path = require("path");

// ---- Args -----------------------------------------------------------------

const args = process.argv.slice(2);
const isLvh = args.includes("--lvh");
const isDev = args.includes("--dev") || isLvh;
const isProd = args.includes("--prod") || !isDev;
const skipZip = args.includes("--no-zip");
const stripKey = args.includes("--strip-key");

// ---- Config ---------------------------------------------------------------

const CONFIG_PATH = path.resolve(__dirname, "webmatrices.config.json");
// lvh-mode emits a separate dist-dev/ so the prod dist/ stays untouched and
// the user can keep both load-unpacked at once.
const DIST_DIR    = path.resolve(__dirname, isLvh ? "dist-dev" : "dist");
const OUTPUT_DIR  = path.resolve(require("os").homedir(), "Downloads");

const ENV_CONFIG = {
  dev:  "http://localhost:5173",
  lvh:  "https://webmatrices.lvh.me",
  prod: "https://webmatrices.com",
};
const BASE_URL = isLvh ? ENV_CONFIG.lvh : (isDev ? ENV_CONFIG.dev : ENV_CONFIG.prod);

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
const ZIP_NAME = stripKey
  ? `${config.toolSlug}-store.zip`
  : (isLvh ? `${config.toolSlug}-dev.zip` : `${config.toolSlug}.zip`);

console.log(`Environment:  ${isLvh ? "DEVELOPMENT (lvh)" : (isDev ? "DEVELOPMENT" : "PRODUCTION")}`);
console.log(`Base URL:     ${BASE_URL}`);
console.log(`Tool:         ${config.displayName} (${config.toolSlug})`);
console.log(`Strip key:    ${stripKey}`);
console.log(`Output dir:   ${DIST_DIR}`);
console.log("");

// ---- Source tree ----------------------------------------------------------
//
// KarmaFarm is a flat layout: background.js + content.js at root, plus
// modules/, popup/, and assets/. Everything else (docs/, mistakes/,
// report/, .playwright-mcp/, node_modules/) is dev-only — skip.

const COPY_FILES = ["background.js", "content.js", "manifest.json"];
const COPY_DIRS = ["modules", "popup", "assets"];
const IGNORE_NAMES = new Set([".DS_Store"]);

function ensureDir(p) {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
}

function copyFileSync(src, dest) {
  ensureDir(path.dirname(dest));
  fs.copyFileSync(src, dest);
}

function copyDir(src, dest) {
  ensureDir(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (IGNORE_NAMES.has(entry.name)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else if (entry.isFile()) copyFileSync(s, d);
  }
}

function copyWithTransform(src, dest, transform) {
  const content = fs.readFileSync(src, "utf8");
  ensureDir(path.dirname(dest));
  fs.writeFileSync(dest, transform(content));
}

// ---- Build ----------------------------------------------------------------

async function build() {
  // Wipe + recreate dist
  if (fs.existsSync(DIST_DIR)) fs.rmSync(DIST_DIR, { recursive: true });
  ensureDir(DIST_DIR);

  // Copy top-level files
  for (const f of COPY_FILES) {
    const src = path.join(__dirname, f);
    if (!fs.existsSync(src)) {
      console.warn(`  · skipping missing file: ${f}`);
      continue;
    }
    copyFileSync(src, path.join(DIST_DIR, f));
  }

  // Copy directories
  for (const d of COPY_DIRS) {
    const src = path.join(__dirname, d);
    if (!fs.existsSync(src)) {
      console.warn(`  · skipping missing dir: ${d}/`);
      continue;
    }
    copyDir(src, path.join(DIST_DIR, d));
  }

  // Dev override: swap modules/wm-env.js BASE_URL so the extension hits
  // localhost:5173 (or webmatrices.lvh.me in --lvh mode) during local
  // webmatrices.com dev. Production builds keep the file as-shipped.
  if (isDev) {
    const envPath = path.join(DIST_DIR, "modules", "wm-env.js");
    if (fs.existsSync(envPath)) {
      let content = fs.readFileSync(envPath, "utf8");
      content = content
        .replace(/const ENV = "prod";/, 'const ENV = "dev";')
        .replace(/const BASE_URL = "https:\/\/webmatrices\.com";/,
                 `const BASE_URL = "${BASE_URL}";`);
      fs.writeFileSync(envPath, content);
      console.log(`  · patched modules/wm-env.js → ${BASE_URL}`);
    }
  }

  // Manifest patches (read again so the dist copy is the one we mutate).
  const manifestPath = path.join(DIST_DIR, "manifest.json");
  const rawManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  if (isProd) {
    const isLocalhost = (s) => /^https?:\/\/(localhost|127\.0\.0\.1)/.test(s);
    if (Array.isArray(rawManifest.host_permissions)) {
      const before = rawManifest.host_permissions.length;
      rawManifest.host_permissions = rawManifest.host_permissions.filter((h) => !isLocalhost(h));
      const dropped = before - rawManifest.host_permissions.length;
      if (dropped > 0) console.log(`  · dropped ${dropped} localhost host_permission(s) (prod)`);
    }
    if (Array.isArray(rawManifest.content_scripts)) {
      for (const cs of rawManifest.content_scripts) {
        if (Array.isArray(cs.matches)) {
          cs.matches = cs.matches.filter((m) => !isLocalhost(m));
        }
      }
    }
  } else if (isLvh) {
    // Dev build (lvh): swap the webmatrices.com host_permission for the lvh
    // tunnel and append " (DEV)" to the manifest name so the user can tell
    // the sideloaded build apart from a prod install in chrome://extensions.
    // Version is NOT bumped — this build never goes to the Store.
    if (Array.isArray(rawManifest.host_permissions)) {
      rawManifest.host_permissions = rawManifest.host_permissions.map((h) =>
        h === "https://webmatrices.com/*" ? "https://webmatrices.lvh.me/*" : h
      );
      if (!rawManifest.host_permissions.includes("https://webmatrices.lvh.me/*")) {
        rawManifest.host_permissions.push("https://webmatrices.lvh.me/*");
      }
      console.log("  · host_permissions → https://webmatrices.lvh.me/* (lvh)");
    }
    // content_scripts / externally_connectable are not used by KarmaFarm
    // today; rewrite them defensively in case future versions add them.
    if (Array.isArray(rawManifest.content_scripts)) {
      for (const cs of rawManifest.content_scripts) {
        if (Array.isArray(cs.matches)) {
          cs.matches = cs.matches.map((m) =>
            m === "https://webmatrices.com/*" ? "https://webmatrices.lvh.me/*" : m
          );
        }
      }
    }
    if (rawManifest.externally_connectable && Array.isArray(rawManifest.externally_connectable.matches)) {
      rawManifest.externally_connectable.matches = rawManifest.externally_connectable.matches.map((m) =>
        m === "https://webmatrices.com/*" ? "https://webmatrices.lvh.me/*" : m
      );
    }
    if (typeof rawManifest.homepage_url === "string") {
      rawManifest.homepage_url = rawManifest.homepage_url.replace(
        /^https?:\/\/(www\.)?webmatrices\.com/,
        "https://webmatrices.lvh.me"
      );
    }
    if (typeof rawManifest.name === "string" && !rawManifest.name.includes("(DEV)")) {
      rawManifest.name = `${rawManifest.name} (DEV)`;
      console.log(`  · manifest.name → "${rawManifest.name}"`);
    }
  } else {
    // Dev build (localhost:5173): ensure localhost:5173 is in host_permissions
    // so fetch() against the dev webmatrices.com server works.
    if (Array.isArray(rawManifest.host_permissions)
        && !rawManifest.host_permissions.includes("http://localhost:5173/*")) {
      rawManifest.host_permissions.push("http://localhost:5173/*");
      console.log("  · added http://localhost:5173/* to host_permissions (dev)");
    }
  }

  if (stripKey) {
    delete rawManifest.key;
    console.log("  · stripped manifest.key (Chrome Web Store upload)");
  }

  fs.writeFileSync(manifestPath, JSON.stringify(rawManifest, null, 2) + "\n");

  console.log(`✓ Built to ${DIST_DIR}/`);

  if (skipZip) {
    console.log(`  Load unpacked from: ${DIST_DIR}`);
    return;
  }
  await zipDist();
}

async function zipDist() {
  // archiver is an optional dep — if it's not installed, fall back to
  // shelling out to the system `zip` binary (macOS has it; Linux too).
  let archiver;
  try { archiver = require("archiver"); }
  catch (_) {
    console.log("");
    console.log("  archiver not installed — falling back to system `zip`.");
    console.log("  (Run `npm install` to enable the JS-based zipper.)");
    return zipWithShell();
  }

  ensureDir(OUTPUT_DIR);
  const outputZip = path.join(OUTPUT_DIR, ZIP_NAME);
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outputZip);
    const archive = archiver("zip", { zlib: { level: 9 } });
    output.on("close", () => {
      console.log(`✓ Zipped to ${outputZip} (${archive.pointer()} bytes)`);
      resolve();
    });
    archive.on("error", reject);
    archive.pipe(output);
    archive.directory(DIST_DIR, false);
    archive.finalize();
  });
}

function zipWithShell() {
  const { execSync } = require("child_process");
  ensureDir(OUTPUT_DIR);
  const outputZip = path.join(OUTPUT_DIR, ZIP_NAME);
  if (fs.existsSync(outputZip)) fs.unlinkSync(outputZip);
  try {
    execSync(`cd "${DIST_DIR}" && zip -r "${outputZip}" .`, { stdio: "inherit" });
    console.log(`✓ Zipped to ${outputZip}`);
  } catch (err) {
    console.error("zip command failed:", err.message);
    console.error(`Load unpacked from: ${DIST_DIR}`);
  }
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
