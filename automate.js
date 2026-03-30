#!/usr/bin/env node
'use strict';

// Preflight: checks deps and Playwright browser before loading anything else
require('./preflight');

require('dotenv').config({ quiet: true });
const { chromium }   = require('playwright');
const { parse }      = require('csv-parse/sync');
const ExcelJS        = require('exceljs');
const fs             = require('fs');
const path           = require('path');
const readline       = require('readline');

// ─── Config ──────────────────────────────────────────────────────────────────
const NS_ACCOUNT_ID = process.env.NS_ACCOUNT_ID;
if (!NS_ACCOUNT_ID) {
  console.error('\n❌ NS_ACCOUNT_ID is not set. Copy .env.example to .env and fill it in.\n');
  process.exit(1);
}
const NS_BASE = `https://${NS_ACCOUNT_ID}.app.netsuite.com`;

const args = process.argv.slice(2);
const AUTO = args.includes('--auto'); // skip all prompts, use defaults
const OUTSOURCING_CHARGE_TEMPLATE = `${NS_BASE}/app/common/item/item.nl?id=29845&e=T&cp=T`;
const ASSEMBLY_TEMPLATE           = `${NS_BASE}/app/common/item/item.nl?id=29738&e=T&cp=T`;
const ISSUES_URL    = 'https://github.com/TheWolfOfWalmart/NS-Proto-Automation/issues';
const AUTH_STATE    = path.join(__dirname, '.ns_auth.json');
const RESULTS_FILE  = path.join(__dirname, 'results.xlsx');

// ─── CLI helpers ─────────────────────────────────────────────────────────────
const log        = (msg) => console.log(msg);
const logOk      = (msg) => console.log(`  ✓ ${msg}`);
const logError   = (msg) => console.error(`  ✗ ${msg}`);
const logSection = (msg) => console.log(`\n[${msg}]`);

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question, ans => { rl.close(); resolve(ans.trim()); }));
}

async function confirm(question) {
  if (AUTO) { log(`${question} [auto: Y]`); return true; }
  const ans = await ask(`${question} [Y/n] `);
  return !ans || ans.toLowerCase() === 'y';
}

// ─── CSV parsing ─────────────────────────────────────────────────────────────
const REQUIRED_COLUMNS = ['uid', 'description', 'project_code'];

function loadParts(csvPath) {
  if (!fs.existsSync(csvPath)) {
    log(`\n❌ CSV file not found: ${csvPath}`);
    log('   Create a parts.csv from the template and try again.\n');
    process.exit(1);
  }

  const rows = parse(fs.readFileSync(csvPath, 'utf8'), {
    columns: true, skip_empty_lines: true, trim: true,
  });

  if (rows.length === 0) {
    log('\n❌ parts.csv has no data rows.\n');
    process.exit(1);
  }

  const missing = REQUIRED_COLUMNS.filter(col => !(col in rows[0]));
  if (missing.length > 0) {
    log(`\n❌ parts.csv is missing required columns: ${missing.join(', ')}`);
    log('   Required: uid, description, project_code');
    log('   Optional: rev (default: A), qty/ assembly (default: 1)\n');
    process.exit(1);
  }

  return rows.map((row, i) => ({
    uid:          row.uid,
    description:  row.description,
    project_code: row.project_code,
    rev:          row.rev || 'A',
    qty:          row['qty/ assembly'] || '1',
    _row:         i + 2,
  }));
}

function previewParts(parts) {
  log('\n┌─ Parts to process ──────────────────────────────────────────────────');
  log(`│  ${'Row'.padEnd(4)} ${'UID'.padEnd(16)} ${'Rev'.padEnd(4)} ${'Qty'.padEnd(4)} ${'Project'.padEnd(10)} Description`);
  log('│  ' + '─'.repeat(70));
  for (const p of parts) {
    log(`│  ${String(p._row).padEnd(4)} ${p.uid.padEnd(16)} ${p.rev.padEnd(4)} ${p.qty.padEnd(4)} ${p.project_code.padEnd(10)} ${p.description}`);
  }
  log('└─────────────────────────────────────────────────────────────────────');
}

