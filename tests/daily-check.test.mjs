// Characterization tests: scripts/daily-check.mjs, the 8 pm and 9 pm email job.
// Runs the real script in a child process with fake firebase-admin, nodemailer and jsPDF,
// and records every email it would send and every database write. Nothing is sent.
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { snap } from "./harness/boot.mjs";
import { KEY, DAY, PRE, SUN, at, dayDocs } from "./harness/fixtures.mjs";

const SCRIPTS = fileURLToPath(new URL("../scripts/", import.meta.url));
const HOOKS = new URL("./harness/hooks.mjs", import.meta.url).href;
const dir = mkdtempSync(path.join(tmpdir(), "daily-check-"));
let n = 0;

// Timestamps become {"__ts": iso} so the fake admin SDK can turn them back into Timestamps
const toJson = docs => JSON.parse(JSON.stringify(docs, (k, v) => (typeof v === "string" && /^<ts .+>$/.test(v) ? { __ts: v.slice(4, -1) } : v)));

function run(mode, { docs = {}, date = DAY, now = `${DAY}T19:05:00+02:00`, log, env = {} } = {}) {
  const id = ++n, fixture = path.join(dir, `in${id}.json`), out = path.join(dir, `out${id}.json`);
  const all = {};
  for (const [p, d] of Object.entries(docs)) all[`shops/${KEY}/${p}`] = d;
  if (log) all[`shops/${KEY}/emaillog/${date}`] = log;
  writeFileSync(fixture, JSON.stringify({ docs: toJson(all) }));
  const r = spawnSync(process.execPath, ["--import", HOOKS, "daily-check.mjs", ...(mode ? [mode] : [])], {
    cwd: SCRIPTS, encoding: "utf8",
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TZ: "Africa/Johannesburg", FAKE_NOW: now, FAKE_FIXTURE: fixture, FAKE_OUT: out,
      FIREBASE_SERVICE_ACCOUNT: '{"project_id":"test"}', SMTP_USER: "cashup@example.test", SMTP_PASS: "app-password", SHOP_KEY: KEY,
      ...(date ? { CASHUP_DATE: date } : {}), ...env },
  });
  const o = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null;
  // emails and attached PDFs one line per array entry, so a change shows up as a readable diff
  const mails = o && o.mails.map(m => ({ ...m, html: m.html.split("\n"), attachments: m.attachments.map(a => ({ ...a, content: a.content.split("\n") })) }));
  return { exit: r.status, stdout: r.stdout.trim().split("\n"), stderr: r.stderr.trim(), mails, writes: o && o.writes, transports: o && o.transports };
}

const ALL = ["wholesale", "retail", "citydeep", "manager"];
const cases = [
  ["8 pm, complete on time", "seven", { docs: dayDocs(DAY, { signed: ALL }) }],
  ["8 pm, signatures missing", "seven", { docs: dayDocs(DAY, { signed: ["wholesale", "retail"] }) }],
  ["8 pm, manager signed after 8 pm counts as missing", "seven", { docs: dayDocs(DAY, { signed: ALL, late: true }), now: `${DAY}T20:45:00+02:00` }],
  ["8 pm, nothing captured", "seven", {}],
  ["8 pm, before City Deep", "seven", { date: PRE, docs: dayDocs(PRE, { signed: ["wholesale", "retail", "manager"] }), now: `${PRE}T19:05:00+02:00` }],
  ["8 pm, City Deep sheet without its own start date", "seven", { date: PRE, docs: { ...dayDocs(PRE, { signed: ["wholesale", "retail", "manager"] }), [`cashups/${PRE}_citydeep`]: { ...dayDocs(DAY)[`cashups/${DAY}_citydeep`], date: PRE } }, now: `${PRE}T19:05:00+02:00` }],
  ["9 pm, final already sent at 8 pm", "nine", { docs: dayDocs(DAY, { signed: ALL }), log: { sentAt: "x", martieFinalSent: true }, now: `${DAY}T21:00:00+02:00` }],
  ["9 pm, completed late after an incomplete 8 pm report", "nine", { docs: dayDocs(DAY, { signed: ALL, late: true }), log: { sentAt: at(DAY, "19:05"), martieFinalSent: false }, now: `${DAY}T21:00:00+02:00` }],
  ["9 pm, complete on time but no 8 pm run", "nine", { docs: dayDocs(DAY, { signed: ALL }), now: `${DAY}T21:00:00+02:00` }],
  ["9 pm, still missing", "nine", { docs: dayDocs(DAY, { signed: ["wholesale"] }), log: { sentAt: at(DAY, "19:05") }, now: `${DAY}T21:00:00+02:00` }],
  ["9 pm, still missing and no 8 pm run", "nine", { docs: dayDocs(DAY, { signed: ["wholesale"] }), now: `${DAY}T21:00:00+02:00` }],
  ["9 pm, nothing captured and no 8 pm run", "nine", { now: `${DAY}T21:00:00+02:00` }],
  ["Sunday", "seven", { date: SUN, now: `${SUN}T19:05:00+02:00` }],
  ["delayed 9 pm run after midnight checks the day before", "nine", { date: null, docs: dayDocs(DAY, { signed: ALL }), now: "2026-10-29T00:30:00+02:00" }],
  ["no date given, daytime", "seven", { date: null, docs: dayDocs(DAY, { signed: ALL }) }],
  ["default mode is seven", null, { docs: dayDocs(DAY, { signed: ALL }) }],
  ["unknown mode", "ten", { docs: dayDocs(DAY, { signed: ALL }) }],
  ["bad date", "seven", { date: "28-10-2026" }],
  ["missing secret", "seven", { env: { SMTP_PASS: "" } }],
  ["bad shop key", "seven", { env: { SHOP_KEY: "short" } }],
  ["custom SMTP settings and recipients", "seven", { docs: dayDocs(DAY, { signed: ALL }), env: { SMTP_HOST: "smtp.example.test", SMTP_PORT: "587", MAIL_FROM: "Shop <shop@example.test>", ALERT_TO: "a@example.test", REPORT_TO: "r@example.test" } }],
];

