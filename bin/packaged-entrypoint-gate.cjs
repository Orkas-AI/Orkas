#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { spawnSync } = require('node:child_process');

// Closed-world contract for CommonJS files under bin/. Runtime entrypoints are
// unpacked beside app.asar because the main process and connector transports
// spawn them by filesystem path. Build-only or dormant files must never expand
// the app's executable surface just because package.json includes bin/**/*.
const CONNECTOR_CATALOG_ENTRYPOINTS = Object.freeze([
  'bing-webmaster-mcp-server.cjs',
  'gcal-mcp-server.cjs',
  'gdocs-mcp-server.cjs',
  'google-workspace-mcp-server.cjs',
  'sharepoint-graph-mcp-server.cjs',
  'zoho-business-mcp-server.cjs',
  'gsearch-console-mcp-server.cjs',
  'gsheets-mcp-server.cjs',
  'gtasks-mcp-server.cjs',
  'direct-commerce-mcp-server.cjs',
  'local-cli-mcp-server.cjs',
]);

const CONNECTOR_CATALOG_SOURCE_FILES = Object.freeze([
  'src/main/features/connectors/catalog-official-apis.ts',
  'src/main/features/connectors/catalog.ts',
  'src/main/features/connectors/catalog-google.ts',
  'src/main/features/connectors/catalog-direct-commerce.ts',
  'src/main/features/connectors/catalog-domestic.ts',
]);
const CONNECTOR_AUTH_ENTRYPOINTS = Object.freeze({
  'local-api-auth.cjs': Object.freeze([
    'src/main/features/connectors/local-api.ts',
  ]),
  'local-cli-auth.cjs': Object.freeze([
    'src/main/features/connectors/local-cli.ts',
  ]),
});
const GOOGLE_CONNECTOR_CATALOG_SOURCE = 'src/main/features/connectors/catalog-google.ts';

const INTERNAL_ENTRYPOINT_CONSUMERS = Object.freeze({
  'composio-mcp-server.cjs': Object.freeze([
    'src/main/features/connectors/manager.ts',
  ]),
  'kb-embed-worker.cjs': Object.freeze([
    'src/main/features/kb_embed.ts',
  ]),
  'sharp-worker.cjs': Object.freeze([
    'src/main/util/sharp-runtime.ts',
  ]),
  'orkas-bridge.cjs': Object.freeze([
    'src/main/features/local_agents/bridge.ts',
    'src/main/features/local_agents/runner.ts',
  ]),
  'orkas-pkg.cjs': Object.freeze([
    'src/main/features/packages.ts',
    'src/main/model/core-agent/local-tools.ts',
  ]),
  'run-skill.cjs': Object.freeze([
    'src/main/model/core-agent/client.ts',
    'src/main/model/core-agent/local-tools.ts',
  ]),
});

// Every local connector process that can be launched by a released catalog
// entry. Composio is selected by manager.ts rather than a stdio catalog
// template, so include every internal entrypoint consumed by connector code
// before the entrypoints inferred from catalog transports.
const CONNECTOR_RUNTIME_ENTRYPOINTS = Object.freeze([
  ...Object.entries(INTERNAL_ENTRYPOINT_CONSUMERS)
    .filter(([, consumers]) => consumers.some(
      (relativeFile) => relativeFile.startsWith('src/main/features/connectors/'),
    ))
    .map(([name]) => name)
    .sort(),
  ...CONNECTOR_CATALOG_ENTRYPOINTS,
]);

const CONNECTOR_RUNTIME_SMOKE_PROFILES = Object.freeze([
  Object.freeze({ name: 'direct', env: Object.freeze({ ORKAS_PROXY_MODE: 'direct' }) }),
  Object.freeze({
    name: 'env-proxy',
    env: Object.freeze({
      ORKAS_PROXY_MODE: 'env',
      ORKAS_PROXY_HTTP_URL: 'http://127.0.0.1:9',
      ORKAS_PROXY_HTTPS_URL: 'http://127.0.0.1:9',
      ORKAS_PROXY_NO_PROXY: 'localhost,127.0.0.1,::1',
    }),
  }),
]);

const CONNECTOR_RUNTIME_SMOKE_REQUEST = `${JSON.stringify({
  jsonrpc: '2.0',
  id: 'orkas-packaged-connector-smoke',
  method: 'initialize',
  params: {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'orkas-package-gate', version: '1.0.0' },
  },
})}\n`;

const PACKAGED_BIN_ENTRYPOINTS = Object.freeze([
  ...CONNECTOR_CATALOG_ENTRYPOINTS,
  ...Object.keys(CONNECTOR_AUTH_ENTRYPOINTS),
  ...Object.keys(INTERNAL_ENTRYPOINT_CONSUMERS),
].sort());