// ─── Auth — manual browser login ─────────────────────────────────────────────
async function getAuthenticatedPage(browser) {
  // Try to resume a saved session first
  if (fs.existsSync(AUTH_STATE)) {
    try {
      const context = await browser.newContext({ storageState: AUTH_STATE });
      const page = await context.newPage();
      await page.goto(`${NS_BASE}/app/center/card.nl`, { timeout: 15000 });
      if (!page.url().includes('/login/')) {
        logOk('Resumed saved session (no login needed)');
        return { context, page };
      }
      await context.close();
    } catch {
      // Session expired or invalid — fall through to manual login
    }
  }

  // Open browser and let the user log in
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('https://system.netsuite.com/pages/customerlogin.jsp?country=US');

  log('\n  A browser window has opened. Please log in to NetSuite.');
  if (!AUTO) {
    await ask('  Press Enter when you are logged in...');
    log('');
  } else {
    log('  Waiting for login (auto mode — log in to the browser)...');
    await page.waitForURL(/\/app\/center\//, { timeout: 300000 });
  }

  await context.storageState({ path: AUTH_STATE });
  logOk('Logged in — session saved for next run');
  return { context, page };
}

// ─── NetSuite interaction helpers ────────────────────────────────────────────
async function clickSave(page) {
  // Wait for NetSuite's in-app notification to appear, then dismiss it
  // It fires after networkidle on every new form copy and blocks the Save button
  try {
    await page.waitForSelector('#dadNotifBtnClose', { timeout: 4000 });
    await page.evaluate(() => document.getElementById('dadNotifBtnClose').click());
    await page.waitForTimeout(400);
  } catch {
    // No notification appeared — proceed
  }
  // Outsourcing charge form uses #btn_multibutton_submitter (split-button widget);
  // assembly template forms use input#submitter. Try the former first.
  const multiBtn = page.locator('#btn_multibutton_submitter');
  if (await multiBtn.count() > 0) {
    await multiBtn.click();
  } else {
    await page.locator('input#submitter').last().click();
  }
}

async function setWorkCenter(page, value) {
  await page.evaluate((val) => {
    const el = document.getElementById('inpt_custitem_item_work_center_11');
    if (!el) throw new Error('Work Center field not found');
    el.value = val;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
}

async function ensurePhantomUnchecked(page) {
  await page.evaluate(() => {
    const el = document.getElementById('isphantom_fs_inp');
    if (el && el.checked) el.click();
  });
}

async function clickManufacturingTab(page) {
  // Click via JS evaluate — more reliable than Playwright locator for NetSuite tabs
  await page.evaluate(() => {
    const mfgTab = Array.from(document.querySelectorAll('a'))
      .find(a => a.textContent.trim() === 'Manufacturing');
    if (!mfgTab) throw new Error('Manufacturing tab not found in DOM');
    mfgTab.click();
  });
  // Wait for the BoM section header to be visible — skip fixed delay, just wait on the element.
  await page.locator('a[href*="billofmaterials"]:not([href*="new"])').first().waitFor({ state: 'visible', timeout: 10000 });
}


async function waitForNewTab(context, triggerFn) {
  const [newPage] = await Promise.all([
    context.waitForEvent('page', { timeout: 15000 }),
    triggerFn(),
  ]);
  await newPage.waitForLoadState('domcontentloaded');
  return newPage;
}

// ─── BoM + Revision ───────────────────────────────────────────────────────────
// Returns the NetSuite BoM record ID (string) so openBoMAndCreateRevision can open it directly.
async function createBoM(page, bomName) {
  await clickManufacturingTab(page);

  const bomInput = page.locator('#billofmaterials_billofmaterials_display');
  await bomInput.scrollIntoViewIfNeeded();

  // Try linking an existing BoM first (handles re-runs where BoM already exists)
  await bomInput.fill(bomName);
  await bomInput.press('Tab');
  // Wait for NetSuite to either resolve the record (previousvalue set) or give up (~500ms).
  // Using a short poll avoids the 1500ms fixed wait on the happy path.
  await page.waitForFunction((name) => {
    const el = document.getElementById('billofmaterials_billofmaterials_display');
    return !el || el.getAttribute('previousvalue') !== null || document.activeElement !== el;
  }, bomName, { timeout: 3000 }).catch(() => {});

  // previousvalue is only set when NetSuite actually resolves a record.
  // el.value could just be the raw typed text — don't use it as a resolution signal.
  const resolved = await page.evaluate((name) => {
    const el = document.getElementById('billofmaterials_billofmaterials_display');
    return el?.getAttribute('previousvalue') === name;
  }, bomName);

  let bomId;
  if (resolved) {
    // Wait for the hidden ID field to be populated — may be slightly async after Tab resolution.
    // Fallback: use NetSuite's getSelectValue (what the popup_link uses internally).
    await page.waitForFunction(() => {
      const hddn = document.getElementById('hddn_billofmaterials_billofmaterials_fs')?.value;
      if (hddn) return true;
      try {
        const sel = getFormElementViaFormName('billofmaterials_form', 'billofmaterials');
        return (getSelectValue(sel) || '').length > 0;
      } catch { return false; }
    }, { timeout: 5000 }).catch(() => {});

    bomId = await page.evaluate(() => {
      const hddn = document.getElementById('hddn_billofmaterials_billofmaterials_fs')?.value;
      if (hddn) return hddn;
      try {
        const sel = getFormElementViaFormName('billofmaterials_form', 'billofmaterials');
        return getSelectValue(sel) || null;
      } catch { return null; }
    });
    if (!bomId) throw new Error(`BoM "${bomName}" resolved (previousvalue set) but ID not found in hddn or SELECT`);
  } else {
    // BoM doesn't exist — create via New button popup.
    // Hover the BoM section container (always visible, reveals New/Open buttons)
    // rather than the display input (may be inactive after Tab moves focus away).
    const bomContainer = page.locator('#billofmaterials_layer');
    await bomContainer.scrollIntoViewIfNeeded();
    await bomContainer.hover();
    await page.waitForTimeout(150);
    const bomNewTab = await waitForNewTab(page.context(), () =>
      page.locator('a[href*="billofmaterials_new"]').click({ force: true })
    );
    await bomNewTab.waitForSelector('#name', { timeout: 30000 });
    await bomNewTab.fill('#name', bomName);
    await clickSave(bomNewTab);
    // The popup uses l=T (link mode) — it doesn't redirect to id=NNNN.
    // Instead it fires a callback that sets the parent form's hidden field, then closes.
    await bomNewTab.waitForEvent('close', { timeout: 20000 }).catch(() => bomNewTab.close());
    await page.waitForTimeout(1000);
    // Read the BoM ID that the close callback set in the parent form.
    // Must read HERE — before any subsequent clickManufacturingTab can clear the hddn field.
    bomId = await page.evaluate(() => {
      const hddn = document.getElementById('hddn_billofmaterials_billofmaterials_fs')?.value;
      if (hddn) return hddn;
      try { return getSelectValue(getFormElementViaFormName('billofmaterials_form', 'billofmaterials')) || null; }
      catch { return null; }
    });
    if (!bomId) throw new Error(`Created BoM "${bomName}" but close callback did not set parent form BoM ID`);
  }

  logOk(`BoM: ${bomName} (id=${bomId})`);
  return bomId;
}

async function openBoMAndCreateRevision(page, bomId, revName, components) {
  // We always have bomId — open the BoM directly via Playwright's newPage() to avoid
  // Chromium's popup blocker (which can refuse window.open() from evaluate()).
  const bomTab = await page.context().newPage();
  await bomTab.goto(`${NS_BASE}/app/accounting/manufacturing/bom.nl?id=${bomId}`);
  // Wait for the "Create New Revision" button rather than a fixed delay
  await bomTab.waitForSelector('input[value*="New Revision"], a:has-text("New Revision")', { timeout: 15000 });

  // Click "Create New Revision"
  const revTab = await waitForNewTab(bomTab.context(), async () => {
    const clicked = await bomTab.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('input[type=button], button, a'))
        .find(el => (el.value || el.textContent || '').includes('New Revision'));
      if (!btn) return false;
      btn.click();
      return true;
    });
    if (!clicked) throw new Error('"Create New Revision" button not found');
  });

  await revTab.waitForSelector('#name', { timeout: 30000 });
  await revTab.fill('#name', revName);

  for (const itemName of (components || [])) {
    await revTab.fill('#component_item_display', itemName);
    await revTab.keyboard.press('Tab');
    // Wait for the autocomplete to resolve (field gets a data-attribute or loses focus state)
    await revTab.waitForFunction(() => {
      const el = document.getElementById('component_item_display');
      return !el || el.getAttribute('previousvalue') !== null || document.activeElement !== el;
    }, { timeout: 3000 }).catch(() => {});
    const added = await revTab.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('input[type=button], button'))
        .find(el => (el.value || el.textContent || '').trim() === 'Add');
      if (!btn) return false;
      btn.click();
      return true;
    });
    if (!added) throw new Error(`"Add" button not found after entering: ${itemName}`);
    await revTab.waitForTimeout(300);
  }

  await clickSave(revTab);
  await revTab.waitForEvent('close', { timeout: 20000 }).catch(() => {});
  await bomTab.close().catch(() => {});
  const suffix = components?.length
    ? ` (${components.length} component${components.length > 1 ? 's' : ''})`
    : ' (no components — machine shop fills this)';
  logOk(`Revision: ${revName}${suffix}`);
}

