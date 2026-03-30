'use strict';
/**
 * preflight.js — Synchronous dependency checks.
 * require()'d at the top of automate.js before any external modules are loaded.
 * No credentials or .env required — login is handled interactively in the browser.
 */

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// ─── 1. npm packages ─────────────────────────────────────────────────────────
const nodeModules = path.join(__dirname, 'node_modules');
if (!fs.existsSync(nodeModules)) {
  console.log('\n  Installing dependencies (first run only)...\n');
  try {
    execSync('npm install', { stdio: 'inherit', cwd: __dirname });
    console.log('');
  } catch {
    console.error('\n❌ npm install failed. Check your Node/npm setup and try again.\n');
    process.exit(1);
  }
}

// ─── 2. Playwright module sanity check ───────────────────────────────────────
try {
  require.resolve('playwright');
} catch {
  console.error('\n❌ Playwright package not found despite node_modules existing.');
  console.error('   Try deleting node_modules and re-running the script to reinstall.\n');
  process.exit(1);
}

// ─── 3. Playwright Chromium browser binary ───────────────────────────────────
const { chromium } = require('playwright');
let executablePath;
try {
  executablePath = chromium.executablePath();
} catch {
  executablePath = null;
}

if (!executablePath || !fs.existsSync(executablePath)) {
  console.log('\n  Installing Playwright Chromium browser (~150 MB, first run only)...\n');
  try {
    execSync('npx playwright install chromium', { stdio: 'inherit', cwd: __dirname });
    console.log('');
  } catch {
    console.error('\n❌ Browser install failed. Try running `npx playwright install chromium` manually.\n');
    process.exit(1);
  }
}