// Runtime-loaded helpers are packaged beside entrypoints but are not spawnable
// surfaces themselves. App-owned connector entrypoints load this proxy
// bootstrap so their fetch can follow the route selected by Electron main.
const PACKAGED_BIN_HELPERS = Object.freeze([
  'psd-preview.cjs',
  'tool-parameter-errors.cjs',
  'local-cli-lark-permission-contract.json',
  // Shared automation schema loaded by both the packaged Orkas bridge and
  // the in-process auto_tasks tool.
  'auto-tasks-contract.cjs',
  'chat-history-contract.cjs',
  'project-instructions-contract.cjs',
  'browser-tool-contract.cjs',
  'bridge-skill-runner.cjs',
  // Loaded by the retained Google Workspace bundle, never a standalone catalog transport.
  'gmail-mcp-server.cjs',
  'bridge-tool-input.cjs',
  'skill-esm-loader.cjs',
  'schema-to-json.cjs',
  'tool-input-compat.cjs',
  'connector-discovery-contract.cjs',
  // Lark CLI shortcut contract required by local-cli-mcp-server.cjs.
  'local-cli-lark.cjs',
  'local-cli-permissions.cjs',
  'commerce-request-context.cjs',
  'amazon-business-api.cjs',
  'amazon-api-contracts.cjs',
  'square-business-api.cjs',
  'square-api-contracts.cjs',
  'square-hosted-mcp.cjs',
  'ebay-signature.cjs',
  'ebay-business-api.cjs',
  'ebay-api-contracts.cjs',
  'etsy-business-api.cjs',
  'etsy-api-contracts.cjs',
  'bigcommerce-business-api.cjs',
  'bigcommerce-api-contracts.cjs',
  'constant-contact-business-api.cjs',
  'constant-contact-api-contracts.cjs',
  'woocommerce-business-api.cjs',
  'woocommerce-api-contracts.cjs',
  'woocommerce-merchant-management.cjs',
  'commercelayer-business-api.cjs',
  'commercelayer-api-contracts.cjs',
  'shopify-business-api.cjs',
  'shopify-api-contracts.cjs',
  'shopline-business-api.cjs',
  'shopline-api-contracts.cjs',
  'shoplazza-business-api.cjs',
  'shoplazza-api-contracts.cjs',
  'reloadly-business-api.cjs',
  'reloadly-api-contracts.cjs',
  'lightspeed-business-api.cjs',
  'lightspeed-api-contracts.cjs',
  'base-shop-business-api.cjs',
  'base-shop-api-contracts.cjs',
  'walmart-business-api.cjs',
  'walmart-api-contracts.cjs',
  'qoo10-business-api.cjs',
  'qoo10-api-contracts.cjs',
  'futureshop-business-api.cjs',
  'futureshop-api-contracts.cjs',
  'shopee-business-api.cjs',
  'shopee-api-contracts.cjs',
  'tiktok-shop-business-api.cjs',
  'tiktok-shop-api-contracts.cjs',
  'yahoo-shopping-business-api.cjs',
  'yahoo-shopping-api-contracts.cjs',
  'douyin-business-api.cjs',
  'douyin-api-contracts.cjs',
  'kuaishou-business-api.cjs',
  'kuaishou-api-contracts.cjs',
  'alibaba-1688-business-api.cjs',
  'alibaba-1688-api-contracts.cjs',
  'youzan-business-api.cjs',
  'youzan-api-contracts.cjs',
  'icbu-business-api.cjs',
  'icbu-api-contracts.cjs',
  'weimob-business-api.cjs',
  'weimob-api-contracts.cjs',
  'taobao-business-api.cjs',
  'taobao-api-contracts.cjs',
  'jd-business-api.cjs',
  'jd-api-contracts.cjs',
  'aliexpress-business-api.cjs',
  'aliexpress-api-contracts.cjs',
  'mercado-libre-business-api.cjs',
  'mercado-libre-api-contracts.cjs',
  'shopline-graphql-api.cjs',
  'shopline-graphql-contracts.cjs',
  'shopify-setup-requirements.cjs',
  'local-api-credential-codec.cjs',
  'marketplace-seller-api.cjs',
  'storefront-admin-api.cjs',
  'merchant-platform-api.cjs',
  'rakuten-rms-api.cjs',
  'base-shop-api.cjs',
  'qoo10-japan-api.cjs',
  'futureshop-api.cjs',
  'yahoo-shopping-api.cjs',
  'magento-admin-api.cjs',
  'temu-seller-api.cjs',
  'temu-api-contracts.cjs',
  'lazada-seller-api.cjs',
  'lazada-api-contracts.cjs',
  'shein-seller-api.cjs',
  'shein-api-contracts.cjs',
  'alibaba-icbu-api.cjs',
  'aliexpress-seller-api.cjs',
  'proxy-bootstrap.cjs',
]);