function getRecordId(page) {
  return new URL(page.url()).searchParams.get('id');
}

function nsUrl(id) {
  return `${NS_BASE}/app/common/item/item.nl?id=${id}`;
}

// ─── Steps ───────────────────────────────────────────────────────────────────
async function step1_outsourcingCharge(page, { uid }) {
  logSection('Step 1: Outsourcing Charge');
  const name = `Outsourcing Charge - Anodization - ${uid} - Type II Black`;

  await page.goto(OUTSOURCING_CHARGE_TEMPLATE);
  await page.waitForSelector('#itemid', { timeout: 30000 });
  await page.fill('#itemid', name);
  await clickSave(page);
  await page.waitForURL(/id=\d+/, { timeout: 30000 });

  const id = getRecordId(page);
  logOk(`id=${id}  ${nsUrl(id)}`);
  return { name, id, url: nsUrl(id) };
}

async function step2_preOSP(page, { uid, description, project_code, rev }) {
  logSection('Step 2: preOSP Part');
  const name = `${uid} - preANO`;

  await page.goto(ASSEMBLY_TEMPLATE);
  await page.waitForSelector('#itemid', { timeout: 30000 });

  await page.fill('#itemid',      name);
  await page.fill('#displayname', name);
  await page.fill('#custitemuid', uid);
  await page.fill('#description', description);
  await page.fill('#custitem361', project_code);
  await setWorkCenter(page, 'Machining');
  await ensurePhantomUnchecked(page);

  const preAnoBomId = await createBoM(page, `${uid} - preANO - BoM`);
  await openBoMAndCreateRevision(page, preAnoBomId, `${uid} - preANO - REV ${rev}`, []);

  await clickSave(page);
  await page.waitForURL(/id=\d+/, { timeout: 30000 });

  const id = getRecordId(page);
  logOk(`id=${id}  ${nsUrl(id)}`);
  return { name, id, url: nsUrl(id) };
}

