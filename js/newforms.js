/* ============================================================
   MWT Installer - newforms.js
   Two independent forms added in v45:
     1. On-site Project Description  (formType "onsite-description")
     2. Job Completion Sign-off       (formType "signoff")

   Both are stored in the existing "jobs" IndexedDB store (so autosave,
   the save queue, recovery snapshots, Saved Jobs, Export/Import and the
   submission/archive pipeline are all reused) but they are NOT linked to
   any measurement job and need no job to exist first.

   Everything specific to these two forms lives in this file. app.js only
   has a handful of small hooks (see "MwtNewForms" uses there).
   ============================================================ */

const MWT_ONSITE_FORM_ID = "onsite-description";
const MWT_SIGNOFF_FORM_ID = "signoff";
const MWT_ONSITE_LABEL = "On-site Project Description";
const MWT_SIGNOFF_LABEL = "Job Completion Sign-off";

// Registered with the other form schemas so getFormSchema() finds them
// (Saved Jobs labels, Admin form-type filter, ...). "custom" tells app.js
// to hand rendering to this file and to leave them out of the generic
// "New Job" tile/sidebar loops (they get their own entries instead).
MWT_FORM_SCHEMAS.push(
  { id: MWT_ONSITE_FORM_ID, label: MWT_ONSITE_LABEL, shortLabel: MWT_ONSITE_LABEL, pdfTitle: MWT_ONSITE_LABEL, custom: true, sections: [] },
  { id: MWT_SIGNOFF_FORM_ID, label: MWT_SIGNOFF_LABEL, shortLabel: MWT_SIGNOFF_LABEL, pdfTitle: MWT_SIGNOFF_LABEL, custom: true, sections: [] }
);

// ---------------------------------------------------------------
// Measurement parsing + automatic shutter square footage
// ---------------------------------------------------------------

const NF_UNICODE_FRACTIONS = {
  "\u00bd": "1/2", "\u00bc": "1/4", "\u00be": "3/4", "\u2153": "1/3", "\u2154": "2/3",
  "\u215b": "1/8", "\u215c": "3/8", "\u215d": "5/8", "\u215e": "7/8"
};