const DORMANT_BIN_FILES = Object.freeze([]);

const BUILD_ONLY_BIN_FILES = Object.freeze([
  'tool-parameter-errors.d.cts',
  'project-instructions-contract.d.cts',
  'tool-input-compat.d.cts',
  'builtin-resource-gate.cjs',
  'ensure-runtime.cjs',
  'native-package-gate.cjs',
  'officecli-policy-gate.cjs',
  'packaged-dependency-gate.cjs',
  'packaged-entrypoint-gate.cjs',
  'packaged-resource-gate.cjs',
  'runtime-gate.cjs',
]);

// run-skill.cjs directly loads tsx/cjs. The remaining packages are tsx's real
// transpilation/resolution chain, including the JS launcher that selects the
// target @esbuild executable covered by native-package-gate.cjs.
const PACKAGED_JS_LOADER_FILES = Object.freeze([
  { packageName: 'tsx', entry: 'dist/cjs/index.cjs' },
  { packageName: 'get-tsconfig', entry: 'dist/index.cjs' },
  { packageName: 'resolve-pkg-maps', entry: 'dist/index.cjs' },
  { packageName: 'esbuild', entry: 'lib/main.js' },
]);

// Connector adapters are spawned from app.asar.unpacked/bin. Node resolves
// their npm imports from app.asar.unpacked/node_modules, not from the sibling
// app.asar archive, so every package loaded by the MCP server/stdio/type path
// must be unpacked as one closed runtime. The source lock keeps AJV under the
// SDK while electron-builder flattens it at the packaged root; the other
// packages are hoisted by npm. undici covers the explicit-proxy branch in
// proxy-bootstrap.cjs.
const PACKAGED_MCP_RUNTIME_UNPACK_GLOBS = Object.freeze([
  'node_modules/@modelcontextprotocol/sdk/**/*',
  'node_modules/@modelcontextprotocol/server/**/*',
  'node_modules/@modelcontextprotocol/core/**/*',
  'node_modules/ajv/**/*',
  'node_modules/ajv-formats/**/*',
  'node_modules/zod/**/*',
  'node_modules/zod-to-json-schema/**/*',
  'node_modules/fast-deep-equal/**/*',
  'node_modules/fast-uri/**/*',
  'node_modules/json-schema-traverse/**/*',
  'node_modules/undici/**/*',
  'node_modules/fast-xml-parser/**/*',
  'node_modules/fast-xml-builder/**/*',
  'node_modules/is-unsafe/**/*',
  'node_modules/anynum/**/*',
  'node_modules/@nodable/entities/**/*',
  'node_modules/path-expression-matcher/**/*',
  'node_modules/strnum/**/*',
  'node_modules/xml-naming/**/*',
]);

const PACKAGED_MCP_RUNTIME_FILES = Object.freeze([
  { lockPath: 'node_modules/@modelcontextprotocol/server', packageName: '@modelcontextprotocol/server', entries: ['dist/index.cjs', 'dist/stdio.cjs'] },
  { lockPath: 'node_modules/@modelcontextprotocol/core', packageName: '@modelcontextprotocol/core', entries: ['dist/index.cjs'] },
  {
    lockPath: 'node_modules/@modelcontextprotocol/sdk',
    packageName: '@modelcontextprotocol/sdk',
    entries: ['dist/cjs/server/index.js', 'dist/cjs/server/stdio.js', 'dist/cjs/types.js'],
  },
  {
    lockPath: 'node_modules/@modelcontextprotocol/sdk/node_modules/ajv',
    packagedPath: 'node_modules/ajv',
    packageName: 'ajv',
    entries: ['dist/ajv.js'],
  },
  {
    lockPath: 'node_modules/@modelcontextprotocol/sdk/node_modules/ajv-formats',
    packagedPath: 'node_modules/ajv-formats',
    packageName: 'ajv-formats',
    entries: ['dist/index.js'],
  },
  { lockPath: 'node_modules/zod', packageName: 'zod', entries: ['index.cjs', 'v4/index.cjs'] },
  {
    lockPath: 'node_modules/zod-to-json-schema',
    packageName: 'zod-to-json-schema',
    entries: ['dist/cjs/index.js'],
  },
  {
    lockPath: 'node_modules/fast-deep-equal',
    packageName: 'fast-deep-equal',
    entries: ['index.js'],
  },
  { lockPath: 'node_modules/fast-uri', packageName: 'fast-uri', entries: ['index.js'] },
  {
    lockPath: 'node_modules/json-schema-traverse',
    packageName: 'json-schema-traverse',
    entries: ['index.js'],
  },
  { lockPath: 'node_modules/undici', packageName: 'undici', entries: ['index.js'] },
  { lockPath: 'node_modules/fast-xml-parser', packageName: 'fast-xml-parser', entries: ['lib/fxp.cjs'] },
  { lockPath: 'node_modules/fast-xml-builder', packageName: 'fast-xml-builder', entries: ['lib/fxb.cjs'] },
  { lockPath: 'node_modules/is-unsafe', packageName: 'is-unsafe', entries: ['src/index.js', 'src/index.cjs'] },
  { lockPath: 'node_modules/anynum', packageName: 'anynum', entries: ['anynum.js'] },
  // fast-xml-parser's shipped lib/fxp.cjs bundles its ESM-only dependencies
  // (@nodable/entities, strnum, xml-naming), so they never load at runtime, but
  // the packaged files must still parse as the modules their package.json
  // declares; the verifier reads that `type` instead of assuming CommonJS.
  { lockPath: 'node_modules/@nodable/entities', packageName: '@nodable/entities', entries: ['src/index.js'] },
  { lockPath: 'node_modules/path-expression-matcher', packageName: 'path-expression-matcher', entries: ['lib/pem.cjs'] },
  {
    lockPath: 'node_modules/strnum',
    packageName: 'strnum',
    entries: ['strnum.js'],
    // electron-builder can hoist COS's strnum 1.x and move the XML parser's
    // locked 2.x beside its consumer. Check the nearest package first, just
    // as Node does; an invalid nested package must not fall back to the root.
    packagedPaths: [
      'node_modules/fast-xml-parser/node_modules/strnum',
      'node_modules/strnum',
    ],
  },
  { lockPath: 'node_modules/xml-naming', packageName: 'xml-naming', entries: ['src/index.js'] },
]);