async function step3_postOSP(page, { uid, description, project_code, rev }, outsourcingChargeName) {
  logSection('Step 3: postOSP Part');
  const name = uid;

  await page.goto(ASSEMBLY_TEMPLATE);
  await page.waitForSelector('#itemid', { timeout: 30000 });

  await page.fill('#itemid',      name);
  await page.fill('#displayname', name);
  await page.fill('#custitemuid', uid);
  await page.fill('#description', description);
  await page.fill('#custitem361', project_code);
  await setWorkCenter(page, 'External Vendor');
  await ensurePhantomUnchecked(page);

  const postBomId = await createBoM(page, `${uid} - BoM`);
  await openBoMAndCreateRevision(page, postBomId, `${uid} - REV ${rev}`, [
    outsourcingChargeName,
    `${uid} - preANO`,
  ]);

  await clickSave(page);
  await page.waitForURL(/id=\d+/, { timeout: 30000 });

  const id = getRecordId(page);
  logOk(`id=${id}  ${nsUrl(id)}`);
  return { name, id, url: nsUrl(id) };
}

// ─── Per-part orchestration ───────────────────────────────────────────────────
async function processPart(page, part) {
  log(`\n${'═'.repeat(60)}`);
  log(`Processing: ${part.uid} — ${part.description}`);
  log('═'.repeat(60));

  // All steps may fail if the record already exists (NetSuite rejects duplicate names).
  // In each case, derive the name deterministically and continue.
  let charge;
  try {
    charge = await step1_outsourcingCharge(page, part);
  } catch (err) {
    const derivedName = `Outsourcing Charge - Anodization - ${part.uid} - Type II Black`;
    logError(`Step 1 failed (${err.message}) — assuming record exists as: ${derivedName}`);
    charge = { name: derivedName, id: null, url: null };
  }

  let preOSP;
  try {
    preOSP = await step2_preOSP(page, part);
  } catch (err) {
    const derivedName = `${part.uid} - preANO`;
    logError(`Step 2 failed (${err.message}) — assuming record exists as: ${derivedName}`);
    preOSP = { name: derivedName, id: null, url: null };
  }

  let postOSP;
  try {
    postOSP = await step3_postOSP(page, part, charge.name);
  } catch (err) {
    const derivedName = part.uid;
    logError(`Step 3 failed (${err.message}) — assuming record exists as: ${derivedName}`);
    postOSP = { name: derivedName, id: null, url: null };
  }

  log(`\n  ✅ ${part.uid} complete`);
  return { charge, preOSP, postOSP };
}