// Parses what an installer typed for a dimension in inches. Understands
// 42, 42.5, 42 1/2, 42-1/2, 42-1/2", 42\u00bd, 1/2 and a trailing "in"/inch
// mark. Returns { state: "empty" | "invalid" | "ok", value }. The raw text
// is never modified - this only reads it.
function nfParseMeasurement(raw) {
  if (raw === null || raw === undefined) return { state: "empty" };
  let s = String(raw).trim();
  if (!s) return { state: "empty" };
  // An inch mark / "in" is accepted ONLY once, at the very end ( 42", 42 1/2 in ).
  // Anywhere else (e.g. 4"2) the entry is malformed and is rejected instead of
  // being silently read as a different number.
  s = s.replace(/\s*(?:["\u201d\u201c\u2033]|inches|inch|in\.?)$/i, "").replace(/\s+/g, " ").trim();
  s = s.replace(/(\d)\s*([\u00bd\u00bc\u00be\u2153\u2154\u215b\u215c\u215d\u215e])/g, "$1 $2");
  s = s.replace(/[\u00bd\u00bc\u00be\u2153\u2154\u215b\u215c\u215d\u215e]/g, (c) => NF_UNICODE_FRACTIONS[c]);
  s = s.replace(/^(\d+)\s*-\s*(\d+\/\d+)$/, "$1 $2");
  let value = null;
  let m;
  if ((m = /^(\d+(?:\.\d+)?|\.\d+)$/.exec(s))) {
    value = parseFloat(m[1]);
  } else if ((m = /^(\d+)\s+(\d+)\/(\d+)$/.exec(s))) {
    if (Number(m[3]) === 0 || Number(m[2]) >= Number(m[3])) return { state: "invalid" }; // 42 3/2 is malformed
    value = Number(m[1]) + Number(m[2]) / Number(m[3]);
  } else if ((m = /^(\d+)\/(\d+)$/.exec(s))) {
    if (Number(m[2]) === 0) return { state: "invalid" };
    value = Number(m[1]) / Number(m[2]);
  } else {
    return { state: "invalid" };
  }
  if (!isFinite(value) || value <= 0) return { state: "invalid" };
  return { state: "ok", value };
}

// Whole-number quantity >= 1. "" is empty, "0" / "2.5" / "-1" are invalid.
function nfParseQuantity(raw) {
  const s = String(raw === null || raw === undefined ? "" : raw).trim();
  if (!s) return { state: "empty" };
  if (!/^\d+$/.test(s)) return { state: "invalid" };
  const n = parseInt(s, 10);
  if (!(n >= 1)) return { state: "invalid" };
  return { state: "ok", value: n };
}

// A row counts as "started" once anything other than the default quantity
// (1) has been entered. Untouched blank rows are ignored everywhere.
// One shutter row -> { status: "empty" | "incomplete" | "invalid" | "ok", problems:[{field,kind}] ... }
function nfComputeShutterRow(row) {
  const w = nfParseMeasurement(row.w);
  const h = nfParseMeasurement(row.h);
  const q = nfParseQuantity(row.q);
  const qRaw = String(row.q === null || row.q === undefined ? "" : row.q).trim();
  if (w.state === "empty" && h.state === "empty" && (q.state === "empty" || qRaw === "1")) return { status: "empty", problems: [] };
  const problems = [];
  [["width", w], ["height", h], ["quantity", q]].forEach(([field, r]) => {
    if (r.state === "empty") problems.push({ field, kind: "missing" });
    else if (r.state === "invalid") problems.push({ field, kind: "invalid" });
  });
  if (problems.length) {
    const firstInvalid = problems.find((x) => x.kind === "invalid");
    return {
      status: firstInvalid ? "invalid" : "incomplete",
      problem: (firstInvalid || problems[0]).field,
      problems
    };
  }
  // Installer: exact (unrounded) W x H / 144, times quantity.
  const installer = (w.value * h.value / 144) * q.value;
  // Designer: each dimension in feet, rounded UP to the next whole foot
  // (an exact whole-foot dimension stays as is), then W x H x quantity.
  // The tiny tolerance only absorbs binary floating-point noise.
  const wFt = Math.ceil(w.value / 12 - 1e-9);
  const hFt = Math.ceil(h.value / 12 - 1e-9);
  const designer = wFt * hFt * q.value;
  return { status: "ok", installer, designer, wFt, hFt, qty: q.value };
}

// All rows -> totals. Only complete rows are summed (full precision, no
// per-row rounding); rows that are incomplete/invalid are counted so the
// UI and PDF can say the result is not final.
function nfComputeShutterTotals(shutters) {
  let installer = 0, designer = 0, units = 0, okRows = 0, badRows = 0;
  (shutters || []).forEach((row) => {
    const r = nfComputeShutterRow(row);
    if (r.status === "ok") { installer += r.installer; designer += r.designer; units += r.qty; okRows++; }
    else if (r.status === "incomplete" || r.status === "invalid") badRows++;
  });
  return { installer, designer, units, okRows, badRows };
}

// Human-readable list of what must be fixed before final submission, one
// entry per problem, naming the row and the field. Untouched rows are ignored.
function nfShutterIssues(shutters) {
  const out = [];
  (shutters || []).forEach((row, i) => {
    const r = nfComputeShutterRow(row);
    (r.problems || []).forEach((p) => {
      const label = p.field === "width" ? "Width" : p.field === "height" ? "Height" : "Quantity";
      const how = p.kind === "missing"
        ? "is missing"
        : p.field === "quantity" ? "must be a whole number of 1 or more" : "is not a valid measurement (use e.g. 42, 42.5, 42 1/2, 42-1/2 or 42\u00bd)";
      out.push("Shutter " + (i + 1) + ": " + label + " " + how);
    });
  });
  return out;
}

// Two decimals for display; the underlying values are never rounded.
function nfFmt2(v) {
  return (Math.round(v * 100 + 1e-7) / 100).toFixed(2);
}

const NF_INSTALLER_EXAMPLE = "Ex: (46 x 50) / 144 = 15.97 Sq. Ft";
const NF_DESIGNER_EXAMPLE = "Ex: 42-1/2\" x 58\" = 4' x 5' = 20 sq. ft.";
const NF_INSTALLER_HOW = "Installer Sq. Ft. = Width (in) x Height (in) / 144, x Quantity. Uses the exact measurements - nothing is rounded before the total.";
const NF_DESIGNER_HOW = "Designer Sq. Ft. = Width and Height each converted to feet and rounded UP to the next whole foot (an exact whole foot stays), then Width ft x Height ft, x Quantity.";

// ---------------------------------------------------------------
// On-site Project Description - layout taken from Progress Report.pdf
// ---------------------------------------------------------------

const NF_YESNO = ["", "YES", "NO"];

const NF_MEASURE_ROWS = [
  { id: "m_blinds", label: "No. of Blinds, Shades, Drapery and Cornices Measured" },
  { id: "m_tallLadder", label: "Was a tall ladder needed for this measure (at least 1 window required a 10' Little Giant or extension ladder)", text: true },
  { id: "m_templates", label: "No. of Templates made" },
  { id: "m_shutters", label: "No. of Custom Shutters Measured" }
];

const NF_BLINDS_ROWS = [
  "Wood / Faux / Mini Blinds",
  "Honeycomb / Cellular / Pleated Shades",
  "Vertiglide / SlideVue / Vertical Cellular Shades",
  "Roller Shades / Roman Shades / Woven Woods / Banded Shades",
  "Horizontal Sheer Shades",
  "Verticals / Sheer Verticals / Panel Track Systems",
  "Rod-pocket Sheers (Top & Bottom Stationary)"
];

// u = No. of Units, i = Total Linear Ft. Installed, s = Total Linear Ft. Steamed.
// Only the cells that exist on the original sheet for that row are offered.
const NF_DRAPERY_ROWS = [
  { id: "pinch", label: "Pinch Pleat Drapery with (Rod or Track)", u: 1, i: 1, s: 1 },
  { id: "ripple", label: "Ripple-Fold Drapery with (Track)", u: 1, i: 1, s: 1 },
  { id: "stat119", label: "Stationary Panels 119\" long or less (Total number of panels)", u: 1, s: 1 },
  { id: "stat120", label: "Stationary Panels 120\" long or more (Total number of panels)", u: 1, s: 1 },
  { id: "steaming", label: "Drapery Steaming (If the length of the drape is over 120\" long)", s: 1 },
  { id: "rodtrack", label: "Rod or Track ONLY", u: 1, i: 1 },
  { id: "panels", label: "Drapery Panels ONLY", u: 1, i: 1, s: 1 },
  { id: "cafe", label: "Caf\u00e9 Curtains", u: 1, i: 1, s: 1 },
  { id: "medallions", label: "Drapery Medallions or Tie-backs", u: 1 },
  { id: "cornice", label: "Cornice and/or Stand-alone Valance", u: 1, i: 1 }
];
const NF_DRAPERY_FEES = [
  { id: "trackAssembly", label: "Drapery track assembly fee (ONLY APPLIES if required to cut, install carriers and fabricate/assemble a track)", qtyLabel: "Tracks Assembled" },
  { id: "rodCutting", label: "Drapery rod cutting fee (applies when a pipe-cutter is used...(1) charge per drapery unit)", qtyLabel: "No. of Cuts" }
];

const NF_MOTOR_ROWS = [
  { id: "plug", label: "Plug-n-Play Battery Powered Blinds or Shades" },
  { id: "hard", label: "Hard Wired / Plug-in, or Transformer Powered Blinds or Shades" },
  { id: "track", label: "Motorized Drapery Track" },
  { id: "phone", label: "Smart Phone / Tablet Device Set-up", note: "(ex: Gateways / HUBS / Bridges / App Based Device)" },
  { id: "app", label: "Shade to App Device Prog. & Scene Set-up" }
];

const NF_ADDITIONAL_ROWS = [
  { id: "removal", label: "Removal of Existing Hardware or Window Treatments (No. of Units)" },
  { id: "skylight", label: "Skylight Assembly Fee (applies ONLY if it is a 4sided boxed / framed skylight unit)" },
  { id: "angles", label: "No. of Angles or 90degree Corners" },
  { id: "specialty", label: "Specialty Shape Installation (applies for: arched / angled /or skylight windows)" },
  { id: "cutting", label: "Custom cutting of wood/faux blind valance returns and/or roller shade \"L\" Fascia" },
  { id: "tall", label: "Tall Ladder....Top of Treatment 10' - 15' from floor (Per treatment)" },
  { id: "ext", label: "Extension Ladder Needed....Top of Treatment 16' or higher from floor (Per Treatment)" },
  { id: "secondman", label: "2nd man OR scaffolding needed for tall ladder safety (No. of Hrs of Help or set-up)" },
  { id: "concrete", label: "Concrete or Steel Beam Installation (Per Treatment)" }
];

// A selection is stored exactly as before in fields[typeId] (legacy jobs hold a
// typed "X" there, or a number / service time). The tap-to-check square keeps
// its own flag in fields[typeId + "_chk"]; a legacy single-character X mark is
// DISPLAYED as a checkmark and is never rewritten or deleted by opening a job.
function nfIsMark(v) {
  const t = String(v === undefined || v === null ? "" : v).trim();
  return t.length === 1 && /[xX\u00d7\u2715\u2716\u2717\u2718\u2713\u2714]/.test(t);
}
function nfTypeChecked(f, id) {
  if (f[id + "_chk"] === true) return true;
  if (f[id + "_chk"] === false) return false;
  return nfIsMark(f[id]);
}
function nfTypeNumber(f, id) {
  const v = f[id];
  return nfIsMark(v) || v === undefined || v === null ? "" : String(v);
}

const NF_PROJECT_TYPES = [
  { id: "typeMeasure", label: "Measure" },
  { id: "typeInstall", label: "Installation" },
  { id: "typeServiceCall", label: "Service Call (Amount of time at S/C:)" },
  { id: "typePickup", label: "Product Pickup" }
];

function nfEnsureOnsite(job) {
  if (!job.fields) job.fields = {};
  if (!job.onsite || typeof job.onsite !== "object") job.onsite = {};
  if (!Array.isArray(job.onsite.shutters)) job.onsite.shutters = [];
}

function nfNewShutterRow() {
  return { id: uid(), w: "", h: "", q: "1" };
}

// ---------------------------------------------------------------
// Small UI helpers (scoped CSS classes: nf-*)
// ---------------------------------------------------------------

function nfTextInput(job, id, opts) {
  opts = opts || {};
  const attrs = {
    type: "text",
    value: job.fields[id] || "",
    autocomplete: "off",
    oninput: (e) => { job.fields[id] = e.target.value; if (opts.onChange) opts.onChange(); scheduleAutosave(); }
  };
  if (opts.inputmode) attrs.inputmode = opts.inputmode;
  if (opts.placeholder) attrs.placeholder = opts.placeholder;
  if (opts.label) attrs["aria-label"] = opts.label;
  if (opts.maxlength) attrs.maxlength = opts.maxlength;
  return el("input", attrs);
}

function nfSelect(job, id, options, label) {
  const sel = el("select", {
    "aria-label": label || id,
    onchange: (e) => { job.fields[id] = e.target.value; scheduleAutosave(); }
  });
  options.forEach((o) => sel.appendChild(el("option", { value: o, selected: (job.fields[id] || "") === o ? "selected" : null }, o || "\u2014")));
  return sel;
}

function nfLabeled(label, control, extraClass) {
  return el("div", { class: "field" + (extraClass ? " " + extraClass : "") }, [el("label", {}, label), control]);
}

function nfSection(title) {
  return el("div", { class: "section-title" }, title);
}

// "Quantity" style cell: input with a small caption (visible on phones
// where the column headings are not on the same line).
function nfCell(caption, input) {
  return el("div", { class: "nf-cell" }, [el("span", { class: "nf-cap" }, caption), input]);
}

// ---------------------------------------------------------------
// On-site Project Description - form
// ---------------------------------------------------------------

function nfRenderOnsiteForm(job, schema) {
  nfEnsureOnsite(job);
  reportEmailsBaseline(job);
  const wrap = el("div", { class: "nf-form" });
  wrap.appendChild(el("div", { class: "form-header" }, [el("h2", {}, MWT_ONSITE_LABEL)]));
  const body = el("div", { class: "form-body" });
  body.appendChild(el("div", { class: "needs-review-banner", style: "background:#eef1fb;border-color:#c7d1f0;color:#243a80;" },
    "One form per project. This form is independent - it is not linked to a measurement job."));

  // --- General information
  body.appendChild(nfSection("General Project Information"));
  const grid = el("div", { class: "field-grid" });
  grid.appendChild(nfLabeled("Design firm Installer is Representing", nfTextInput(job, "designFirm")));
  grid.appendChild(nfLabeled("Service Date", el("input", {
    type: "date", value: job.fields.serviceDate || "",
    oninput: (e) => { job.fields.serviceDate = e.target.value; scheduleAutosave(); }
  })));
  grid.appendChild(nfLabeled("Company Job No.", nfTextInput(job, "companyJobNo")));
  grid.appendChild(nfLabeled("Service Technician[s]", nfTextInput(job, "technicians")));
  grid.appendChild(nfLabeled("Name of homeowner and/or end-user", nfTextInput(job, "homeowner")));
  grid.appendChild(nfLabeled("Job Location (address)", nfTextInput(job, "jobLocation"), "full"));
  grid.appendChild(nfLabeled("Building has: 4 + Floors / Elevator / Loading Dock", nfSelect(job, "building4Floors", NF_YESNO, "Building has 4+ floors, elevator or loading dock")));
  grid.appendChild(nfLabeled("City Project", nfSelect(job, "cityProject", NF_YESNO, "City project")));
  grid.appendChild(nfLabeled("Is project over 20 miles from (Installers Home Location)", nfSelect(job, "over20Miles", NF_YESNO, "Project over 20 miles")));
  grid.appendChild(nfLabeled("Distance / miles", nfTextInput(job, "distanceMiles", { inputmode: "decimal" })));
  grid.appendChild(nfLabeled("Street or Garage Expenses - Parking Fee", nfTextInput(job, "parkingFee", { inputmode: "decimal" })));
  body.appendChild(grid);

  // --- Type of project
  body.appendChild(nfSection("Type of Project"));
  body.appendChild(el("div", { class: "help-text", style: "margin:-6px 0 10px;" },
    "Tap the square to check or uncheck the type of project for this report sheet. Where it applies, you can also type a number or the amount of service time."));
  const typeGrid = el("div", { class: "nf-typegrid" });
  NF_PROJECT_TYPES.forEach((t) => {
    const chkBtn = el("button", {
      type: "button", class: "nf-check", role: "checkbox", "aria-label": t.label,
      "aria-checked": nfTypeChecked(job.fields, t.id) ? "true" : "false"
    }, nfTypeChecked(job.fields, t.id) ? "\u2713" : "");
    chkBtn.addEventListener("click", () => {
      const now = !nfTypeChecked(job.fields, t.id);
      job.fields[t.id + "_chk"] = now;
      chkBtn.setAttribute("aria-checked", now ? "true" : "false");
      chkBtn.textContent = now ? "\u2713" : "";
      scheduleAutosave();
    });
    const num = el("input", {
      type: "text", class: "nf-type-num", value: nfTypeNumber(job.fields, t.id), autocomplete: "off",
      "aria-label": t.label + " - number or time", placeholder: "# / time",
      oninput: (e) => {
        // typing over a legacy X must not lose the selection it represented
        if (nfIsMark(job.fields[t.id]) && job.fields[t.id + "_chk"] === undefined) job.fields[t.id + "_chk"] = true;
        job.fields[t.id] = e.target.value;
        scheduleAutosave();
      }
    });
    typeGrid.appendChild(el("div", { class: "nf-typerow" }, [chkBtn, el("div", { class: "nf-type-label" }, t.label), num]));
  });
  body.appendChild(typeGrid);

  body.appendChild(el("div", { class: "nf-workbar" }, [
    el("strong", {}, "WORK PERFORMED"), el("em", {}, "One form per project")
  ]));

  // --- 1. Measure Service
  body.appendChild(nfSection("Measure Service"));
  const measureBox = el("div", { class: "nf-rows" });
  NF_MEASURE_ROWS.forEach((r) => {
    measureBox.appendChild(el("div", { class: "nf-row" }, [
      el("div", { class: "nf-row-label" }, r.label),
      nfCell("Quantity", nfTextInput(job, r.id, { inputmode: r.text ? null : "decimal", label: r.label }))
    ]));
  });
  body.appendChild(measureBox);

  // --- 2. Blinds & Shade Installation
  body.appendChild(nfSection("Blinds & Shade Installation"));
  const bsBox = el("div", { class: "nf-rows" });
  NF_BLINDS_ROWS.forEach((label, i) => {
    bsBox.appendChild(el("div", { class: "nf-row" }, [
      el("div", { class: "nf-row-label" }, label),
      nfCell("Quantity", nfTextInput(job, "bs_" + i + "_qty", { inputmode: "decimal", label: label + " quantity" })),
      nfCell("Type of Product", nfTextInput(job, "bs_" + i + "_type", { label: label + " type of product" }))
    ]));
  });
  body.appendChild(bsBox);
  body.appendChild(nfLabeled("Prod. Issue Description", el("textarea", {
    rows: 4, oninput: (e) => { job.fields.bs_desc = e.target.value; scheduleAutosave(); }
  }, job.fields.bs_desc || ""), "full"));

  // --- 3. Shutter Installation
  body.appendChild(nfSection("Shutter Installation"));
  body.appendChild(nfRenderShutterBlock(job));

  // --- 4. Drapery or Cornice Installation
  body.appendChild(nfSection("Drapery or Cornice Installation"));
  const drBox = el("div", { class: "nf-rows" });
  NF_DRAPERY_ROWS.forEach((r) => {
    const cells = [el("div", { class: "nf-row-label" }, r.label)];
    cells.push(r.u ? nfCell("No. of Units", nfTextInput(job, "dr_" + r.id + "_u", { inputmode: "decimal", label: r.label + " no. of units" })) : el("div", { class: "nf-cell nf-na" }));
    cells.push(r.i ? nfCell("Total Linear Ft. Installed", nfTextInput(job, "dr_" + r.id + "_i", { inputmode: "decimal", label: r.label + " total linear ft installed" })) : el("div", { class: "nf-cell nf-na" }));
    cells.push(r.s ? nfCell("Total Linear Ft. Steamed", nfTextInput(job, "dr_" + r.id + "_s", { inputmode: "decimal", label: r.label + " total linear ft steamed" })) : el("div", { class: "nf-cell nf-na" }));
    drBox.appendChild(el("div", { class: "nf-row nf-row-drapery" }, cells));
  });
  NF_DRAPERY_FEES.forEach((r) => {
    drBox.appendChild(el("div", { class: "nf-row" }, [
      el("div", { class: "nf-row-label" }, r.label),
      nfCell(r.qtyLabel, nfTextInput(job, "dr_" + r.id + "_q", { inputmode: "decimal", label: r.label + " " + r.qtyLabel }))
    ]));
  });
  body.appendChild(drBox);

  // --- 5. Motorization Services
  body.appendChild(nfSection("Motorization Services"));
  const moBox = el("div", { class: "nf-rows" });
  NF_MOTOR_ROWS.forEach((r) => {
    moBox.appendChild(el("div", { class: "nf-row" }, [
      el("div", { class: "nf-row-label" }, [r.label, r.note ? el("div", { class: "nf-note" }, r.note) : null]),
      nfCell("Quantity", nfTextInput(job, "mo_" + r.id, { inputmode: "decimal", label: r.label + " quantity" }))
    ]));
  });
  body.appendChild(moBox);

  // --- 6. Additional Services
  body.appendChild(nfSection("***Additional Services***"));
  const adBox = el("div", { class: "nf-rows" });
  NF_ADDITIONAL_ROWS.forEach((r) => {
    adBox.appendChild(el("div", { class: "nf-row" }, [
      el("div", { class: "nf-row-label" }, r.label),
      nfCell("Quantity", nfTextInput(job, "ad_" + r.id, { inputmode: "decimal", label: r.label + " quantity" }))
    ]));
  });
  body.appendChild(adBox);
  body.appendChild(nfLabeled("Additional Notes", el("textarea", {
    rows: 5, oninput: (e) => { job.fields.notes = e.target.value; scheduleAutosave(); }
  }, job.fields.notes || ""), "full"));

  // --- Email delivery (same components as the measurement forms)
  body.appendChild(nfSection("Send This Report To"));
  body.appendChild(el("div", { class: "help-text", style: "margin:-6px 0 10px;" },
    "This report is always sent to Matthew Kandl. Add the designer's email and/or other recipients if they should receive a copy."));
  const emailGrid = el("div", { class: "field-grid" });
  const emailBlock = fieldBlock({ id: "designerEmail", label: "Designer Email", type: "email" }, job.fields.designerEmail || "", (v) => { job.fields.designerEmail = v; scheduleAutosave(); });
  emailGrid.appendChild(emailBlock);
  attachDesignerEmailAutocomplete(emailBlock, emailBlock.querySelector("input"), "designerEmail", job, null, true);
  attachAdditionalEmails(emailBlock, job, { memory: true });
  body.appendChild(emailGrid);

  // --- Action bar
  body.appendChild(nfOnsiteActionBar(job, schema));
  wrap.appendChild(body);
  return wrap;
}

function nfRenderShutterBlock(job) {
  const box = el("div", { class: "nf-shutters" });
  box.appendChild(el("div", { class: "nf-row-label", style: "margin-bottom:8px;" }, "Real Wood / Composite / Vinyl Shutters"));

  // Main section: only the three automatically calculated results.
  const mainBox = el("div", { class: "nf-shut-main" });
  const warnBox = el("div", { class: "nf-calc-warn", role: "status" });
  const item = (label, key, cls) => {
    const v = el("div", { class: "nf-calc-value", "data-nf": key }, "\u2014");
    mainBox.appendChild(el("div", { class: "nf-calc-item" }, [el("div", { class: "nf-calc-label" + (cls ? " " + cls : "") }, label), v]));
    return v;
  };
  const unitsEl = item("Total Units", "units");
  const instEl = item("Installer Square Foot", "installer", "nf-installer");
  const desEl = item("Designer Square Foot", "designer", "nf-designer");

  // Compact, collapsed calculator holding the width / height / quantity rows.
  const panel = el("div", { class: "nf-calc-panel", style: "display:none;" });
  const rowsBox = el("div", { class: "nf-shutter-rows" });
  const toggle = el("button", {
    type: "button", class: "btn btn-outline nf-calc-toggle", "aria-expanded": "false"
  }, "Calculate from Measurements");
  toggle.addEventListener("click", () => {
    const open = panel.style.display === "none";
    panel.style.display = open ? "" : "none";
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
  });

  function refreshCalcs() {
    const totals = nfComputeShutterTotals(job.onsite.shutters);
    const have = totals.okRows > 0;
    unitsEl.textContent = have ? String(totals.units) : "\u2014";
    instEl.textContent = have ? nfFmt2(totals.installer) : "\u2014";
    desEl.textContent = have ? String(totals.designer) : "\u2014";
    Array.from(rowsBox.children).forEach((rowEl, i) => {
      const row = job.onsite.shutters[i];
      if (!row) return;
      const r = nfComputeShutterRow(row);
      const msg = (r.problems || []).map((pr) => (pr.kind === "missing" ? "Enter " : "Check ") + (pr.field === "quantity" ? "whole-number quantity (1 or more)" : pr.field)).join("; ");
      const m = rowEl.querySelector(".nf-row-msg");
      if (m) m.textContent = msg;
      rowEl.classList.toggle("nf-row-bad", !!msg);
    });
    warnBox.textContent = totals.badRows
      ? "Not final - " + nfShutterIssues(job.onsite.shutters).join(" \u2022 ") + ". Rows with problems are left out of these totals, and the form cannot be submitted until they are fixed."
      : "";
  }

  function drawRows() {
    rowsBox.innerHTML = "";
    job.onsite.shutters.forEach((row, i) => {
      const mk = (key, cap, extra) => el("input", Object.assign({
        type: "text", value: row[key] || "", autocomplete: "off", autocapitalize: "off", spellcheck: "false",
        "aria-label": "Shutter " + (i + 1) + " " + cap,
        oninput: (e) => { row[key] = e.target.value; refreshCalcs(); scheduleAutosave(); }
      }, extra || {}));
      rowsBox.appendChild(el("div", { class: "nf-shutter-row" }, [
        el("div", { class: "nf-shutter-num" }, String(i + 1)),
        nfCell("Width (in)", mk("w", "width in inches", { placeholder: "e.g. 42 1/2" })),
        nfCell("Height (in)", mk("h", "height in inches", { placeholder: "e.g. 58" })),
        nfCell("Qty", mk("q", "quantity", { inputmode: "numeric", pattern: "[0-9]*" })),
        el("button", {
          type: "button", class: "remove-row-btn", title: "Remove this shutter row", "aria-label": "Remove shutter row " + (i + 1),
          onclick: () => { job.onsite.shutters.splice(i, 1); drawRows(); refreshCalcs(); scheduleAutosave(); }
        }, "\u2715"),
        el("div", { class: "nf-row-msg" })
      ]));
    });
    if (!job.onsite.shutters.length) rowsBox.appendChild(el("div", { class: "help-text" }, "No shutter rows yet - tap \"+ Add Shutter\"."));
  }

  const addBtn = el("button", {
    type: "button", class: "btn btn-outline nf-add",
    onclick: () => { job.onsite.shutters.push(nfNewShutterRow()); drawRows(); refreshCalcs(); scheduleAutosave(); }
  }, "+ Add Shutter");

  panel.appendChild(el("div", { class: "help-text", style: "margin-bottom:6px;" },
    "Widths and heights are in inches (fractions and decimals are fine). The three totals above update automatically."));
  panel.appendChild(rowsBox);
  panel.appendChild(addBtn);

  box.appendChild(mainBox);
  box.appendChild(warnBox);
  box.appendChild(toggle);
  box.appendChild(panel);
  drawRows();
  refreshCalcs();
  return box;
}

// ---------------------------------------------------------------
// Shared PDF drawing helpers
// ---------------------------------------------------------------

function nfPdfStart(title, rightLines) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ orientation: "portrait", unit: "pt", format: "letter", compress: true });
  const ctx = {
    doc, marginX: 36, y: 70,
    pageWidth: doc.internal.pageSize.getWidth(),
    pageHeight: doc.internal.pageSize.getHeight()
  };
  doc.setFillColor(22, 35, 63);
  doc.rect(0, 0, ctx.pageWidth, 54, "F");
  doc.setTextColor(255, 255, 255);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(16);
  doc.text("Motorized Window Treatments", ctx.marginX, 22);
  doc.setFontSize(11);
  doc.setFont("helvetica", "normal");
  doc.text(title, ctx.marginX, 40);
  doc.setFontSize(10);
  (rightLines || []).forEach((line, i) => doc.text(line, ctx.pageWidth - ctx.marginX, 16 + i * 12, { align: "right" }));
  doc.setTextColor(0, 0, 0);
  return ctx;
}