for (const [label, mode, opts] of cases) {
  test(label, t => snap(t, run(mode, opts)));
}

test("photos are attached to the emailed PDF, removed ones left out", t => {
  const docs = {
    ...dayDocs(DAY, { signed: ALL }),
    "photos/p1": { date: DAY, dept: "retail", data: "data:image/jpeg;base64,UA==", by: "Rita Retail", takenAt: at(DAY, "16:00") },
    "photos/p2": { date: DAY, dept: "citydeep", data: "data:image/jpeg;base64,UA==", by: "Cindy Deep", takenAt: at(DAY, "15:00"), removed: true },
    "photos/p3": { date: DAY, dept: "citydeep", data: "data:image/jpeg;base64,UQ==", by: "Cindy Deep", takenAt: at(DAY, "15:30") },
  };
  const r = run("seven", { docs });
  snap(t, r.mails.map(m => m.attachments.map(a => a.content.filter(l => /till report photo|addImage/.test(l)))));
});

test("an older retail sheet with EFT figures (the app counts them as card)", t => {
  const docs = dayDocs(DAY, { signed: ALL });
  const rt = docs[`cashups/${DAY}_retail`];
  rt.lines.eft = { report: "50.50", deposited: "50.50" };
  rt.lines.shop2shop = { report: "20.00", deposited: "20.00" };
  const r = run("seven", { docs });
  const report = r.mails.find(m => m.to === "martie@tastytreats.co.za");
  const html = report.html.join(" ");
  const cells = row => [...(html.match(new RegExp(`>${row}</td>(.*?)</tr>`)) || ["", ""])[1].matchAll(/>(R [^<]*|—)</g)].map(m => m[1]);
  snap(t, {
    emailCreditCard: cells("Credit card"),
    emailEft: cells("EFT"),
    emailTotal: cells("<b>Total</b>"),
    pdfCreditCard: (pdf => pdf.slice(pdf.indexOf("Credit card") + 1, pdf.indexOf("Credit card") + 10))(
      report.attachments[0].content.filter(l => l.startsWith('["text"')).map(l => JSON.parse(l)[1]),
    ),
  });
});