// ─── Results spreadsheet ──────────────────────────────────────────────────────
const LINK_STYLE = { font: { color: { argb: 'FF0563C1' }, underline: true } };
const HEADER_STYLE = { font: { bold: true }, fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } } };

async function writeResults(parts, results) {
  const wb = new ExcelJS.Workbook();

  // Load existing workbook if it exists (to append a new sheet)
  if (fs.existsSync(RESULTS_FILE)) {
    await wb.xlsx.readFile(RESULTS_FILE).catch(() => {});
  }

  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16).replace(/:/g, '.');
  const ws = wb.addWorksheet(timestamp);

  // Headers
  const headers = ['UID', 'Description', 'Project Code', 'Rev', 'Qty/Assembly',
                   'Outsourcing Charge', 'preOSP Part', 'postOSP Part', 'Status', 'Error'];
  ws.addRow(headers);
  ws.getRow(1).eachCell(cell => Object.assign(cell, HEADER_STYLE));
  ws.columns = [
    { width: 16 }, { width: 30 }, { width: 14 }, { width: 6 }, { width: 14 },
    { width: 52 }, { width: 24 }, { width: 16 }, { width: 10 }, { width: 40 },
  ];

  for (const { part, result } of results) {
    const row = ws.addRow([
      part.uid, part.description, part.project_code, part.rev, part.qty,
      null, null, null, // links filled below
      result.error ? 'Failed' : 'Success',
      result.error || '',
    ]);

    if (result.records) {
      const setCell = (cell, { name, url }) => {
        if (url) {
          cell.value = { text: name, hyperlink: url };
          Object.assign(cell, LINK_STYLE);
        } else {
          cell.value = name; // record existed before this run — no URL captured
        }
      };
      setCell(row.getCell(6), result.records.charge);
      setCell(row.getCell(7), result.records.preOSP);
      setCell(row.getCell(8), result.records.postOSP);
    }

    // Color status cell
    const statusCell = row.getCell(9);
    statusCell.fill = {
      type: 'pattern', pattern: 'solid',
      fgColor: { argb: result.error ? 'FFFFC7CE' : 'FFC6EFCE' },
    };
  }

  try {
    await wb.xlsx.writeFile(RESULTS_FILE);
    logOk(`Results saved: ${RESULTS_FILE}`);
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'EACCES') {
      // File is open in Excel — write to a uniquely-named fallback instead
      const fallback = RESULTS_FILE.replace('.xlsx', `_${Date.now()}.xlsx`);
      await wb.xlsx.writeFile(fallback);
      logOk(`Results saved (close results.xlsx before next run to append): ${fallback}`);
    } else {
      throw err;
    }
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  const csvPath = args.find(a => !a.startsWith('--')) || path.join(__dirname, 'parts.csv');

  log('\n╔══════════════════════════════════════════════╗');
  log('║   NetSuite Anodize Proto Automation          ║');
  log('╚══════════════════════════════════════════════╝');

  // ─── Interrupt handler ───────────────────────────────────────────────────
  let interrupted = false;
  process.on('SIGINT', () => {
    if (interrupted) {
      log('\nForce quitting...');
      process.exit(1);
    }
    interrupted = true;
    log('\n\n⚠  Ctrl+C caught — will stop after current part finishes.');
    log('   Press Ctrl+C again to force quit immediately.');
    log(`\n   If you hit a bug, please file an issue: ${ISSUES_URL}`);
    log('   Include: the part UID, the error message, and a screenshot of the browser.');
  });

  const parts = loadParts(csvPath);
  previewParts(parts);

  log(`\nThis will create ${parts.length * 3} NetSuite records (outsourcing charge + preOSP + postOSP per part).`);
  const go = await confirm('Proceed?');
  if (!go) { log('\nAborted.\n'); process.exit(0); }

  let SLOW_MO;
  if (AUTO) {
    SLOW_MO = 400;
    log('Speed mode: Normal (auto)');
    log('⚠  If anything looks wrong, press Ctrl+C to stop after the current part.');
    log(`   Bugs / unexpected errors → ${ISSUES_URL}`);
  } else {
    log('\nSpeed mode:');
    log('  1) Normal  — 400ms between actions (default, good for watching)');
    log('  2) Slow    — 1000ms between actions (easier to follow / debug)');
    log('  3) Fast    — no delay (use once you trust it works)');
    log('');
    log('⚠  If anything looks wrong, press Ctrl+C to stop after the current part.');
    log(`   Bugs / unexpected errors → ${ISSUES_URL}`);
    log('');
    const modeAns = await ask('Select [1/2/3, default 1]: ');
    SLOW_MO = modeAns === '2' ? 1000 : modeAns === '3' ? 0 : 400;
    log('');
  }

  const browser = await chromium.launch({ headless: false, slowMo: SLOW_MO });
  const { context, page } = await getAuthenticatedPage(browser);

  const results = [];

  for (const part of parts) {
    try {
      const records = await processPart(page, part);
      results.push({ part, result: { records } });
    } catch (err) {
      logError(`Failed on ${part.uid}: ${err.message}`);
      results.push({ part, result: { error: err.message } });

      if (!interrupted) {
        const skip = await confirm('  Skip this part and continue?');
        if (!skip) { log('\nStopped early.\n'); break; }
      }
    }

    if (interrupted) { log('\nStopped after interrupt.\n'); break; }
  }

  await context.storageState({ path: AUTH_STATE }).catch(() => {});
  await browser.close();

  await writeResults(parts, results);

  // ─── Summary ───────────────────────────────────────────────────────────────
  const succeeded = results.filter(r => !r.result.error);
  const failed    = results.filter(r =>  r.result.error);

  log('\n' + '═'.repeat(60));
  log('SUMMARY');
  log('═'.repeat(60));
  log(`  Succeeded: ${succeeded.length}`);
  for (const { part } of succeeded) log(`    ✓ ${part.uid}`);

  if (failed.length > 0) {
    log(`  Failed:    ${failed.length}`);
    for (const { part, result } of failed) log(`    ✗ ${part.uid}: ${result.error}`);
    log('');
    log('  If this was an unexpected error, please file an issue:');
    log(`  ${ISSUES_URL}`);
    log('  Include: the part UID, the error message above, and a screenshot if possible.');
  }

  log('');
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch(err => {
  console.error('\n❌ Unhandled error:', err.message);
  console.error(`\nPlease file an issue at: ${ISSUES_URL}`);
  console.error('Include this full error message and the part you were processing.\n');
  process.exit(1);
});