// v46: vector checkbox (no font glyph, so it can never render as an empty
// square or a wrong character).
function nfDrawCheckBox(doc, x, y, size, checked) {
  doc.setDrawColor(22, 35, 63);
  doc.setLineWidth(0.9);
  doc.rect(x, y, size, size);
  if (checked) {
    doc.setLineWidth(1.7);
    if (doc.setLineCap) doc.setLineCap("round");
    if (doc.setLineJoin) doc.setLineJoin("round");
    doc.line(x + size * 0.2, y + size * 0.55, x + size * 0.42, y + size * 0.78);
    doc.line(x + size * 0.42, y + size * 0.78, x + size * 0.82, y + size * 0.22);
    if (doc.setLineCap) doc.setLineCap("butt");
    if (doc.setLineJoin) doc.setLineJoin("miter");
  }
  doc.setLineWidth(0.2);
  doc.setDrawColor(0);
}

// Sub-heading that is kept together with the start of its table.
function nfPdfHeading(ctx, text, minH) {
  nfPdfEnsure(ctx, minH || 58);
  nfPdfParagraph(ctx, text, { style: "bold", size: 10.5, after: 1 });
}

function nfPdfEnsure(ctx, h) {
  if (ctx.y + h > ctx.pageHeight - 50) { ctx.doc.addPage(); ctx.y = 40; }
}

function nfPdfSection(ctx, title) {
  nfPdfEnsure(ctx, 64); // keep a heading together with the start of its content
  const { doc, marginX, pageWidth } = ctx;
  doc.setFillColor(22, 35, 63);
  doc.rect(marginX, ctx.y, pageWidth - marginX * 2, 16, "F");
  doc.setTextColor(255, 255, 255);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(10);
  doc.text(title.toUpperCase(), marginX + 6, ctx.y + 11.5);
  doc.setTextColor(0, 0, 0);
  ctx.y += 21;
}

function nfPdfTable(ctx, opts) {
  const { doc, marginX } = ctx;
  doc.autoTable(Object.assign({
    startY: ctx.y,
    margin: { left: marginX, right: marginX },
    styles: { fontSize: 8.8, cellPadding: 2.6, overflow: "linebreak", valign: "middle", lineColor: [120, 128, 142], lineWidth: 0.5 },
    headStyles: { fillColor: [192, 57, 43], textColor: 255, fontSize: 8.8 },
    theme: "grid"
  }, opts));
  ctx.y = doc.lastAutoTable.finalY + (opts.gapAfter === undefined ? 6 : opts.gapAfter);
}

function nfPdfParagraph(ctx, text, opts) {
  opts = opts || {};
  const { doc, marginX, pageWidth } = ctx;
  doc.setFont("helvetica", opts.style || "normal");
  doc.setFontSize(opts.size || 9.5);
  const lines = doc.splitTextToSize(text, pageWidth - marginX * 2 - (opts.indent || 0));
  const lh = (opts.size || 9.5) * 1.3;
  lines.forEach((ln) => {
    nfPdfEnsure(ctx, lh);
    doc.text(ln, marginX + (opts.indent || 0), ctx.y + lh - 3);
    ctx.y += lh;
  });
  ctx.y += opts.after === undefined ? 4 : opts.after;
}

function nfPdfFooters(ctx, label) {
  const { doc, marginX, pageWidth, pageHeight } = ctx;
  const n = doc.internal.getNumberOfPages();
  for (let i = 1; i <= n; i++) {
    doc.setPage(i);
    doc.setFont("helvetica", "italic");
    doc.setFontSize(7.5);
    doc.setTextColor(110, 110, 110);
    doc.text(label, marginX, pageHeight - 22);
    doc.text("Page " + i + " of " + n, pageWidth - marginX, pageHeight - 10, { align: "right" });
    doc.setTextColor(0, 0, 0);
  }
}

function nfVal(v) {
  const s = v === undefined || v === null ? "" : String(v).trim();
  return s;
}

// ---------------------------------------------------------------
// On-site Project Description - PDF
// ---------------------------------------------------------------

