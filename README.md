# NetSuite Proto Automation

Browser automation that eliminates manual NetSuite data entry for anodized prototyping parts. Fill out a spreadsheet, run the script, and all three records per part — outsourcing charge, preOSP assembly, and postOSP assembly with Bills of Materials — are created automatically while you do something else.

## Why this exists

Creating a full anodize prototype record set in NetSuite manually takes **~1.5 hours per part**: navigating templates, copying records, filling fields across multiple tabs, creating BoMs, creating revisions, and linking components. A single assembly with 16 anodized parts represents **24 hours of data entry** at ~$1,200 in engineering time.

This script brings that to **~3 minutes of setup** and an unattended run.

| | Manual | Automated |
|---|---|---|
| Time per part | ~1.5 hrs | ~2–3 min (unattended) |
| 16-part assembly | ~24 hrs | ~15 min total |
| Engineering cost (@ $50/hr) | ~$1,200 | ~$12 |
| Error rate | Human | Deterministic |


---

## Tech stack

Built with **Node.js** and **[Playwright](https://playwright.dev/)** — a browser automation framework originally developed at Microsoft. The script drives a real Chromium browser window, interacting with NetSuite's UI the same way a human would: clicking tabs, filling fields, opening popups, and reading DOM state to confirm each action before proceeding.

Key design decisions:
- **Headed mode** (visible browser) — the automation is transparent and easy to monitor or interrupt
- **Self-installing** — on first run, the script installs its own npm dependencies and Playwright's browser binary; no manual setup beyond Node.js
- **Session caching** — NetSuite login credentials are never stored; only the browser session token is saved locally and reused until it expires
- **Graceful recovery** — if a record already exists (re-runs, partial failures), the script detects the duplicate, falls back to a derived name, and continues with remaining parts
- **Audit trail** — each run appends a timestamped sheet to `results.xlsx` with clickable links to every created NetSuite record
- **Speed selector** — built-in throttle control trades visibility for throughput; Normal mode (400ms delay) is good for a first run, Fast mode (no delay) cuts a 16-part batch to under 10 minutes

---

## What it creates

For each part, in strict dependency order:

1. **Outsourcing Charge** — `Outsourcing Charge - Anodization - {uid} - Type II Black`
2. **preOSP Assembly** — `{uid} - preANO` (Work Center: Machining, with BoM and empty revision — machine shop fills components)
3. **postOSP Assembly** — `{uid}` (Work Center: External Vendor, with BoM revision linking the outsourcing charge and preOSP part)

---

## Requirements

- [Node.js](https://nodejs.org/) v16 or higher
- Internet access to NetSuite

No other installs needed up front — the script handles everything else on first run.

---

## Setup (first time only)

1. Clone or download this repository
2. Copy `.env.example` to `.env` and fill in your NetSuite account ID:
   ```
   NS_ACCOUNT_ID=your_account_id_here
   ```
3. Run the script — it will install npm packages and the Playwright browser automatically:
   ```
   node automate.js
   ```

---

## Usage

### 1. Fill out `parts.csv`

Open `parts.csv` in Excel or any spreadsheet app. Add one row per part:

| Column | Required | Description | Example |
|---|---|---|---|
| `uid` | Yes | Part SKU | `RRS-00XXXXX` |
| `description` | Yes | Description on sales order | `PDM Description` |
| `project_code` | Yes | PDM note field | `CL000XX` |
| `rev` | No | BoM revision letter (default: `A`) | `A` |
| `qty/ assembly` | No | BoM component quantity (default: `1`) | `1` |

Save as CSV (File → Save As → CSV UTF-8).

### 2. Run the script

```
node automate.js
```

Or double-click `start.bat` on Windows.

Or with a custom CSV path:

```
node automate.js path/to/your/parts.csv
```

After confirming the part list, choose a speed mode:

| Option | Delay | When to use |
|---|---|---|
| 1 — Normal *(default)* | 400ms | Good for watching progress |
| 2 — Slow | 1000ms | Easier to follow, better for debugging |
| 3 — Fast | None | Once you trust it works |

**To interrupt:** press `Ctrl+C`. The script finishes the current part, writes partial results, then stops. Press twice to force quit.

### 3. Log in

A browser window will open to the NetSuite login page. Log in normally — the script resumes automatically once you reach the dashboard.

> Your session is saved locally after login. Subsequent runs skip this step until the session expires.

### 4. Review results

When finished, open `results.xlsx`. Each run adds a timestamped sheet with clickable links to every created record and a color-coded status column.

---

## If something goes wrong

- The script will offer to skip a failed part and continue with the rest
- Check the terminal output for the specific error message
- If it looks like a script bug (not a data issue), please file an issue:

  **https://github.com/TheWolfOfWalmart/NS-Proto-Automation/issues**

  Include: the part UID, the full error message, and a browser screenshot if possible.

---

## Files

```
automate.js      — main script
preflight.js     — dependency checks (runs automatically)
parts.csv        — fill this in before each run
.env.example     — copy to .env and add your NS_ACCOUNT_ID
results.xlsx     — generated after each run (not committed)
start.bat        — Windows double-click launcher
```

---

## Notes for developers

- The script runs Playwright in **headed mode** (visible browser) intentionally — makes it easy to catch NetSuite UI changes and monitor progress
- NetSuite session token is cached in `.ns_auth.json` (gitignored) — delete to force a fresh login
- The Manufacturing tab must be clicked before the BoM field is accessible; the script clicks it via `page.evaluate()` rather than a Playwright locator for reliability across NetSuite UI states
- BoM tabs are opened via `context.newPage() + goto()` rather than `window.open()` to bypass Chromium's popup blocker
- If NetSuite updates its UI and a selector breaks, the most likely culprits are: BoM display field (`#billofmaterials_billofmaterials_display`), BoM hidden ID field (`#hddn_billofmaterials_billofmaterials_fs`), and Work Center field (`#inpt_custitem_item_work_center_11`)