function slash(value) {
  return value.split(path.sep).join('/');
}

function isFile(file) {
  return fs.existsSync(file) && fs.statSync(file).isFile();
}

function requiredFile(label, file) {
  if (!isFile(file)) {
    throw new Error(`[packaged-entrypoint-gate] missing ${label}: ${file}`);
  }
}

function readJson(label, file) {
  requiredFile(label, file);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`[packaged-entrypoint-gate] invalid ${label}: ${file}: ${err.message}`);
  }
}

function assertCommonJsSyntax(label, file) {
  const source = fs.readFileSync(file, 'utf8').replace(/^#![^\r\n]*(?:\r?\n|$)/, '');
  try {
    new vm.Script(Module.wrap(source), { filename: file });
  } catch (err) {
    throw new Error(`[packaged-entrypoint-gate] invalid ${label} syntax: ${file}: ${err.message}`);
  }
}

// Module format the way Node resolves it: the extension wins, then the nearest
// package.json `type` between the entry and the package root (a `dist/cjs`
// scope inside a `type: module` package stays CommonJS). Defaults to CommonJS.
function packagedModuleFormat(packageDir, entry) {
  if (entry.endsWith('.mjs')) return 'esm';
  if (entry.endsWith('.cjs')) return 'cjs';
  let dir = path.dirname(entry);
  const root = path.resolve(packageDir);
  while (true) {
    const manifest = path.join(dir, 'package.json');
    if (fs.existsSync(manifest)) {
      try {
        const type = JSON.parse(fs.readFileSync(manifest, 'utf8')).type;
        if (type === 'module') return 'esm';
        if (type === 'commonjs') return 'cjs';
      } catch {
        return 'cjs';
      }
    }
    if (path.resolve(dir) === root) return 'cjs';
    const parent = path.dirname(dir);
    if (parent === dir) return 'cjs';
    dir = parent;
  }
}

// An ES module cannot be wrapped as CommonJS (`export` is a syntax error there).
// `node --check` resolves the module format from the package's own
// `package.json`, which the packaged payload ships beside the entry.
function assertEsModuleSyntax(label, file) {
  const result = spawnSync(process.execPath, ['--check', file], {
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  if (result.error || result.status !== 0) {
    const detail = result.error ? result.error.message : String(result.stderr || '').trim().split('\n').slice(-1)[0];
    throw new Error(`[packaged-entrypoint-gate] invalid ${label} syntax: ${file}: ${detail}`);
  }
}

function packageLockVersion(packageLock, packageName) {
  return packageLockPathVersion(packageLock, `node_modules/${packageName}`);
}

function packageLockPathVersion(packageLock, lockPath) {
  const version = packageLock?.packages?.[lockPath]?.version;
  if (!version) {
    throw new Error(`[packaged-entrypoint-gate] package-lock.json missing ${lockPath}`);
  }
  return String(version);
}

function sourceBinFiles(projectRoot) {
  const binRoot = path.join(projectRoot, 'bin');
  if (!fs.existsSync(binRoot) || !fs.statSync(binRoot).isDirectory()) {
    throw new Error(`[packaged-entrypoint-gate] missing source bin directory: ${binRoot}`);
  }
  return fs.readdirSync(binRoot, { withFileTypes: true })
    .map((entry) => entry.name)
    .sort();
}

function assertExactFiles(label, actual, expected) {
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);
  const missing = [...expectedSet].filter((name) => !actualSet.has(name));
  const unexpected = [...actualSet].filter((name) => !expectedSet.has(name));
  if (missing.length || unexpected.length) {
    const details = [
      missing.length ? `missing: ${missing.join(', ')}` : '',
      unexpected.length ? `unregistered: ${unexpected.join(', ')}` : '',
    ].filter(Boolean).join('; ');
    throw new Error(`[packaged-entrypoint-gate] ${label} does not match the contract (${details})`);
  }
}

const PACKAGED_IMAGE_RUNTIME_UNPACK_GLOBS = Object.freeze([
  'node_modules/sharp/**/*', 'node_modules/@img/**/*',
  'node_modules/detect-libc/**/*', 'node_modules/semver/**/*',
]);

function verifyBuildFilesConfig(build) {
  const files = Array.isArray(build?.files) ? build.files.map(String) : [];
  const asarUnpack = Array.isArray(build?.asarUnpack) ? build.asarUnpack.map(String) : [];
  if (!files.includes('bin/**/*')) {
    throw new Error('[packaged-entrypoint-gate] build.files must include bin/**/*');
  }
  if (!asarUnpack.includes('bin/**/*')) {
    throw new Error('[packaged-entrypoint-gate] build.asarUnpack must include bin/**/*');
  }
  for (const glob of [...PACKAGED_MCP_RUNTIME_UNPACK_GLOBS, ...PACKAGED_IMAGE_RUNTIME_UNPACK_GLOBS]) {
    if (!files.includes(glob)) {
      throw new Error(`[packaged-entrypoint-gate] build.files must include ${glob}`);
    }
    if (!asarUnpack.includes(glob)) {
      throw new Error(`[packaged-entrypoint-gate] build.asarUnpack must include ${glob}`);
    }
  }

  const expectedExclusions = [...BUILD_ONLY_BIN_FILES, ...DORMANT_BIN_FILES]
    .map((name) => `!bin/${name}`)
    .sort();
  const actualExclusions = files.filter((entry) => entry.startsWith('!bin/')).sort();
  assertExactFiles('build-only bin exclusions', actualExclusions, expectedExclusions);
  return expectedExclusions;
}

function verifyRuntimeConsumerReferences(projectRoot) {
  const catalogRefs = [];
  const activeGoogleIds = [];
  const catalogPattern = /\$\{ORKAS_PC_DIR\}\/bin\/([A-Za-z0-9._-]+\.cjs)/g;
  const activeGooglePattern = /requiredGoogleEntry\(['"]([A-Za-z0-9._-]+)['"]\)/g;
  for (const relativeFile of CONNECTOR_CATALOG_SOURCE_FILES) {
    const file = path.join(projectRoot, ...relativeFile.split('/'));
    requiredFile('connector catalog source', file);
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(catalogPattern)) catalogRefs.push(match[1]);
    for (const match of source.matchAll(activeGooglePattern)) activeGoogleIds.push(match[1]);
  }
  if (activeGoogleIds.length) {
    const googleFile = path.join(projectRoot, ...GOOGLE_CONNECTOR_CATALOG_SOURCE.split('/'));
    requiredFile('Google connector catalog source', googleFile);
    const googleSource = fs.readFileSync(googleFile, 'utf8');
    for (const id of new Set(activeGoogleIds)) {
      const idMarker = `id: '${id}'`;
      const start = googleSource.indexOf(idMarker);
      if (start < 0) {
        throw new Error(`[packaged-entrypoint-gate] active Google connector is missing from catalog-google.ts: ${id}`);
      }
      const next = googleSource.indexOf('\n  {', start + idMarker.length);
      const block = googleSource.slice(start, next < 0 ? googleSource.length : next);
      const adapter = block.match(/\$\{ORKAS_PC_DIR\}\/bin\/([A-Za-z0-9._-]+\.cjs)/)?.[1];
      if (!adapter) {
        throw new Error(`[packaged-entrypoint-gate] active Google connector has no local bin adapter: ${id}`);
      }
      catalogRefs.push(adapter);
    }
  }
  assertExactFiles(
    'active connector catalog entrypoints',
    [...new Set(catalogRefs)].sort(),
    [...CONNECTOR_CATALOG_ENTRYPOINTS].sort(),
  );

  for (const [entrypoint, consumers] of Object.entries(INTERNAL_ENTRYPOINT_CONSUMERS)) {
    for (const relativeFile of consumers) {
      const file = path.join(projectRoot, ...relativeFile.split('/'));
      requiredFile(`${entrypoint} consumer`, file);
      if (!fs.readFileSync(file, 'utf8').includes(entrypoint)) {
        throw new Error(
          `[packaged-entrypoint-gate] ${relativeFile} no longer references runtime entrypoint ${entrypoint}`,
        );
      }
    }
  }
  for (const [entrypoint, consumers] of Object.entries(CONNECTOR_AUTH_ENTRYPOINTS)) {
    for (const relativeFile of consumers) {
      const file = path.join(projectRoot, ...relativeFile.split('/'));
      requiredFile(`${entrypoint} consumer`, file);
      if (!fs.readFileSync(file, 'utf8').includes(entrypoint)) {
        throw new Error(
          `[packaged-entrypoint-gate] ${relativeFile} no longer references auth entrypoint ${entrypoint}`,
        );
      }
    }
  }
}

// Development and beforePack share the executable bridge dependency check.
// These packages are pure JS; the same lock/version contract serves all targets.
function verifyBridgeSdkRuntime(projectRoot) {
  const packageLock = readJson('package-lock.json', path.join(projectRoot, 'package-lock.json'));
  const bridgePackages = PACKAGED_MCP_RUNTIME_FILES.filter(spec =>
    spec.lockPath.startsWith('node_modules/@modelcontextprotocol/server')
    || spec.lockPath.startsWith('node_modules/@modelcontextprotocol/core')
    || spec.packageName === 'zod'
    || spec.packageName === 'zod-to-json-schema');
  for (const spec of bridgePackages) {
    const installed = readJson(`${spec.lockPath} package.json`, path.join(projectRoot, spec.lockPath, 'package.json'));
    if (installed.version !== packageLockPathVersion(packageLock, spec.lockPath)) {
      throw new Error(`[packaged-entrypoint-gate] bridge dependency ${spec.lockPath} does not match package-lock.json`);
    }
  }
  const fromProject = Module.createRequire(path.join(projectRoot, 'package.json'));
  if (typeof fromProject('@modelcontextprotocol/server').McpServer !== 'function'
    || typeof fromProject('@modelcontextprotocol/server/stdio').serveStdio !== 'function'
    || typeof fromProject('zod').toJSONSchema !== 'function'
    || typeof fromProject('zod-to-json-schema').zodToJsonSchema !== 'function') {
    throw new Error('[packaged-entrypoint-gate] bridge dependency exports are unavailable');
  }
}

function verifySourceEntrypointContract(projectRoot) {
  projectRoot = path.resolve(projectRoot);
  const expected = [
    ...PACKAGED_BIN_ENTRYPOINTS,
    ...PACKAGED_BIN_HELPERS,
    ...BUILD_ONLY_BIN_FILES,
    ...DORMANT_BIN_FILES,
  ].sort();
  assertExactFiles('source bin directory', sourceBinFiles(projectRoot), expected);

  for (const name of expected) {
    // Type declarations are build inputs, never executable CommonJS payloads.
    if (BUILD_ONLY_BIN_FILES.includes(name) && name.endsWith('.d.cts')) {
      requiredFile(`source bin/${name}`, path.join(projectRoot, 'bin', name));
    } else if (name.endsWith('.json')) {
      readJson(`source bin/${name}`, path.join(projectRoot, 'bin', name));
    } else {
      assertCommonJsSyntax(`source bin/${name}`, path.join(projectRoot, 'bin', name));
    }
  }

  const packageJson = readJson('package.json', path.join(projectRoot, 'package.json'));
  verifyBuildFilesConfig(packageJson.build);
  verifyRuntimeConsumerReferences(projectRoot);
  const packageLock = readJson('package-lock.json', path.join(projectRoot, 'package-lock.json'));
  require('./packaged-dependency-gate.cjs').verifyNodeRuntimeBuildConfig(packageJson, packageLock);
  for (const spec of PACKAGED_JS_LOADER_FILES) packageLockVersion(packageLock, spec.packageName);
  for (const spec of PACKAGED_MCP_RUNTIME_FILES) packageLockPathVersion(packageLock, spec.lockPath);
  return expected;
}

function requiredPackagedEntrypointVerificationEntries() {
  return [
    ...PACKAGED_BIN_ENTRYPOINTS.map((name) => `entrypoint:bin/${name}`),
    ...PACKAGED_BIN_HELPERS.map((name) => `helper:bin/${name}`),
    ...PACKAGED_JS_LOADER_FILES.map((spec) => `loader:${spec.packageName}`),
    ...PACKAGED_MCP_RUNTIME_FILES.map((spec) => `mcp-runtime:${spec.lockPath}`),
  ];
}

function requiredPackagedConnectorSmokeEntries() {
  return CONNECTOR_RUNTIME_SMOKE_PROFILES.flatMap((profile) => (
    CONNECTOR_RUNTIME_ENTRYPOINTS.map(
      (name) => `connector-smoke:${profile.name}:bin/${name}`,
    )
  ));
}

function boundedOutput(value) {
  const text = String(value || '').trim();
  return text.length <= 1200 ? text : `${text.slice(0, 1200)}…`;
}

function verifyPackagedConnectorRuntime(pcRoot, options = {}) {
  pcRoot = path.resolve(pcRoot);
  const nodeExecutable = path.resolve(options.nodeExecutable || process.execPath);
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(1000, Math.min(Number(options.timeoutMs), 30_000))
    : 10_000;
  requiredFile('connector smoke Node executable', nodeExecutable);

  const baseEnv = { ...process.env };
  // The smoke must resolve solely from app.asar.unpacked. Developer/CI module
  // injection would recreate the exact false green that let 1.6.2 ship.
  delete baseEnv.NODE_PATH;
  delete baseEnv.NODE_OPTIONS;
  delete baseEnv.ORKAS_PROXY_MODE;
  delete baseEnv.ORKAS_PROXY_HTTP_URL;
  delete baseEnv.ORKAS_PROXY_HTTPS_URL;
  delete baseEnv.ORKAS_PROXY_NO_PROXY;

  const verified = [];
  for (const profile of CONNECTOR_RUNTIME_SMOKE_PROFILES) {
    for (const name of CONNECTOR_RUNTIME_ENTRYPOINTS) {
      const entry = path.join(pcRoot, 'bin', name);
      requiredFile(`connector runtime entrypoint bin/${name}`, entry);
      const zoho = name === 'zoho-business-mcp-server.cjs';
      const result = spawnSync(nodeExecutable, zoho ? [entry, 'desk'] : [entry], {
        cwd: pcRoot,
        env: {
          ...baseEnv,
          ELECTRON_RUN_AS_NODE: '1',
          ...profile.env,
          ...(zoho ? { ZOHO_ACCESS_TOKEN: 'packaging-smoke-fixture', ZOHO_REGION: 'us' } : {}),
        },
        input: CONNECTOR_RUNTIME_SMOKE_REQUEST,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      const stderr = boundedOutput(result.stderr);
      if (result.error || result.status !== 0) {
        const reason = result.error
          ? result.error.message
          : `exit ${result.status ?? result.signal ?? 'unknown'}`;
        throw new Error(
          `[packaged-entrypoint-gate] connector smoke failed for ${profile.name} bin/${name}: ${reason}`
          + (stderr ? `: ${stderr}` : ''),
        );
      }
      if (stderr) {
        throw new Error(
          `[packaged-entrypoint-gate] connector smoke wrote stderr for ${profile.name} bin/${name}: ${stderr}`,
        );
      }

      const lines = String(result.stdout || '').trim().split(/\r?\n/).filter(Boolean);
      if (lines.length !== 1) {
        throw new Error(
          `[packaged-entrypoint-gate] connector smoke produced invalid stdio for ${profile.name} bin/${name}`,
        );
      }
      let response;
      try {
        response = JSON.parse(lines[0]);
      } catch (err) {
        throw new Error(
          `[packaged-entrypoint-gate] connector smoke returned invalid JSON for ${profile.name} bin/${name}: ${err.message}`,
        );
      }
      if (response?.id !== 'orkas-packaged-connector-smoke'
          || response?.jsonrpc !== '2.0'
          || typeof response?.result?.protocolVersion !== 'string'
          || !response?.result?.serverInfo?.name
          || !response?.result?.capabilities?.tools) {
        throw new Error(
          `[packaged-entrypoint-gate] connector smoke returned invalid initialize response for ${profile.name} bin/${name}`,
        );
      }
      verified.push(`connector-smoke:${profile.name}:bin/${name}`);
    }
  }

  const missingResults = requiredPackagedConnectorSmokeEntries()
    .filter((entry) => !verified.includes(entry));
  if (missingResults.length) {
    throw new Error(`[packaged-entrypoint-gate] connector smoke has no result for: ${missingResults.join(', ')}`);
  }
  return verified;
}

function verifyPackagedEntrypointPayload(pcRoot, options = {}) {
  pcRoot = path.resolve(pcRoot);
  const projectRoot = path.resolve(options.projectRoot || path.join(__dirname, '..'));
  const binRoot = path.join(pcRoot, 'bin');
  if (!fs.existsSync(binRoot) || !fs.statSync(binRoot).isDirectory()) {
    throw new Error(`[packaged-entrypoint-gate] missing packaged bin directory: ${binRoot}`);
  }
  const actualBinFiles = fs.readdirSync(binRoot, { withFileTypes: true })
    .map((entry) => entry.name)
    .sort();
  assertExactFiles(
    'packaged bin directory',
    actualBinFiles,
    [...PACKAGED_BIN_ENTRYPOINTS, ...PACKAGED_BIN_HELPERS].sort(),
  );

  const verified = [];
  for (const name of PACKAGED_BIN_ENTRYPOINTS) {
    const file = path.join(binRoot, name);
    requiredFile(`runtime entrypoint bin/${name}`, file);
    assertCommonJsSyntax(`runtime entrypoint bin/${name}`, file);
    verified.push(`entrypoint:bin/${name}`);
  }
  for (const name of PACKAGED_BIN_HELPERS) {
    const file = path.join(binRoot, name);
    requiredFile(`runtime helper bin/${name}`, file);
    if (name.endsWith('.json')) readJson(`runtime helper bin/${name}`, file);
    else assertCommonJsSyntax(`runtime helper bin/${name}`, file);
    verified.push(`helper:bin/${name}`);
  }

  const packageLock = options.packageLock
    || readJson('package-lock.json', path.join(projectRoot, 'package-lock.json'));
  const nodeModules = path.join(pcRoot, 'node_modules');
  for (const spec of PACKAGED_JS_LOADER_FILES) {
    const packageDir = path.join(nodeModules, ...spec.packageName.split('/'));
    const packageJson = readJson(`${spec.packageName} package.json`, path.join(packageDir, 'package.json'));
    const expectedVersion = packageLockVersion(packageLock, spec.packageName);
    if (String(packageJson.version || '') !== expectedVersion) {
      throw new Error(
        `[packaged-entrypoint-gate] ${spec.packageName} version mismatch: packaged=${packageJson.version || '(missing)'} lock=${expectedVersion}`,
      );
    }
    const entry = path.join(packageDir, ...spec.entry.split('/'));
    requiredFile(`${spec.packageName} loader ${spec.entry}`, entry);
    assertCommonJsSyntax(`${spec.packageName} loader ${spec.entry}`, entry);
    verified.push(`loader:${spec.packageName}`);
  }

  for (const spec of PACKAGED_MCP_RUNTIME_FILES) {
    const candidates = (spec.packagedPaths || [spec.packagedPath || spec.lockPath])
      .map((relativePath) => path.join(pcRoot, ...relativePath.split('/')));
    const packageDir = candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
    const packageJson = readJson(`${spec.packageName} package.json`, path.join(packageDir, 'package.json'));
    const expectedVersion = packageLockPathVersion(packageLock, spec.lockPath);
    if (String(packageJson.version || '') !== expectedVersion) {
      throw new Error(
        `[packaged-entrypoint-gate] ${spec.lockPath} version mismatch: packaged=${packageJson.version || '(missing)'} lock=${expectedVersion}`,
      );
    }
    for (const relativeEntry of spec.entries) {
      const entry = path.join(packageDir, ...relativeEntry.split('/'));
      requiredFile(`${spec.packageName} runtime ${relativeEntry}`, entry);
      const format = spec.format || packagedModuleFormat(packageDir, entry);
      if (format === 'esm') assertEsModuleSyntax(`${spec.packageName} runtime ${relativeEntry}`, entry);
      else assertCommonJsSyntax(`${spec.packageName} runtime ${relativeEntry}`, entry);
    }
    verified.push(`mcp-runtime:${spec.lockPath}`);
  }

  const missingResults = requiredPackagedEntrypointVerificationEntries()
    .filter((entry) => !verified.includes(entry));
  if (missingResults.length) {
    throw new Error(`[packaged-entrypoint-gate] verifier has no result for: ${missingResults.join(', ')}`);
  }
  return verified;
}

module.exports = {
  PACKAGED_IMAGE_RUNTIME_UNPACK_GLOBS,
  BUILD_ONLY_BIN_FILES,
  CONNECTOR_CATALOG_ENTRYPOINTS,
  CONNECTOR_AUTH_ENTRYPOINTS,
  CONNECTOR_RUNTIME_ENTRYPOINTS,
  CONNECTOR_RUNTIME_SMOKE_PROFILES,
  PACKAGED_BIN_HELPERS,
  CONNECTOR_CATALOG_SOURCE_FILES,
  DORMANT_BIN_FILES,
  GOOGLE_CONNECTOR_CATALOG_SOURCE,
  INTERNAL_ENTRYPOINT_CONSUMERS,
  PACKAGED_BIN_ENTRYPOINTS,
  PACKAGED_JS_LOADER_FILES,
  PACKAGED_MCP_RUNTIME_FILES,
  PACKAGED_MCP_RUNTIME_UNPACK_GLOBS,
  requiredPackagedConnectorSmokeEntries,
  requiredPackagedEntrypointVerificationEntries,
  verifyBuildFilesConfig,
  verifyPackagedConnectorRuntime,
  verifyPackagedEntrypointPayload,
  verifySourceEntrypointContract,
  verifyBridgeSdkRuntime,
};