function nfBuildOnsitePdfBlob(job, opts) {
  opts = opts || {};
  nfEnsureOnsite(job);
  const f = job.fields;
  const ctx = nfPdfStart(MWT_ONSITE_LABEL, [
    "Service Date: " + (nfVal(f.serviceDate) || "\u2014"),
    "Company Job No.: " + (nfVal(f.companyJobNo) || "\u2014"),
    "Generated: " + new Date().toLocaleString()
  ]);
  const { doc, marginX, pageWidth } = ctx;

  doc.setFont("helvetica", "bold");
  doc.setFontSize(13);
  doc.text(MWT_ONSITE_LABEL, marginX, ctx.y - 2);
  doc.setFont("helvetica", "italic");
  doc.setFontSize(8.5);
  doc.text("One form per project", pageWidth - marginX, ctx.y - 2, { align: "right" });
  ctx.y += 6;

  // General information
  nfPdfSection(ctx, "General Project Information");
  const overDist = nfVal(f.over20Miles) + (nfVal(f.distanceMiles) ? "   Distance / miles: " + nfVal(f.distanceMiles) : "");
  nfPdfTable(ctx, {
    body: [
      ["Design firm Installer is Representing", nfVal(f.designFirm), "Service Date", nfVal(f.serviceDate)],
      ["Company Job No.", nfVal(f.companyJobNo), "Service Technician[s]", nfVal(f.technicians)],
      ["Name of homeowner and/or end-user", nfVal(f.homeowner), "Job Location (address)", nfVal(f.jobLocation)],
      ["Building has: 4 + Floors / Elevator / Loading Dock", nfVal(f.building4Floors), "City Project", nfVal(f.cityProject)],
      ["Is project over 20 miles from (Installers Home Location)", overDist, "Street or Garage Expenses - Parking Fee", nfVal(f.parkingFee)],
      ["Designer Email", nfVal(f.designerEmail), "", ""]
    ],
    columnStyles: { 0: { fontStyle: "bold", cellWidth: 125 }, 1: { cellWidth: 118 }, 2: { fontStyle: "bold", cellWidth: 125 } }
  });

  // Type of project (vector check squares; a number / service time may sit beside the square)
  nfPdfSection(ctx, "Type of Project");
  const typeCells = NF_PROJECT_TYPES.map((t) => ({
    content: nfTypeNumber(f, t.id),
    styles: { halign: "center", minCellHeight: 20, cellPadding: { top: 3, bottom: 3, left: 24, right: 4 } },
    _chk: nfTypeChecked(f, t.id)
  }));
  nfPdfTable(ctx, {
    head: [NF_PROJECT_TYPES.map((t) => t.label)],
    body: [typeCells],
    didDrawCell: (d) => {
      if (d.section !== "body") return;
      const c = d.cell.raw;
      if (!c || typeof c !== "object") return;
      const size = 11;
      nfDrawCheckBox(doc, d.cell.x + 7, d.cell.y + (d.cell.height - size) / 2, size, !!c._chk);
    }
  });

  nfPdfSection(ctx, "WORK PERFORMED  -  One form per project");

  // 1 Measure
  nfPdfHeading(ctx, "Measure Service");
  nfPdfTable(ctx, {
    head: [["Item", "Quantity"]],
    body: NF_MEASURE_ROWS.map((r) => [r.label, nfVal(f[r.id])]),
    columnStyles: { 1: { cellWidth: 90 } }
  });

  // 2 Blinds & shades
  nfPdfHeading(ctx, "Blinds & Shade Installation");
  nfPdfTable(ctx, {
    head: [["Product", "Quantity", "Type of Product"]],
    body: NF_BLINDS_ROWS.map((label, i) => [label, nfVal(f["bs_" + i + "_qty"]), nfVal(f["bs_" + i + "_type"])]),
    columnStyles: { 1: { cellWidth: 70 }, 2: { cellWidth: 170 } }
  });
  nfPdfTable(ctx, {
    head: [["Prod. Issue Description"]],
    body: [[nfVal(f.bs_desc)]],
    styles: { fontSize: 8.8, cellPadding: 2.6, valign: "top", overflow: "linebreak", lineColor: [120, 128, 142], lineWidth: 0.5 },
    bodyStyles: { minCellHeight: 26 }
  });

  // 3 Shutters
  nfPdfHeading(ctx, "Shutter Installation  -  Real Wood / Composite / Vinyl Shutters");
  const totals = nfComputeShutterTotals(job.onsite.shutters);
  const haveTotals = totals.okRows > 0;
  nfPdfTable(ctx, {
    head: [["Total Units", "Installer Square Foot", "Designer Square Foot"]],
    body: [[
      haveTotals ? String(totals.units) : "\u2014",
      haveTotals ? nfFmt2(totals.installer) : "\u2014",
      haveTotals ? String(totals.designer) : "\u2014"
    ]],
    styles: { fontSize: 9.5, cellPadding: 3, halign: "center", valign: "middle", fontStyle: "bold", lineColor: [120, 128, 142], lineWidth: 0.5 },
    gapAfter: totals.badRows ? 2 : 6
  });
  if (totals.badRows) {
    nfPdfParagraph(ctx, "Note: " + totals.badRows + " shutter row" + (totals.badRows === 1 ? "" : "s") + " had a missing or invalid measurement and is NOT included in the totals above.", { style: "bold", size: 8.5, after: 4 });
  }

  // 4 Drapery / cornice
  nfPdfHeading(ctx, "Drapery or Cornice Installation", 125);
  const NA = { content: "n/a", styles: { fillColor: [235, 235, 235], textColor: [150, 150, 150], halign: "center" } };
  const drBody = NF_DRAPERY_ROWS.map((r) => [
    r.label,
    r.u ? nfVal(f["dr_" + r.id + "_u"]) : NA,
    r.i ? nfVal(f["dr_" + r.id + "_i"]) : NA,
    r.s ? nfVal(f["dr_" + r.id + "_s"]) : NA
  ]);
  nfPdfTable(ctx, {
    head: [["Item", "No. of Units", "Total Linear Ft. Installed", "Total Linear Ft. Steamed"]],
    body: drBody,
    columnStyles: { 1: { cellWidth: 62 }, 2: { cellWidth: 82 }, 3: { cellWidth: 82 } }
  });
  nfPdfTable(ctx, {
    head: [["Item", "Quantity"]],
    body: NF_DRAPERY_FEES.map((r) => [r.label, r.qtyLabel + ": " + nfVal(f["dr_" + r.id + "_q"])]),
    columnStyles: { 1: { cellWidth: 140 } }
  });

  // 5 Motorization
  nfPdfHeading(ctx, "Motorization Services");
  nfPdfTable(ctx, {
    head: [["Item", "Quantity"]],
    body: NF_MOTOR_ROWS.map((r) => [r.label + (r.note ? " " + r.note : ""), nfVal(f["mo_" + r.id])]),
    columnStyles: { 1: { cellWidth: 90 } }
  });

  // 6 Additional
  nfPdfHeading(ctx, "Additional Services");
  nfPdfTable(ctx, {
    head: [["Item", "Quantity"]],
    body: NF_ADDITIONAL_ROWS.map((r) => [r.label, nfVal(f["ad_" + r.id])]),
    columnStyles: { 1: { cellWidth: 90 } }
  });
  nfPdfTable(ctx, {
    head: [["Additional Notes"]],
    body: [[nfVal(f.notes)]],
    styles: { fontSize: 8.8, cellPadding: 2.6, valign: "top", overflow: "linebreak", lineColor: [120, 128, 142], lineWidth: 0.5 },
    bodyStyles: { minCellHeight: 34 }
  });

  nfPdfFooters(ctx, "MWT Installer \u2013 " + MWT_ONSITE_LABEL + " \u2013 " + (nfVal(f.homeowner) || nfVal(f.designFirm) || "Untitled"));
  return doc.output("blob");
}

// ---------------------------------------------------------------
// Submission shared by both forms
// ---------------------------------------------------------------

function nfBlobToBase64(blob) { return blobToBase64(blob); }

function nfBase64ToBlob(b64) {
  const bytes = base64ToUint8ArrayChunked(b64);
  return new Blob([bytes], { type: "application/pdf" });
}

function nfSafeName(s) {
  return String(s || "").replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "").slice(0, 60);
}

// Validates the recipient fields. Returns an error message or "".
function nfCheckEmails(job) {
  const designer = getDesignerEmail(job);
  if (designer && !isValidEmailFormat(designer)) return "Please correct or remove the Designer Email before submitting.";
  const extra = getAdditionalEmails(job);
  if (extra.invalid.length) return "Please correct or remove the additional email" + (extra.invalid.length === 1 ? "" : "s") + " before submitting: " + extra.invalid.join(", ");
  return "";
}

function nfNeedDesignerConfirm(job, go) {
  if (getDesignerEmail(job)) { go(); return; }
  openModal({
    title: "Designer email is missing.",
    body: "Submit without sending a copy to the designer? Matthew and any additional recipients will still receive it.",
    confirmLabel: "Submit Without Designer Email",
    confirmClass: "btn-primary",
    cancelLabel: "Go Back",
    onConfirm: () => { setTimeout(go, 0); }
  });
}

// ---------------------------------------------------------------
// On-site Project Description - action bar, validation, submit
// ---------------------------------------------------------------

function nfOnsiteMissing(job) {
  const f = job.fields;
  const miss = [];
  if (!nfVal(f.designFirm)) miss.push("Design firm");
  if (!nfVal(f.serviceDate)) miss.push("Service Date");
  if (!nfVal(f.technicians)) miss.push("Service Technician[s]");
  if (!nfVal(f.homeowner)) miss.push("Name of homeowner and/or end-user");
  if (!nfVal(f.jobLocation)) miss.push("Job Location");
  return miss;
}

function nfOnsiteActionBar(job, schema) {
  const bar = el("div", { class: "action-bar" });
  bar.appendChild(el("button", {
    class: "btn btn-outline",
    onclick: async () => {
      const rev = _latestEditRevision(job.id);
      try {
        await persistJob(job, { editRevision: rev });
        if (state.currentJob === job && _latestEditRevision(job.id) === rev) state.dirty = false;
        rememberReportEmailsFromJob(job);
        toast("Form saved.", "success");
      } catch (err) { /* persistJob already showed the error */ }
    }
  }, "\uD83D\uDCBE  Save"));
  bar.appendChild(el("button", {
    class: "btn btn-navy",
    onclick: async () => {
      try { await persistJob(job, { silent: true }); }
      catch (err) { toast("This form could not be saved, so the PDF preview was not opened. Please keep it open.", "error"); return; }
      const overlay = showPreparingPdfOverlay();
      await yieldToEventLoop();
      try {
        const blob = nfBuildOnsitePdfBlob(job);
        overlay.close();
        await showPdfDocument(blob, { title: "PDF Preview", filename: pdfFileName(job, schema) });
      } catch (err) {
        overlay.close();
        console.error(err);
        toast("Could not generate the PDF preview: " + err.message, "error");
      }
    }
  }, "\uD83D\uDCC4  Preview PDF"));
  bar.appendChild(el("div", { class: "spacer" }));
  bar.appendChild(el("button", {
    class: "btn btn-primary",
    onclick: () => nfOnsiteConfirmSubmit(job, schema)
  }, "\u2713  Submit & Send"));
  return bar;
}

function nfOnsiteConfirmSubmit(job, schema) {
  const miss = nfOnsiteMissing(job);
  if (miss.length) { toast("Please fill in first: " + miss.join(", "), "error"); return; }
  const shutterIssues = nfShutterIssues(job.onsite && job.onsite.shutters);
  if (shutterIssues.length) { toast("Fix the shutter measurements before submitting - " + shutterIssues.join("; "), "error"); return; }
  const emailErr = nfCheckEmails(job);
  if (emailErr) { toast(emailErr, "error"); return; }
  const proceed = () => nfDesignerThenSubmit();
  const nfDesignerThenSubmit = () => nfNeedDesignerConfirm(job, () => nfOnsiteSubmit(job, schema));
  if (job.status === "submitted") {
    openModal({
      title: "This form has already been submitted.",
      body: "Do you want to send an updated version? This will generate a new PDF and email the form again.",
      confirmLabel: "Resend Updated Form",
      confirmClass: "btn-primary",
      onConfirm: () => { setTimeout(proceed, 0); }
    });
    return;
  }
  openModal({
    title: "Submit this form?",
    body: "You're about to generate the PDF and send it to Matthew Kandl" + (getDesignerEmail(job) ? ", the designer" : "") + " and any additional recipients you added.",
    confirmLabel: "Submit & Send",
    confirmClass: "btn-primary",
    onConfirm: () => { setTimeout(proceed, 0); }
  });
}

async function nfOnsiteSubmit(job, schema) {
  // Final safety net (the same check runs before the confirmation screen).
  const nfIssues = nfShutterIssues(job.onsite && job.onsite.shutters);
  if (nfIssues.length) { toast("Not submitted - fix the shutter measurements: " + nfIssues.join("; "), "error"); return; }
  const isResend = job.status === "submitted";
  if (isResend && !job.pendingResubmissionId) job.pendingResubmissionId = uid();
  try { await persistJob(job, { silent: true }); }
  catch (err) { toast("This form could not be saved, so it was not submitted. Please keep it open.", "error"); return; }

  if (!navigator.onLine) {
    if (!isResend) { job.status = "ready"; try { await persistJob(job, { silent: true }); } catch (e) { /* surfaced elsewhere */ } }
    toast("No internet connection. Your form is saved. Please submit when a connection is available.", "error");
    render();
    return;
  }

  const overlay = showPreparingPdfOverlay();
  await yieldToEventLoop();
  try {
    let blob;
    try { blob = nfBuildOnsitePdfBlob(job); }
    catch (err) { console.error("PDF generation failed:", err); toast("Could not generate the PDF. Your form is still saved. Please try again.", "error"); return; }
    overlay.setStage("Sending\u2026", "Please keep the app open until the submission is complete.");
    await yieldToEventLoop();

    const revisionPrefix = isResend ? "Revision " + Math.max(1, job.revision || 0) + " - " : "";
    const fileName = revisionPrefix + pdfFileName(job, schema);
    if (!job.submissionId) job.submissionId = uid();
    const submissionIdForRequest = isResend ? job.pendingResubmissionId : job.submissionId;
    const f = job.fields;
    const subjectCore = [nfVal(f.designFirm), nfVal(f.homeowner)].filter(Boolean).join(" \u2013 ") || MWT_ONSITE_LABEL;
    let payload;
    try {
      const bodyObj = {
        action: "submit",
        installerToken: getDeviceToken(),
        submissionId: submissionIdForRequest,
        subject: revisionPrefix + MWT_ONSITE_LABEL + " \u2013 " + subjectCore,
        filename: fileName,
        jobName: computeDisplayName(job),
        formType: MWT_ONSITE_LABEL,
        designFirm: nfVal(f.designFirm),
        sidemark: nfVal(f.homeowner),
        projectNumber: nfVal(f.companyJobNo),
        designerEmail: getDesignerEmail(job),
        additionalEmails: getAdditionalEmails(job).valid,
        pdfBase64: await nfBlobToBase64(blob)
      };
      payload = await postToBackendWithRetry(bodyObj, { timeoutMs: 60000 });
    } catch (err) {
      console.error("Submit & Send failed:", err);
      toast(err && err.transient ? "The server is temporarily not responding. Your form is still saved. Please try again." : "Submission could not be emailed. Your form is still saved. Please try again.", "error");
      return;
    }
    if (payload && payload.success) {
      if (isResend) { job.submissionId = job.pendingResubmissionId; job.pendingResubmissionId = null; }
      job.status = "submitted";
      job.submittedAt = nowStamp();
      job.revision = (job.revision || 0) + 1;
      rememberReportEmailsFromJob(job);
      try { await persistJob(job, { silent: true }); toast("Submitted successfully.", "success"); }
      catch (err) { toast("Submitted successfully, but this tablet could not record it locally. Please keep this form open and try Save again.", "error"); }
      render();
    } else {
      console.error("Submit & Send failed:", payload && payload.error);
      toast("Submission could not be emailed. Your form is still saved. Please try again.", "error");
    }
  } finally {
    overlay.close();
  }
}