// ---------- every 15 minutes: a shop sheet signed with a payment type more than R1000 out ----------
const bigRetail = (signed = ["retail"], signedAt) => {
  const docs = dayDocs(DAY, { signed });
  const rt = docs[`cashups/${DAY}_retail`];
  rt.lines.cashguard = { report: "5400.00", deposited: "3000.00", retained: "300.00" }; // R3 000 + R300 - R200 petty = R3 100: R2 300 short
  rt.lines.card = { report: "2750.25", deposited: "4000.00" }; // R1 249,75 over
  if (signedAt) { rt.signedAt = signedAt; delete rt.signedAtServer; }
  return docs;
};
const bigCases = [
  ["large difference: a signed sheet is emailed to Ulla and Luis", "bigvar", { docs: bigRetail(), now: `${DAY}T17:15:00+02:00` }],
  ["large difference: already emailed for this signature", "bigvar", { docs: bigRetail(), log: { bigVarianceSent: { retail: "2026-10-28T15:05:00.000Z" } }, now: `${DAY}T17:30:00+02:00` }],
  ["large difference: signed again after a reopen is emailed again", "bigvar", { docs: bigRetail(["retail"], at(DAY, "18:40")), log: { bigVarianceSent: { retail: "2026-10-28T15:05:00.000Z" } }, now: `${DAY}T18:45:00+02:00` }],
  ["large difference: not signed yet, nothing sent", "bigvar", { docs: bigRetail([]), now: `${DAY}T17:15:00+02:00` }],
  ["large difference: signed sheets without one, nothing sent", "bigvar", { docs: dayDocs(DAY, { signed: ALL }), now: `${DAY}T20:00:00+02:00` }],
  ["large difference: Sunday", "bigvar", { date: SUN, now: `${SUN}T12:00:00+02:00` }],
];
for (const [label, mode, opts] of bigCases) test(label, t => snap(t, run(mode, opts)));

// ---------- GitHub starting a scheduled run late (hours late, even the next morning) ----------
const AT8 = { SCHEDULE: "5 18 * * 1-6" }, AT9 = { SCHEDULE: "0 19 * * 1-6" };
const logFor = (date, l) => ({ [`emaillog/${date}`]: l });
const lateCases = [
  ["scheduled 8 pm run on time checks today", "seven", { date: null, docs: dayDocs(DAY, { signed: ALL }), now: `${DAY}T20:05:00+02:00`, env: AT8 }],
  ["scheduled 8 pm run started the next morning checks the day before", "seven", { date: null, docs: dayDocs(DAY, { signed: ["wholesale", "retail"] }), now: "2026-10-29T08:03:00+02:00", env: AT8 }],
  ["scheduled Saturday 9 pm run started on Monday checks Saturday", "nine", { date: null, docs: dayDocs(PRE, { signed: ["wholesale", "retail", "manager"] }), now: "2026-10-19T09:00:00+02:00", env: AT9 }],
  ["scheduled 8 pm run after the 8 pm check already ran sends nothing", "seven", { date: null, docs: { ...dayDocs(DAY, { signed: ALL }), ...logFor(DAY, { sentAt: at(DAY, "20:06"), martieFinalSent: true }) }, now: "2026-10-29T08:03:00+02:00", env: AT8 }],
  ["scheduled 8 pm run after the 9 pm run said it is still missing sends nothing", "seven", { date: null, docs: { ...dayDocs(DAY, { signed: ["wholesale"] }), ...logFor(DAY, { missingAt9pm: ["Aeroton Retail", "Manager", "City Deep Retail"], checkedAt9pm: at(DAY, "21:00") }) }, now: "2026-10-29T08:03:00+02:00", env: AT8 }],
  ["scheduled 8 pm run after the 9 pm run sent a late-signed report only alerts Ulla", "seven", { date: null, docs: { ...dayDocs(DAY, { signed: ALL, late: true }), ...logFor(DAY, { complete: true, martieFinalSent: true, finalSentAt: at(DAY, "21:00") }) }, now: "2026-10-29T08:03:00+02:00", env: AT8 }],
  ["a run started by hand sends again even if the 8 pm check already ran", "seven", { docs: dayDocs(DAY, { signed: ALL }), log: { sentAt: at(DAY, "20:06"), martieFinalSent: true } }],
  ["large difference: with no date, a sheet signed the day before is still emailed", "bigvar", { date: null, docs: bigRetail(), now: "2026-10-29T09:00:00+02:00" }],
  ["large difference: with no date, the day before already emailed", "bigvar", { date: null, docs: { ...bigRetail(), ...logFor(DAY, { bigVarianceSent: { retail: "2026-10-28T15:05:00.000Z" } }) }, now: "2026-10-29T09:00:00+02:00" }],
];
for (const [label, mode, opts] of lateCases) test(label, t => snap(t, run(mode, opts)));