// ---------------------------------------------------------------
// Job Completion Sign-off - data model
//
// job.fields   : the form values (approved content + delivery emails)
// job.signoff  : { sig, signedContent }                       (draft)
//                { locked:true, lockedAt, snapshot, snapshotHash,
//                  pdfBase64, pdfFilename }                    (finalized)
// job.status   : "draft" -> "ready" (locked, not yet confirmed by the
//                server) -> "submitted" (server confirmed)
// job.delivery : { pendingResendId }  (delivery bookkeeping only)
//
// Once locked, the approved content lives in job.signoff.snapshot and
// is protected by the data-layer guard below - not just by the screen.
// ---------------------------------------------------------------

const NF_APPROVAL_AFTER_NAME =
  "have inspected the above specified and completed work and approve of all services / product[s] provided. " +
  "The installer[s] also explained how to operate the window treatment[s], went over any care and cleaning instructions " +
  "associated with the work above, and explained or gave any warranty cards that came with or comes with the work / " +
  "installation / service specified. The installer also cleaned up all areas where any window treatment installation / " +
  "service work was performed.";

const NF_SIGNER_ROLES = ["", "Homeowner", "Designer", "Site Representative", "Other"];
const NF_WORK_TYPES = ["Measure", "Installation", "Service", "Other"];
const NF_JOBSITE_LABEL = "Homeowner or Job Site Representative";

function nfTodayIso() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}

function nfEnsureSignoff(job) {
  if (!job.fields) job.fields = {};
  if (!job.signoff || typeof job.signoff !== "object") job.signoff = { sig: null, signedContent: null };
  if (!job.delivery || typeof job.delivery !== "object") job.delivery = {};
}

function nfIsLockedSignoff(job) {
  return !!(job && job.formType === MWT_SIGNOFF_FORM_ID && job.signoff && job.signoff.locked === true);
}

// The approved content (everything the customer signs off on). Delivery
// emails are deliberately NOT part of it.
function nfSignoffContent(job) {
  const f = job.fields || {};
  const t = (k) => String(f[k] === undefined || f[k] === null ? "" : f[k]).trim();
  return {
    todayDate: t("todayDate"),
    installerName: t("installerName"),
    designFirm: t("designFirm"),
    workType: t("workType"),
    product: t("product"),
    homeowner: t("homeowner"),
    jobsite: t("jobsite"),
    printedName: t("printedName"),
    signerRole: t("signerRole"),
    roleDetail: t("signerRole") === "Other" ? t("roleDetail") : "",
    signatureDate: t("signatureDate"),
    comments: t("comments")
  };
}

// The approval statement. The blank "(Homeowners Name)" in the original wording
// is the SIGNER's name; when the signer is not the homeowner the parenthesis
// names their actual role instead, so a designer/other signer is never
// presented as the homeowner. The homeowner stays a separate field.
function nfApprovalLabel(c) {
  if (c.signerRole === "Designer") return "Designer";
  if (c.signerRole === "Site Representative") return "Site Representative";
  if (c.signerRole === "Other") return c.roleDetail || "Other";
  if (c.signerRole === "Homeowner") return "Homeowners Name";
  return "select who is signing";
}
function nfApprovalText(c) {
  return "I " + (c.printedName || "______________________") + " (" + nfApprovalLabel(c) + ") " + NF_APPROVAL_AFTER_NAME;
}

function nfSignerLabel(c) {
  if (c.signerRole === "Other") return c.roleDetail ? "Other: " + c.roleDetail : "Other";
  return c.signerRole;
}

async function nfSha256Hex(str) {
  try {
    if (window.crypto && crypto.subtle && typeof TextEncoder === "function") {
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
      return "sha256:" + Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
    }
  } catch (e) { /* fall through */ }
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return "fnv1a:" + h.toString(16);
}

function nfSnapshotCanonical(snapshot) {
  return JSON.stringify([snapshot.version, snapshot.content, snapshot.signaturePng, snapshot.approvalText, snapshot.lockedAt]);
}

// ---------------------------------------------------------------
// Data-layer protection for finalized sign-offs.
//
// Every save and delete of a "signoff" record goes through here (this
// wraps MwtDB.saveJob / MwtDB.deleteJob, so autosave, Save, the revision
// flow, Import Backup, Duplicate and the retention cleanup all pass through
// it). If the STORED record is locked:
//   - saves can never change the approved content, the signature, the
//     snapshot or the PDF; only delivery bookkeeping (status, submitted
//     time, delivery ids, designer / additional emails) is taken from the
//     incoming object, and a missing PDF may be added once;
//   - delete requests are refused.
// All signoff writes are serialized per record so a late autosave can
// never land after (and overwrite) the finalization write.
// ---------------------------------------------------------------

const NF_RAW_SAVE = MwtDB.saveJob.bind(MwtDB);
const NF_RAW_DELETE = MwtDB.deleteJob.bind(MwtDB);
const NF_RAW_GET = MwtDB.getJob.bind(MwtDB);
const _nfWriteChains = new Map();

function nfSerialized(id, fn) {
  const prev = _nfWriteChains.get(id) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  _nfWriteChains.set(id, tail);
  tail.then(() => { if (_nfWriteChains.get(id) === tail) _nfWriteChains.delete(id); });
  return run;
}

function nfLockedError(msg) {
  const e = new Error(msg || "This sign-off is finalized and locked.");
  e.name = "LockedDocumentError";
  return e;
}

function nfMergeIntoLocked(stored, incoming) {
  const merged = JSON.parse(JSON.stringify(stored));
  const inc = incoming || {};
  if (inc.fields && typeof inc.fields.designerEmail === "string") merged.fields.designerEmail = inc.fields.designerEmail;
  if (Array.isArray(inc.additionalEmails)) merged.additionalEmails = inc.additionalEmails.map((x) => String(x || ""));
  if (inc.status === "ready" || inc.status === "submitted") merged.status = inc.status;
  merged.submittedAt = inc.submittedAt || merged.submittedAt || null;
  merged.revision = Math.max(Number(merged.revision) || 0, Number(inc.revision) || 0);
  merged.delivery = inc.delivery && typeof inc.delivery === "object" ? JSON.parse(JSON.stringify(inc.delivery)) : (merged.delivery || {});
  merged.lastModified = inc.lastModified || merged.lastModified;
  // A PDF that never got generated may be added once; an existing one is never replaced.
  if (!merged.signoff.pdfBase64 && inc.signoff && typeof inc.signoff.pdfBase64 === "string" && inc.signoff.pdfBase64) {
    merged.signoff.pdfBase64 = inc.signoff.pdfBase64;
    merged.signoff.pdfFilename = inc.signoff.pdfFilename || merged.signoff.pdfFilename || "";
  }
  return merged;
}

MwtDB.saveJob = function (job) {
  if (!job || job.formType !== MWT_SIGNOFF_FORM_ID) return NF_RAW_SAVE(job);
  return nfSerialized(job.id, async () => {
    const cur = await NF_RAW_GET(job.id);
    if (cur && cur.formType === MWT_SIGNOFF_FORM_ID && cur.signoff && cur.signoff.locked === true) {
      await NF_RAW_SAVE(nfMergeIntoLocked(cur, job));
      return job;
    }
    return NF_RAW_SAVE(job);
  });
};

MwtDB.deleteJob = function (id) {
  return nfSerialized(id, async () => {
    const cur = await NF_RAW_GET(id);
    if (cur && cur.formType === MWT_SIGNOFF_FORM_ID && cur.signoff && cur.signoff.locked === true) {
      throw nfLockedError("A finalized sign-off cannot be deleted.");
    }
    return NF_RAW_DELETE(id);
  });
};

// ---------------------------------------------------------------
// Signature pad (pointer events: finger, Apple Pencil/stylus, mouse)
// Strokes are stored normalized (0-1) so resizing / rotating the device
// redraws the same signature; the PNG is exported at a fixed 3:1 size.
// ---------------------------------------------------------------

const NF_SIG_W = 1200, NF_SIG_H = 400, NF_SIG_LINE = 0.018; // line width as a fraction of height

function nfDrawStrokes(ctx2d, strokes, w, h) {
  ctx2d.lineCap = "round";
  ctx2d.lineJoin = "round";
  ctx2d.strokeStyle = "#111";
  ctx2d.fillStyle = "#111";
  ctx2d.lineWidth = Math.max(1.5, h * NF_SIG_LINE);
  strokes.forEach((s) => {
    if (!s.length) return;
    if (s.length === 1) {
      ctx2d.beginPath();
      ctx2d.arc(s[0][0] * w, s[0][1] * h, ctx2d.lineWidth / 2, 0, Math.PI * 2);
      ctx2d.fill();
      return;
    }
    ctx2d.beginPath();
    ctx2d.moveTo(s[0][0] * w, s[0][1] * h);
    for (let i = 1; i < s.length; i++) ctx2d.lineTo(s[i][0] * w, s[i][1] * h);
    ctx2d.stroke();
  });
}

// Renders strokes to a PNG data URL; returns { png, ink } (ink = dark pixels).
function nfExportSignature(strokes) {
  const c = document.createElement("canvas");
  c.width = NF_SIG_W; c.height = NF_SIG_H;
  const g = c.getContext("2d");
  g.fillStyle = "#fff";
  g.fillRect(0, 0, NF_SIG_W, NF_SIG_H);
  nfDrawStrokes(g, strokes, NF_SIG_W, NF_SIG_H);
  let ink = 0;
  try {
    const d = g.getImageData(0, 0, NF_SIG_W, NF_SIG_H).data;
    for (let i = 0; i < d.length; i += 16) if (d[i] < 128) ink++;
  } catch (e) { ink = strokes.length ? 999 : 0; }
  return { png: c.toDataURL("image/png"), ink };
}

function nfCreateSignaturePad(opts) {
  const strokes = (opts.initial && Array.isArray(opts.initial.strokes)) ? opts.initial.strokes.map((s) => s.slice()) : [];
  const wrap = el("div", { class: "nf-sig-wrap" });
  const canvas = el("canvas", { class: "nf-sig-canvas", "aria-label": "Customer signature area. Sign with a finger, stylus or mouse." });
  const hint = el("div", { class: "nf-sig-hint" }, "Sign here");
  wrap.appendChild(canvas);
  wrap.appendChild(hint);
  const g = canvas.getContext("2d");
  let cw = 0, ch = 0, drawing = null;

  function layout() {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width) return;
    const dpr = window.devicePixelRatio || 1;
    cw = rect.width; ch = rect.height;
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
    redraw();
  }
  function redraw() {
    const dpr = window.devicePixelRatio || 1;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, cw, ch);
    nfDrawStrokes(g, strokes, cw, ch);
    hint.style.display = strokes.length ? "none" : "";
  }
  function pt(e) {
    const r = canvas.getBoundingClientRect();
    return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))];
  }
  function down(e) {
    if (opts.readOnly || (e.pointerType === "mouse" && e.button !== 0)) return;
    e.preventDefault();
    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    drawing = [pt(e)];
    strokes.push(drawing);
    redraw();
  }
  function move(e) {
    if (!drawing) return;
    e.preventDefault();
    const evs = (typeof e.getCoalescedEvents === "function" && e.getCoalescedEvents().length) ? e.getCoalescedEvents() : [e];
    evs.forEach((ev) => drawing.push(pt(ev)));
    redraw();
  }
  function up(e) {
    if (!drawing) return;
    e.preventDefault();
    drawing = null;
    emit();
  }
  function data() {
    if (!strokes.length) return null;
    const ex = nfExportSignature(strokes);
    if (ex.ink < 40) return null; // a stray touch is not a signature
    return { strokes: strokes.map((s) => s.map((p) => [Math.round(p[0] * 10000) / 10000, Math.round(p[1] * 10000) / 10000])), png: ex.png };
  }
  function emit() { if (opts.onChange) opts.onChange(data()); }

  canvas.addEventListener("pointerdown", down);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
  canvas.addEventListener("pointercancel", up);
  // iOS Safari: keep the page from scrolling/zooming while signing
  canvas.addEventListener("touchstart", (e) => { if (!opts.readOnly) e.preventDefault(); }, { passive: false });
  canvas.addEventListener("touchmove", (e) => { if (!opts.readOnly) e.preventDefault(); }, { passive: false });

  let ro = null;
  if (typeof ResizeObserver === "function") {
    ro = new ResizeObserver(() => { if (!wrap.isConnected) { ro.disconnect(); return; } layout(); });
    ro.observe(wrap);
  } else {
    window.addEventListener("resize", layout);
  }
  setTimeout(layout, 0);

  return {
    el: wrap,
    getData: data,
    hasInk: () => !!data(),
    clear(silent) { strokes.length = 0; drawing = null; redraw(); if (!silent) emit(); },
    destroy() { if (ro) ro.disconnect(); window.removeEventListener("resize", layout); }
  };
}

// ---------------------------------------------------------------
// Sign-off PDF (built ONLY from a content object + signature PNG)
// ---------------------------------------------------------------

// Draws one line of text centred in a box, shrinking the font (then wrapping
// onto a second line) so it always stays inside the box width.
function nfDrawFitted(doc, text, cx, top, h, maxW, maxFont, minFont) {
  const t = String(text || "");
  if (!t) return;
  doc.setFont("helvetica", "bold");
  let fs = maxFont;
  doc.setFontSize(fs);
  while (fs > minFont && doc.getTextWidth(t) > maxW) { fs -= 0.5; doc.setFontSize(fs); }
  if (doc.getTextWidth(t) <= maxW) {
    doc.text(t, cx, top + h / 2 + fs * 0.35, { align: "center" });
    return;
  }
  const lines = doc.splitTextToSize(t, maxW).slice(0, 3);
  const lh = fs * 1.2;
  const startY = top + h / 2 - ((lines.length - 1) * lh) / 2 + fs * 0.35;
  lines.forEach((ln, i) => doc.text(ln, cx, startY + i * lh, { align: "center" }));
}

// Approval statement with the signer's name and role underlined (word-wrapped
// manually so each underline matches the real text width).
function nfPdfApproval(ctx, content, approvalText) {
  const { doc, marginX, pageWidth } = ctx;
  const size = 10.5, lh = size * 1.35, maxW = pageWidth - marginX * 2;
  const label = nfApprovalLabel(content);
  const name = content.printedName || "______________________";
  const canonical = nfApprovalText(content);
  let segs;
  if (!approvalText || approvalText === canonical) {
    segs = [{ t: "I " }, { t: name, u: true }, { t: " (" }, { t: label, u: true }, { t: ") " + NF_APPROVAL_AFTER_NAME }];
  } else {
    segs = [{ t: approvalText }]; // stored wording of an earlier document - kept exactly
  }
  const words = [];
  segs.forEach((sg) => {
    const parts = sg.t.split(" ");
    parts.forEach((w, i) => {
      if (w === "" && parts.length > 1) { if (words.length) words[words.length - 1].trail = true; return; }
      words.push({ w, u: !!sg.u, joinNext: !!sg.u && i < parts.length - 1, trail: i < parts.length - 1 });
    });
  });
  doc.setFont("helvetica", "normal");
  doc.setFontSize(size);
  const sp = doc.getTextWidth(" ");
  nfPdfEnsure(ctx, lh * 6);
  let x = marginX, y = ctx.y + size;
  words.forEach((wd, idx) => {
    doc.setFont("helvetica", wd.u ? "bold" : "normal");
    const ww = doc.getTextWidth(wd.w);
    if (x > marginX && x + ww > marginX + maxW) { x = marginX; y += lh; nfPdfEnsureY(ctx, y); y = ctx._y; }
    doc.text(wd.w, x, y);
    if (wd.u) {
      doc.setLineWidth(0.7);
      doc.line(x, y + 1.6, x + ww + (wd.joinNext ? sp : 0), y + 1.6);
    }
    x += ww + (wd.trail ? sp : 0);
  });
  doc.setFont("helvetica", "normal");
  ctx.y = y + lh * 0.7 + 6;
}
function nfPdfEnsureY(ctx, y) {
  if (y > ctx.pageHeight - 50) { ctx.doc.addPage(); ctx._y = 60; } else ctx._y = y;
}

function nfBuildSignoffPdfBlob(content, signaturePng, meta) {
  meta = meta || {};
  // A FINAL document must carry a real, embeddable signature image. Nothing
  // below ever substitutes a blank box or a placeholder message for it.
  if (!meta.draft && (typeof signaturePng !== "string" || signaturePng.indexOf("data:image/png;base64,") !== 0 || signaturePng.length < 200)) {
    throw new Error("The signature image is missing or unreadable, so the final PDF was not created.");
  }
  const c = content;
  const ctx = nfPdfStart(MWT_SIGNOFF_LABEL, [
    meta.draft ? "DRAFT \u2013 NOT FINAL" : "FINALIZED",
    meta.lockedAt ? "Finalized: " + new Date(meta.lockedAt).toLocaleString() : "Generated: " + new Date().toLocaleString()
  ]);
  const { doc, marginX, pageWidth } = ctx;

  doc.setFont("helvetica", "bold");
  doc.setFontSize(20);
  doc.text(MWT_SIGNOFF_LABEL, pageWidth / 2, ctx.y + 4, { align: "center" });
  ctx.y += 22;
  if (meta.draft) {
    nfPdfParagraph(ctx, "DRAFT PREVIEW - this document has not been finalized or locked.", { style: "bold", size: 9, after: 6 });
  }

  nfPdfTable(ctx, {
    body: [
      [
        "Today's Date:", { content: c.todayDate, styles: { halign: "center", valign: "middle" } },
        "Installers Name:", { content: c.installerName, styles: { halign: "center", valign: "middle" } }
      ],
      [{ content: "Design Firm:" }, { content: c.designFirm, colSpan: 3 }],
      [{ content: "Type of Work Performed:" }, { content: c.workType, colSpan: 3 }],
      [{ content: "Product Installed and/or Serviced:" }, { content: c.product, colSpan: 3 }],
      [{ content: "Homeowners Name:" }, { content: c.homeowner, colSpan: 3 }],
      [{ content: NF_JOBSITE_LABEL + ":" }, { content: c.jobsite, colSpan: 3 }]
    ],
    styles: { fontSize: 10, cellPadding: 5, overflow: "linebreak", valign: "middle", lineColor: [120, 128, 142], lineWidth: 0.5 },
    columnStyles: { 0: { fontStyle: "bold", cellWidth: 150 }, 1: { cellWidth: 92 }, 2: { fontStyle: "bold", cellWidth: 92 } },
    didParseCell: (d) => {
      // Labels in the 2nd pair of columns stay bold; row 0 holds the date / installer pair.
      if (d.section === "body" && d.row.index === 0 && d.column.index === 3) d.cell.styles.fontStyle = "normal";
    }
  });

  // Approval statement - original wording, name filled with the signer's printed name
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10.5);
  nfPdfApproval(ctx, c, meta.approvalText);

  // Signature block (image keeps its 3:1 proportions). Printed name and date are
  // measured and centred - horizontally and vertically - in the space above
  // their own lines; they never touch the lines, the signature or each other.
  nfPdfEnsure(ctx, 150);
  const sigW = 230, sigH = sigW * NF_SIG_H / NF_SIG_W;
  const gap = 14;
  const usable = pageWidth - marginX * 2;
  const dateW = 96;
  const nameW = usable - sigW - dateW - gap * 2;
  const sigX = marginX, sigY = ctx.y + 4;
  if (signaturePng) {
    // No try/catch on purpose: if the image cannot be embedded this throws and
    // the caller stops (draft preview shows an error; finalization is not done).
    doc.addImage(signaturePng, "PNG", sigX, sigY, sigW, sigH, undefined, "FAST");
  }
  const lineY = sigY + sigH + 4;
  const nameX = sigX + sigW + gap, dateX = nameX + nameW + gap;
  doc.setDrawColor(0);
  doc.setLineWidth(0.9);
  doc.line(sigX, lineY, sigX + sigW, lineY);
  doc.line(nameX, lineY, nameX + nameW, lineY);
  doc.line(dateX, lineY, dateX + dateW, lineY);
  doc.setTextColor(0, 0, 0);
  nfDrawFitted(doc, c.printedName, nameX + nameW / 2, sigY, sigH, nameW - 8, 11, 7);
  nfDrawFitted(doc, c.signatureDate, dateX + dateW / 2, sigY, sigH, dateW - 8, 11, 8);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  doc.text("Customer Signature", sigX + sigW / 2, lineY + 11, { align: "center" });
  doc.text("Customer Printed Name", nameX + nameW / 2, lineY + 11, { align: "center" });
  doc.text("Today's Date", dateX + dateW / 2, lineY + 11, { align: "center" });
  ctx.y = lineY + 20;
  nfPdfParagraph(ctx, "Signed by: " + (c.printedName || "\u2014") + (nfSignerLabel(c) ? "  (" + nfSignerLabel(c) + ")" : ""), { size: 9.5, style: "bold", after: 10 });

  nfPdfTable(ctx, {
    head: [["Additional Comments / Notes"]],
    body: [[c.comments]],
    styles: { fontSize: 10, cellPadding: 5, valign: "top", overflow: "linebreak" },
    bodyStyles: { minCellHeight: 70 }
  });

  nfPdfFooters(ctx, "MWT Installer \u2013 " + MWT_SIGNOFF_LABEL + " \u2013 " + (c.homeowner || "") +
    (meta.hash ? " \u2013 checksum " + String(meta.hash).slice(0, 23) : ""));
  return doc.output("blob");
}

// ---------------------------------------------------------------
// Job Completion Sign-off - form (draft + locked views)
// ---------------------------------------------------------------

function nfRenderSignoffForm(job, schema, opts) {
  nfEnsureSignoff(job);
  reportEmailsBaseline(job);
  if (nfIsLockedSignoff(job)) return nfRenderSignoffLocked(job, schema);

  if (opts && opts.isNew && !job.fields.todayDate) job.fields.todayDate = nfTodayIso();
  const wrap = el("div", { class: "nf-form" });
  wrap.appendChild(el("div", { class: "form-header" }, [el("h2", {}, MWT_SIGNOFF_LABEL)]));
  const body = el("div", { class: "form-body" });
  body.appendChild(el("div", { class: "needs-review-banner", style: "background:#eef1fb;border-color:#c7d1f0;color:#243a80;" },
    "Independent form - not linked to a measurement job. Complete every field BEFORE the customer signs: changing anything after a signature is drawn clears that signature. Once you tap \"Confirm & Lock Sign-off\" the document can never be edited or deleted."));

  const sigNotice = el("div", { class: "nf-sig-notice", role: "alert", style: "display:none;" });
  const statementName = el("span", { class: "nf-stmt-name" });
  const statementRole = el("span", { class: "nf-stmt-name" });
  let pad = null;
  const sigStatus = el("div", { class: "nf-sig-status" });

  function refreshStatement() {
    const c = nfSignoffContent(job);
    statementName.textContent = c.printedName || "______________________";
    statementRole.textContent = nfApprovalLabel(c);
  }
  function refreshSigStatus() {
    const has = !!(job.signoff.sig && job.signoff.sig.png);
    sigStatus.textContent = has ? "\u2713 Signature captured (not final until you confirm & lock)." : "No signature yet.";
    sigStatus.className = "nf-sig-status" + (has ? " nf-ok" : "");
  }

  // Any approved-content change after a signature invalidates it.
  function touched() {
    refreshStatement();
    if (job.signoff.sig && JSON.stringify(nfSignoffContent(job)) !== job.signoff.signedContent) {
      job.signoff.sig = null;
      job.signoff.signedContent = null;
      if (pad) pad.clear(true);
      sigNotice.textContent = "Something on the form changed after it was signed, so the signature was cleared. The customer must sign the updated form.";
      sigNotice.style.display = "";
      refreshSigStatus();
    }
    scheduleAutosave();
  }
  function textField(id, label, extra) {
    const input = el("input", {
      type: "text", value: job.fields[id] || "", autocomplete: "off",
      oninput: (e) => { job.fields[id] = e.target.value; touched(); }
    });
    return nfLabeled(label, input, extra);
  }
  function areaField(id, label, rows) {
    return nfLabeled(label, el("textarea", { rows, oninput: (e) => { job.fields[id] = e.target.value; touched(); } }, job.fields[id] || ""), "full");
  }

  body.appendChild(nfSection("Job Information"));
  const g1 = el("div", { class: "field-grid" });
  g1.appendChild(nfLabeled("Today's Date", el("input", { type: "date", value: job.fields.todayDate || "", oninput: (e) => { job.fields.todayDate = e.target.value; touched(); } })));
  g1.appendChild(textField("installerName", "Installers Name"));
  g1.appendChild(textField("designFirm", "Design Firm"));
  {
    const cur = String(job.fields.workType || "");
    const workSel = el("select", { "aria-label": "Type of Work Performed", onchange: (e) => { job.fields.workType = e.target.value; touched(); } });
    workSel.appendChild(el("option", { value: "" }, "\u2014 select \u2014"));
    const opts = NF_WORK_TYPES.slice();
    if (cur && opts.indexOf(cur) < 0) opts.push(cur); // an older free-text value stays selectable and is never converted
    opts.forEach((o) => workSel.appendChild(el("option", { value: o, selected: cur === o ? "selected" : null }, o)));
    g1.appendChild(nfLabeled("Type of Work Performed", workSel));
  }
  g1.appendChild(areaField("product", "Product Installed and/or Serviced", 3));
  g1.appendChild(textField("homeowner", "Homeowners Name"));
  g1.appendChild(textField("jobsite", NF_JOBSITE_LABEL, "full"));
  body.appendChild(g1);

  body.appendChild(nfSection("Customer Approval"));
  refreshStatement();
  body.appendChild(el("div", { class: "nf-statement" }, ["I ", statementName, " (", statementRole, ") " + NF_APPROVAL_AFTER_NAME]));
  const g2 = el("div", { class: "field-grid" });
  g2.appendChild(textField("printedName", "Customer Printed Name (the person signing)"));
  const roleSel = el("select", { "aria-label": "Signing as", onchange: (e) => { job.fields.signerRole = e.target.value; roleDetailWrap.style.display = e.target.value === "Other" ? "" : "none"; touched(); } });
  NF_SIGNER_ROLES.forEach((r) => roleSel.appendChild(el("option", { value: r, selected: (job.fields.signerRole || "") === r ? "selected" : null }, r || "\u2014 select \u2014")));
  g2.appendChild(nfLabeled("Signing as", roleSel));
  const roleDetailWrap = textField("roleDetail", "If Other, who is signing?");
  roleDetailWrap.style.display = job.fields.signerRole === "Other" ? "" : "none";
  g2.appendChild(roleDetailWrap);
  g2.appendChild(nfLabeled("Signature Date (Today's Date)", el("input", { type: "date", value: job.fields.signatureDate || "", oninput: (e) => { job.fields.signatureDate = e.target.value; touched(); } })));
  body.appendChild(g2);
  body.appendChild(areaField("comments", "Additional Comments / Notes", 4));

  body.appendChild(nfSection("Customer Signature"));
  body.appendChild(sigNotice);
  pad = nfCreateSignaturePad({
    initial: job.signoff.sig,
    onChange: (data) => {
      sigNotice.style.display = "none";
      if (data) {
        if (!(job.fields.signatureDate || "").trim()) {
          job.fields.signatureDate = nfTodayIso();
          const di = body.querySelector("input[type=date][data-nf-sigdate]");
          if (di) di.value = job.fields.signatureDate;
        }
        job.signoff.sig = data;
        job.signoff.signedContent = JSON.stringify(nfSignoffContent(job));
      } else {
        job.signoff.sig = null;
        job.signoff.signedContent = null;
      }
      refreshSigStatus();
      scheduleAutosave();
    }
  });
  // mark the signature-date input so the auto-fill above can update it on screen
  const dateInputs = g2.querySelectorAll("input[type=date]");
  if (dateInputs.length) dateInputs[dateInputs.length - 1].setAttribute("data-nf-sigdate", "1");
  body.appendChild(pad.el);
  const sigBtns = el("div", { class: "btn-row", style: "margin-top:8px;align-items:center;" }, [
    el("button", { type: "button", class: "btn btn-outline", onclick: () => { pad.clear(); sigNotice.style.display = "none"; } }, "Clear Signature"),
    sigStatus
  ]);
  body.appendChild(sigBtns);
  refreshSigStatus();

  body.appendChild(nfSection("Send This Report To"));
  body.appendChild(el("div", { class: "help-text", style: "margin:-6px 0 10px;" },
    "Not part of the signed document. The signed PDF is always sent to Matthew Kandl; add the designer and/or other recipients if they should receive a copy."));
  body.appendChild(nfSignoffEmailGrid(job));

  body.appendChild(nfSignoffDraftActionBar(job, schema, pad));
  wrap.appendChild(body);
  return wrap;
}

function nfSignoffEmailGrid(job) {
  const emailGrid = el("div", { class: "field-grid" });
  const emailBlock = fieldBlock({ id: "designerEmail", label: "Designer Email", type: "email" }, job.fields.designerEmail || "", (v) => { job.fields.designerEmail = v; scheduleAutosave(); });
  emailGrid.appendChild(emailBlock);
  attachDesignerEmailAutocomplete(emailBlock, emailBlock.querySelector("input"), "designerEmail", job, null, true);
  attachAdditionalEmails(emailBlock, job, { memory: true });
  return emailGrid;
}

function nfSignoffMissing(job) {
  const c = nfSignoffContent(job);
  const miss = [];
  if (!c.installerName) miss.push("Installers Name");
  if (!c.workType) miss.push("Type of Work Performed");
  if (!c.product) miss.push("Product Installed and/or Serviced");
  if (!c.homeowner) miss.push("Homeowners Name");
  if (!c.jobsite) miss.push(NF_JOBSITE_LABEL);
  if (!c.printedName) miss.push("Customer Printed Name");
  if (!c.signerRole) miss.push("Signing as");
  if (c.signerRole === "Other" && !c.roleDetail) miss.push("Who is signing (Other)");
  if (!c.signatureDate) miss.push("Signature Date");
  if (!(job.signoff.sig && job.signoff.sig.png)) miss.push("Customer Signature");
  return miss;
}

function nfSignoffDraftActionBar(job, schema, pad) {
  const bar = el("div", { class: "action-bar" });
  bar.appendChild(el("button", {
    class: "btn btn-outline",
    onclick: async () => {
      const rev = _latestEditRevision(job.id);
      try {
        await persistJob(job, { editRevision: rev });
        if (state.currentJob === job && _latestEditRevision(job.id) === rev) state.dirty = false;
        rememberReportEmailsFromJob(job);
        toast("Draft saved.", "success");
      } catch (err) { /* already surfaced */ }
    }
  }, "\uD83D\uDCBE  Save Draft"));
  bar.appendChild(el("button", {
    class: "btn btn-navy",
    onclick: async () => {
      try { await persistJob(job, { silent: true }); }
      catch (err) { toast("This draft could not be saved, so the PDF preview was not opened. Please keep it open.", "error"); return; }
      const overlay = showPreparingPdfOverlay();
      await yieldToEventLoop();
      try {
        const blob = nfBuildSignoffPdfBlob(nfSignoffContent(job), job.signoff.sig ? job.signoff.sig.png : null, { draft: true });
        overlay.close();
        await showPdfDocument(blob, { title: "Draft PDF Preview" });
      } catch (err) { overlay.close(); console.error(err); toast("Could not generate the PDF preview: " + err.message, "error"); }
    }
  }, "\uD83D\uDCC4  Preview PDF"));
  bar.appendChild(el("div", { class: "spacer" }));
  bar.appendChild(el("button", {
    class: "btn btn-primary",
    onclick: () => nfConfirmFinalize(job, schema)
  }, "\uD83D\uDD12  Confirm & Lock Sign-off"));
  return bar;
}

function nfConfirmFinalize(job, schema) {
  const miss = nfSignoffMissing(job);
  if (miss.length) { toast("Before the sign-off can be locked, please complete: " + miss.join(", "), "error"); return; }
  const emailErr = nfCheckEmails(job);
  if (emailErr) { toast(emailErr, "error"); return; }
  const cc = nfSignoffContent(job);
  const confirmNode = el("div", {}, [
    el("p", {}, "Once confirmed, this document is FINAL: it cannot be edited, unlocked, or deleted afterward - not by you and not from the Administrator screen. If more work is done later, a new Sign-off must be created. Please make sure the signer has reviewed everything and the signature is correct."),
    el("div", { class: "nf-ro-box", style: "margin:10px 0;" }, [
      el("div", { class: "nf-ro-row" }, [el("div", { class: "nf-ro-label" }, "Homeowners Name"), el("div", { class: "nf-ro-value" }, cc.homeowner)]),
      el("div", { class: "nf-ro-row" }, [el("div", { class: "nf-ro-label" }, "Signed by"), el("div", { class: "nf-ro-value" }, cc.printedName + " \u2013 " + (cc.signerRole === "Homeowner" ? "Homeowner" : nfSignerLabel(cc)))])
    ]),
    el("div", { class: "nf-statement" }, nfApprovalText(cc))
  ]);
  openModal({
    title: "Confirm & lock this sign-off?",
    bodyNode: confirmNode,
    confirmLabel: "Yes, Confirm & Lock",
    confirmClass: "btn-primary",
    cancelLabel: "Go Back",
    onConfirm: () => { setTimeout(() => nfFinalizeSignoff(job, schema), 0); }
  });
}

// Finalization: (1) flush the draft, (2) write the locked record with its
// immutable snapshot and CONFIRM it by reading it back, (3) only then try
// to produce/store the PDF. A failure in (3) never undoes (2).
async function nfFinalizeSignoff(job, schema) {
  const overlay = showPreparingPdfOverlay();
  overlay.setStage("Locking sign-off\u2026", "Please keep the app open.");
  await yieldToEventLoop();
  let lockedJob = null;
  try {
    const content = nfSignoffContent(job);
    if (!(job.signoff.sig && job.signoff.sig.png) || JSON.stringify(content) !== job.signoff.signedContent) {
      toast("The signature does not match the current form. Please have the customer sign again.", "error");
      return;
    }
    // Dry run: the signature must embed in the final PDF BEFORE anything is
    // locked. On failure nothing is locked or changed - the signature and all
    // form data stay as they are so the installer can simply try again.
    try {
      nfBuildSignoffPdfBlob(content, job.signoff.sig.png, { lockedAt: nowStamp(), approvalText: nfApprovalText(content) });
    } catch (err) {
      console.error("Sign-off dry-run PDF failed:", err);
      toast("The signature could not be placed in the PDF, so the sign-off was NOT locked. Your signature and form are unchanged - please try again.", "error");
      return;
    }
    if (state.autosaveTimer) { clearTimeout(state.autosaveTimer); state.autosaveTimer = null; }
    // (1) make sure the latest draft is stored (also proves storage works)
    try { await persistJob(job, { silent: true }); }
    catch (err) { toast("The sign-off could not be saved, so it was NOT locked. Please keep this screen open and try again.", "error"); return; }

    // (2) immutable snapshot + lock
    const snapshot = {
      version: 1,
      content,
      signaturePng: job.signoff.sig.png,
      approvalText: nfApprovalText(content),
      lockedAt: nowStamp()
    };
    const hash = await nfSha256Hex(nfSnapshotCanonical(snapshot));
    lockedJob = JSON.parse(JSON.stringify(job));
    lockedJob.fields = Object.assign({}, job.fields, {
      todayDate: content.todayDate, installerName: content.installerName, designFirm: content.designFirm,
      workType: content.workType, product: content.product, homeowner: content.homeowner, jobsite: content.jobsite,
      printedName: content.printedName, signerRole: content.signerRole, roleDetail: content.roleDetail,
      signatureDate: content.signatureDate, comments: content.comments
    });
    lockedJob.signoff = { locked: true, lockedAt: snapshot.lockedAt, snapshot, snapshotHash: hash, pdfBase64: null, pdfFilename: "" };
    lockedJob.status = "ready";
    lockedJob.delivery = lockedJob.delivery || {};
    lockedJob.lastModified = nowStamp();
    try {
      await nfSerialized(job.id, () => NF_RAW_SAVE(lockedJob));
      const back = await NF_RAW_GET(job.id);
      if (!back || !back.signoff || back.signoff.locked !== true || back.signoff.snapshotHash !== hash) {
        throw new Error("The locked copy could not be read back from storage.");
      }
      lockedJob = back;
    } catch (err) {
      console.error("Sign-off lock failed:", err);
      lockedJob = null;
      toast("The sign-off could NOT be locked because it could not be stored on this device. Nothing was finalized - please keep this screen open and try again.", "error");
      return;
    }

    // (3) PDF from the immutable snapshot (never from editable fields)
    overlay.setStage("Creating the signed PDF\u2026", "The sign-off is locked and saved on this device.");
    await yieldToEventLoop();
    await nfEnsureSignoffPdf(lockedJob, { quiet: true });
  } finally {
    overlay.close();
    if (lockedJob) {
      state.dirty = false;
      state.route = { type: "editJob", jobId: lockedJob.id };
      toast("Sign-off locked and saved on this device. It has NOT been sent yet - tap Submit & Send.", "success");
      render();
    }
  }
}

// Builds (once) and stores the finalized PDF from the snapshot.
async function nfEnsureSignoffPdf(job, opts) {
  opts = opts || {};
  const so = job.signoff;
  if (so.pdfBase64) return true;
  try {
    const blob = nfBuildSignoffPdfBlob(so.snapshot.content, so.snapshot.signaturePng, { lockedAt: so.lockedAt, hash: so.snapshotHash, approvalText: so.snapshot.approvalText });
    const b64 = await nfBlobToBase64(blob);
    so.pdfBase64 = b64;
    so.pdfFilename = "Job_Completion_Sign-off_" + (nfSafeName(so.snapshot.content.homeowner) || "customer") + "_" + (so.snapshot.content.signatureDate || nfTodayIso()) + ".pdf";
    job.lastModified = nowStamp();
    await MwtDB.saveJob(job); // guard allows adding the missing PDF once
    const back = await NF_RAW_GET(job.id);
    if (!back || !back.signoff || !back.signoff.pdfBase64) throw new Error("The PDF could not be stored.");
    return true;
  } catch (err) {
    so.pdfBase64 = null;
    console.error("Sign-off PDF failed:", err);
    if (!opts.quiet) toast("Could not create the signed PDF. The sign-off is still locked and saved. Please try again.", "error");
    else toast("The sign-off is locked and saved, but the PDF could not be created yet. Use \"Create PDF\" to retry.", "error");
    return false;
  }
}

function nfRenderSignoffLocked(job, schema) {
  reportEmailsBaseline(job);
  const so = job.signoff;
  const c = so.snapshot.content;
  const wrap = el("div", { class: "nf-form" });
  wrap.appendChild(el("div", { class: "form-header" }, [el("h2", {}, MWT_SIGNOFF_LABEL + " \u2014 FINAL")]));
  const body = el("div", { class: "form-body" });

  body.appendChild(el("div", { class: "nf-lock-banner" },
    "\uD83D\uDD12 FINALIZED & LOCKED on " + new Date(so.lockedAt).toLocaleString() + ". This document is read-only and cannot be edited, unlocked or deleted. If more work is done later, create a new Sign-off."));
  const integrity = el("div", { class: "nf-integrity", style: "display:none;" });
  body.appendChild(integrity);
  (async () => {
    try {
      const now = await nfSha256Hex(nfSnapshotCanonical(so.snapshot));
      if (now !== so.snapshotHash) {
        integrity.textContent = "Warning: the stored copy of this sign-off does not match its checksum. Rely on the PDF that was emailed/archived.";
        integrity.style.display = "";
      }
    } catch (e) { /* ignore */ }
  })();

  if (job.status === "submitted") {
    body.appendChild(el("div", { class: "nf-status nf-status-ok" },
      "\u2713 Submitted - the server confirmed storage and email delivery" + (job.submittedAt ? " on " + new Date(job.submittedAt).toLocaleString() : "") + "."));
  } else {
    body.appendChild(el("div", { class: "nf-status nf-status-wait" },
      "Locked and saved on THIS device only. It has not been confirmed as sent or backed up. Tap Submit & Send when you have a connection - no new signature is needed."));
  }
  if (!so.pdfBase64) {
    body.appendChild(el("div", { class: "nf-status nf-status-wait" }, "The signed PDF has not been created yet. Tap \"Create PDF\" below."));
  }

  const row = (label, value) => el("div", { class: "nf-ro-row" }, [el("div", { class: "nf-ro-label" }, label), el("div", { class: "nf-ro-value" }, value || "\u2014")]);
  body.appendChild(nfSection("Job Information"));
  const box = el("div", { class: "nf-ro-box" }, [
    row("Today's Date", c.todayDate), row("Installers Name", c.installerName), row("Design Firm", c.designFirm),
    row("Type of Work Performed", c.workType), row("Product Installed and/or Serviced", c.product),
    row("Homeowners Name", c.homeowner), row(NF_JOBSITE_LABEL, c.jobsite)
  ]);
  body.appendChild(box);

  body.appendChild(nfSection("Customer Approval"));
  body.appendChild(el("div", { class: "nf-statement" }, so.snapshot.approvalText));
  body.appendChild(el("div", { class: "nf-sig-final" }, [
    el("img", { src: so.snapshot.signaturePng, alt: "Customer signature", class: "nf-sig-img" })
  ]));
  body.appendChild(el("div", { class: "nf-ro-box" }, [
    row("Customer Printed Name", c.printedName), row("Signed by (role)", nfSignerLabel(c)), row("Signature Date", c.signatureDate),
    row("Additional Comments / Notes", c.comments)
  ]));

  body.appendChild(nfSection("Send This Report To"));
  body.appendChild(el("div", { class: "help-text", style: "margin:-6px 0 10px;" },
    "These can be changed to resend the SAME signed PDF. They are not part of the signed document. Matthew Kandl always receives it."));
  body.appendChild(nfSignoffEmailGrid(job));

  const bar = el("div", { class: "action-bar" });
  bar.appendChild(el("button", {
    class: "btn btn-navy",
    onclick: async () => {
      if (!so.pdfBase64) { await nfRetryPdf(job); return; }
      await showPdfDocument(nfBase64ToBlob(so.pdfBase64), { title: "Finalized Sign-off PDF" });
    }
  }, so.pdfBase64 ? "\uD83D\uDCC4  Preview Finalized PDF" : "\uD83D\uDCC4  Create PDF"));
  bar.appendChild(el("div", { class: "spacer" }));
  bar.appendChild(el("button", {
    class: "btn btn-primary",
    onclick: () => nfSignoffConfirmSend(job)
  }, job.status === "submitted" ? "\u2709  Resend Same PDF" : "\u2713  Submit & Send"));
  body.appendChild(bar);
  wrap.appendChild(body);
  return wrap;
}

async function nfRetryPdf(job) {
  const overlay = showPreparingPdfOverlay();
  await yieldToEventLoop();
  let ok = false;
  try { ok = await nfEnsureSignoffPdf(job); } finally { overlay.close(); }
  if (ok) { toast("Signed PDF created.", "success"); render(); }
}

function nfSignoffConfirmSend(job) {
  const emailErr = nfCheckEmails(job);
  if (emailErr) { toast(emailErr, "error"); return; }
  const go = () => nfNeedDesignerConfirm(job, () => nfSignoffSend(job));
  if (job.status === "submitted") {
    openModal({
      title: "Resend this signed sign-off?",
      body: "The original signed PDF will be emailed again to Matthew Kandl, the designer and any additional recipients shown. The signed content is not changed.",
      confirmLabel: "Resend Same PDF",
      confirmClass: "btn-primary",
      onConfirm: () => { setTimeout(go, 0); }
    });
    return;
  }
  openModal({
    title: "Submit this signed sign-off?",
    body: "The finalized PDF will be archived on the server and emailed to Matthew Kandl" + (getDesignerEmail(job) ? ", the designer" : "") + " and any additional recipients.",
    confirmLabel: "Submit & Send",
    confirmClass: "btn-primary",
    onConfirm: () => { setTimeout(go, 0); }
  });
}

async function nfSignoffSend(job) {
  const so = job.signoff;
  if (!so || !so.locked) return;
  const isResend = job.status === "submitted";
  if (isResend && !(job.delivery && job.delivery.pendingResendId)) {
    job.delivery = Object.assign({}, job.delivery, { pendingResendId: uid() });
  }
  try { await persistJob(job, { silent: true }); }
  catch (err) { toast("Delivery settings could not be saved on this device. Please try again.", "error"); return; }

  if (!navigator.onLine) {
    toast("No internet connection. The signed sign-off is locked and saved on this device, and NOT yet sent. Please submit when a connection is available.", "error");
    return;
  }
  const overlay = showPreparingPdfOverlay();
  overlay.setStage("Sending\u2026", "Please keep the app open until the submission is complete.");
  await yieldToEventLoop();
  try {
    if (!so.pdfBase64) {
      overlay.setStage("Creating the signed PDF\u2026", "Built from the locked snapshot.");
      const ok = await nfEnsureSignoffPdf(job);
      if (!ok) return;
      overlay.setStage("Sending\u2026", "Please keep the app open until the submission is complete.");
    }
    const c = so.snapshot.content;
    const subject = MWT_SIGNOFF_LABEL + " \u2013 " + (c.homeowner || c.designFirm || "Customer");
    const common = {
      installerToken: getDeviceToken(),
      submissionId: job.submissionId,
      designerEmail: getDesignerEmail(job),
      additionalEmails: getAdditionalEmails(job).valid
    };
    let bodyObj;
    if (!isResend) {
      bodyObj = Object.assign({}, common, {
        action: "submit", subject, filename: so.pdfFilename || "Job_Completion_Sign-off.pdf",
        jobName: computeDisplayName(job), formType: MWT_SIGNOFF_LABEL,
        designFirm: c.designFirm, sidemark: c.homeowner, projectNumber: "",
        pdfBase64: so.pdfBase64
      });
    } else {
      bodyObj = Object.assign({}, common, {
        action: "resendSignoff", resendId: job.delivery.pendingResendId, subject: subject + " (resent)"
      });
    }
    let payload;
    try { payload = await postToBackendWithRetry(bodyObj, { timeoutMs: 60000 }); }
    catch (err) {
      console.error("Sign-off send failed:", err);
      toast((err && err.transient ? "The server is temporarily not responding." : "The sign-off could not be sent.") + " It is still locked and saved on this device, and NOT yet confirmed as sent. Please try again.", "error");
      return;
    }
    if (payload && payload.success) {
      job.status = "submitted";
      job.submittedAt = job.submittedAt || nowStamp();
      job.delivery = Object.assign({}, job.delivery, { pendingResendId: null, lastSentAt: nowStamp() });
      rememberReportEmailsFromJob(job);
      try { await persistJob(job, { silent: true }); toast(isResend ? "Resent successfully." : "Submitted successfully.", "success"); }
      catch (err) { toast("The server confirmed it, but this tablet could not record that locally. The signed document itself is unchanged.", "error"); }
      render();
    } else {
      console.error("Sign-off send failed:", payload && payload.error);
      toast((payload && payload.error ? payload.error + " " : "") + "It is still locked and saved on this device, and NOT yet confirmed as sent. Please try again.", "error");
    }
  } finally {
    overlay.close();
  }
}

// ---------------------------------------------------------------
// Public surface used by app.js
// ---------------------------------------------------------------

window.MwtNewForms = {
  ONSITE_ID: MWT_ONSITE_FORM_ID,
  SIGNOFF_ID: MWT_SIGNOFF_FORM_ID,
  renderForm(job, schema, opts) {
    if (schema.id === MWT_SIGNOFF_FORM_ID) return nfRenderSignoffForm(job, schema, opts);
    nfEnsureOnsite(job);
    if (opts && opts.isNew && !job.fields.serviceDate) job.fields.serviceDate = nfTodayIso();
    return nfRenderOnsiteForm(job, schema);
  },
  displayName(job) {
    const f = job.fields || {};
    const who = nfVal(f.homeowner) || nfVal(f.designFirm);
    if (job.formType === MWT_SIGNOFF_FORM_ID) return "Sign-off \u2013 " + (who || "Untitled");
    return "On-site \u2013 " + ([nfVal(f.designFirm), nfVal(f.homeowner)].filter(Boolean).join(" \u2013 ") || "Untitled");
  },
  isLocked: nfIsLockedSignoff,
  dashboardTiles() {
    return [
      el("button", { class: "dash-tile", onclick: () => goTo({ type: "newJob", formId: MWT_ONSITE_FORM_ID }) }, [
        el("div", { class: "tile-icon" }, "\uD83D\uDCDD"), el("h3", {}, MWT_ONSITE_LABEL), el("p", {}, "Work performed report - one per project")
      ]),
      el("button", { class: "dash-tile", onclick: () => goTo({ type: "newJob", formId: MWT_SIGNOFF_FORM_ID }) }, [
        el("div", { class: "tile-icon" }, "\u270D\uFE0F"), el("h3", {}, MWT_SIGNOFF_LABEL), el("p", {}, "Customer approval with signature")
      ])
    ];
  },
  sidebarButtons(activeFormId) {
    return [
      [MWT_ONSITE_FORM_ID, MWT_ONSITE_LABEL],
      [MWT_SIGNOFF_FORM_ID, MWT_SIGNOFF_LABEL]
    ].map(([id, label]) => el("button", {
      class: "nav-item" + (state.route.type === "newJob" && state.route.formId === id ? " active" : ""),
      onclick: () => { closeSidebarMobile(); goTo({ type: "newJob", formId: id }); }
    }, "+ " + label));
  }
};
