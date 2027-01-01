/* ============================================================
   MWT Installer Order Manager - app.js
   ============================================================ */

const state = {
  route: { type: "dashboard" },
  jobsCache: [],
  currentJob: null,
  currentSchema: null,
  dirty: false,
  autosaveTimer: null,
  sidebarFilter: ""
};

// ---------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------

function uid() {
  return "job_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
}

function nowStamp() {
  return new Date().toISOString();
}

function fmtTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  Object.entries(attrs).forEach(([k, v]) => {
    if (k === "class") node.className = v;
    else if (k === "html") node.innerHTML = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined) node.setAttribute(k, v);
  });
  (Array.isArray(children) ? children : [children]).forEach((c) => {
    if (c === null || c === undefined) return;
    node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  });
  return node;
}

function toast(msg, kind) {
  const host = document.getElementById("toast-host");
  const t = el("div", { class: "toast" + (kind ? " " + kind : "") }, msg);
  host.appendChild(t);
  setTimeout(() => t.remove(), 4200);
}

function escapeHtml(s) {
  return (s || "").toString().replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------------------------------------------------------------
// Job model helpers
// ---------------------------------------------------------------

function blankJob(formType) {
  const schema = getFormSchema(formType);
  const job = {
    id: uid(),
    formType,
    displayName: "",
    manualName: "",
    status: "draft",
    createdAt: nowStamp(),
    lastModified: nowStamp(),
    submittedAt: null,
    revision: 0,
    projectNumber: "",
    // A stable identifier for this job's eventual submission, generated
    // once and reused across retries so the backend can tell "the same
    // submit, retried" apart from "a genuinely new submission" - this is
    // what prevents a duplicate email/archive if a response is lost and
    // the installer taps Submit & Send again.
    submissionId: uid(),
    fields: {},
    lineItems: [],
    motorization: {},
    attachments: []
  };
  if (schema.lineItems) {
    job.lineItems.push(makeBlankRow(schema.lineItems.columns));
  }
  return job;
}

function makeBlankRow(columns) {
  const row = { photos: [] };
  columns.forEach((c) => (row[c.id] = ""));
  return row;
}

// v46: Recent Jobs folders - exact names, in this order, keyed by the existing
// form identifiers. Jobs of any other type (e.g. Service / Retrofit / Cut-Down
// Request, or unknown types) are not in a folder and stay in the general list.
const MWT_RECENT_FOLDERS = [
  { id: "blinds-shades", label: "Blinds and Shades Measurements" },
  { id: "drapery", label: "Drapery Measurements" },
  { id: "onsite-description", label: "On-Site Project Descriptions" },
  { id: "signoff", label: "Job Sign-Offs" }
];

// v46: the two measurement forms were renamed. Submissions stored on the
// server before the rename carry the old label in their formType column;
// show them under the new name (the stored record itself is never changed).
const MWT_LEGACY_FORM_LABELS = {
  "Blinds & Shades Order": "Blinds and Shades Measurements",
  "Blinds & Shades Order Form": "Blinds and Shades Measurements",
  "Drapery Order": "Drapery Measurements",
  "Drapery Order Form": "Drapery Measurements"
};
function mwtFormTypeDisplay(v) {
  const key = String(v === null || v === undefined ? "" : v);
  return Object.prototype.hasOwnProperty.call(MWT_LEGACY_FORM_LABELS, key) ? MWT_LEGACY_FORM_LABELS[key] : v;
}

// Admin only. The existing listSubmissions endpoint filters by the exact
// stored label BEFORE sorting and paging. Each renamed type therefore has
// separate sorted result sets. Read the prefixes needed for the requested
// page, combine by date, then paginate once. No submission is rewritten.
async function mwtListByForm(query, options) {
  const request = (body) => postToBackendWithRetry(body, options);
  const former = Object.keys(MWT_LEGACY_FORM_LABELS).filter(k => MWT_LEGACY_FORM_LABELS[k] === query.formType);
  if (!former.length) return request(query);

  const first = (query.page - 1) * query.pageSize;
  const end = first + query.pageSize;
  const pageSize = Math.min(50, end);
  const groups = await Promise.all([query.formType, ...former].map(async formType => {
    const rows = [];
    let total = 0;
    for (let page = 1; ; page++) {
      const part = await request({ ...query, formType, page, pageSize });
      if (!part || !part.success) return { errorResponse: part || {success:false} };
      total = Number(part.total);
      if (!Array.isArray(part.rows) || !Number.isSafeInteger(total) || total < 0 ||
          (!part.rows.length && rows.length < Math.min(total, end))) {
        return { errorResponse: {success:false, error:"Could not load the complete results. Please try again."} };
      }
      rows.push(...part.rows);
      if (rows.length >= Math.min(total, end)) return { rows, total };
    }
  }));
  const failed = groups.find(g => g.errorResponse);
  if (failed) return failed.errorResponse;
  const merged = groups.flatMap(g => g.rows);
  const time = r => new Date(r.timestamp).getTime() || 0;
  merged.sort((a, b) => time(b) - time(a));
  return { success: true, rows: merged.slice(first, end), total: groups.reduce((sum, g) => sum + g.total, 0),
    page: query.page, pageSize: query.pageSize };
}


function computeDisplayName(job) {
  // On-site Project Description / Job Completion Sign-off (js/newforms.js)
  if ((job.formType === "onsite-description" || job.formType === "signoff") && window.MwtNewForms) return window.MwtNewForms.displayName(job);
  const f = job.fields || {};
  const end = f.contact || f.endUserFirstLast || "";
  const firm = f.designFirm || "";
  const sidemark = f.sidemark || "";

  // Normalizes job.projectNumber into its final "MWT ..." prefix form.
  // If the installer already typed "MWT" (with or without a following
  // space/dash) into the Project # field itself, that leading "MWT" is
  // stripped first so the prefix is never doubled into "MWT MWT
  // 23778m". If the field is literally just "MWT" with nothing else,
  // it's left as-is rather than re-adding another "MWT ".
  let projNum = "";
  if (job.projectNumber) {
    const raw = String(job.projectNumber).trim();
    const stripped = raw.replace(/^mwt\s*-?\s*/i, "").trim();
    projNum = stripped ? "MWT " + stripped : raw;
  }

  if (job.manualName && job.manualName.trim()) {
    const manual = job.manualName.trim();
    // No project number: preserve the exact previous behavior - the
    // manual Job Name alone, untouched.
    if (!projNum) return manual;
    // Don't prepend the prefix again if the manual name already starts
    // with this exact "MWT 23778m" prefix (case-insensitive).
    if (manual.toLowerCase().startsWith(projNum.toLowerCase())) return manual;
    return projNum + " \u2013 " + manual;
  }

  // Order: Design Firm first, then Sidemark (falling back to end-user
  // contact name if no sidemark) - e.g. "MWT \u2013 Kandl", never reversed.
  const parts = [];
  if (firm) parts.push(firm);
  if (sidemark) parts.push(sidemark);
  else if (end) parts.push(end);
  let name = parts.join(" \u2013 ");
  if (projNum) name = name ? projNum + " \u2013 " + name : projNum;
  return name || "Untitled Job";
}

// Email subject ONLY - always "Design Firm - Sidemark" built straight
// from the entered field values, e.g. "MWT \u2013 Kandl". Deliberately
// ignores job.manualName and never appends the form name, per Matthew's
// correction - ONLY used for the Submit & Send email subject, not for
// Saved Jobs, the sidebar, or the PDF's own "Job Name" line (those all
// still use computeDisplayName() above, unchanged).
function buildEmailSubject(job) {
  const f = job.fields || {};
  const firm = (f.designFirm || "").trim();
  const sidemark = (f.sidemark || "").trim();
  if (firm && sidemark) return firm + " \u2013 " + sidemark;
  if (firm) return firm;
  if (sidemark) return sidemark;
  // Fallback for forms with no Design Firm / Sidemark fields (e.g.
  // Service / Retrofit / Cut-Down) - keeps the email subject meaningful
  // rather than blank.
  return computeDisplayName(job);
}

async function refreshJobsCache() {
  // Lightweight - never hydrates photo Base64 data, just the fields the
  // sidebar/Dashboard/Saved Jobs list actually need. Fine to call from
  // less-frequent flows (initial load, Import, Duplicate, Delete); the
  // hot path (every Save) bypasses this entirely - see updateJobInCache().
  state.jobsCache = await MwtDB.getAllJobSummaries();
  state.jobsCache.sort((a, b) => (b.lastModified || "").localeCompare(a.lastModified || ""));
}

// Strips heavy photo dataUrl (and the internal-only _assetHydrated
// marker) from a full, in-memory job object, producing the same
// lightweight shape MwtDB.getAllJobSummaries() returns - used to patch
// state.jobsCache in place after a save, without any further IndexedDB
// read.
function summarizeJobForCache(job) {
  const summary = { ...job };
  summary.lineItems = (job.lineItems || []).map((row) => {
    if (!row.photos || !row.photos.length) return row;
    return { ...row, photos: row.photos.map(({ dataUrl, _assetHydrated, ...rest }) => rest) };
  });
  if (job.attachments && job.attachments.length) {
    summary.attachments = job.attachments.map(({ dataUrl, _assetHydrated, ...rest }) => rest);
  }
  return summary;
}

// Updates ONLY this one job's entry in the in-memory sidebar cache -
// this is what replaces re-reading every full job (photos included)
// from IndexedDB after every single save, which was the actual cause
// of large jobs (173 lines, ~40 photos) freezing the app on Save.
function updateJobInCache(job) {
  const summary = summarizeJobForCache(job);
  const idx = state.jobsCache.findIndex((j) => j.id === job.id);
  if (idx === -1) {
    state.jobsCache.unshift(summary);
  } else {
    state.jobsCache[idx] = summary;
  }
  state.jobsCache.sort((a, b) => (b.lastModified || "").localeCompare(a.lastModified || ""));
}

// ---------------------------------------------------------------
// Save serialization/coalescing
//
// A single job's saves are never allowed to run concurrently against
// each other - if a save is already in flight when another is
// requested (autosave firing again, Manual Save, Submit, a fast
// double-tap), the new request does NOT start a second overlapping
// IndexedDB write. Instead it's coalesced into exactly ONE follow-up
// save that runs once the current one finishes, always using
// whatever the LATEST in-memory job state is at that moment (since the
// job object itself is mutated in place, any reference to it already
// reflects the newest edits by the time the follow-up actually runs).
// This is never an unbounded queue - only ever at most one pending
// follow-up - and every caller genuinely awaits the save that actually
// contains their edits, never resolving early.
//
// This state is keyed by job.id, so saves for DIFFERENT jobs are
// completely independent - a Job B save (e.g. the installer opening a
// different job while Job A's save is still running) can never replace
// or cancel Job A's own pending follow-up save. Each job tracked here
// gets its own { inFlight, pendingArgs, pendingPromise } entry; the
// entry is removed once that job has no in-flight or pending save left,
// so this never grows unboundedly across a long session touching many
// jobs.
// ---------------------------------------------------------------
const _saveStateByJobId = new Map();

function _getSaveState(jobId) {
  let s = _saveStateByJobId.get(jobId);
  if (!s) {
    s = { inFlight: null, pendingArgs: null, pendingPromise: null };
    _saveStateByJobId.set(jobId, s);
  }
  return s;
}

async function persistJob(job, opts = {}) {
  const s = _getSaveState(job.id);

  if (s.inFlight) {
    // Coalesce: remember only the LATEST job/opts as this job's one
    // pending follow-up save (never an unbounded queue for this job),
    // and give this caller back a promise that resolves once THAT
    // follow-up save actually completes - shared by any other caller
    // for this SAME job arriving during the same window, so everyone
    // genuinely waits for the latest state to be persisted. A save for
    // any OTHER job.id uses its own entirely separate state and is
    // never affected by this.
    s.pendingArgs = { job, opts };
    if (!s.pendingPromise) {
      s.pendingPromise = s.inFlight
        .catch(() => { /* the CURRENT save's own failure must not block the follow-up from being attempted */ })
        .then(() => {
          const args = s.pendingArgs;
          s.pendingArgs = null;
          s.pendingPromise = null;
          if (!args) return;
          return persistJob(args.job, args.opts);
        });
    }
    return s.pendingPromise;
  }

  s.inFlight = doPersistJobOnce(job, opts);
  try {
    return await s.inFlight;
  } finally {
    s.inFlight = null;
    // Clean up once this job is fully idle (no in-flight, no pending
    // follow-up) - safe here since any concurrent caller for this same
    // job.id would already have synchronously set s.pendingArgs/
    // s.pendingPromise before this point (see the coalescing branch
    // above), so this check can never race past a genuinely pending
    // follow-up.
    if (!s.pendingArgs && !s.pendingPromise) {
      _saveStateByJobId.delete(job.id);
    }
  }
}

// Per-job "edit revision" counter - every scheduleAutosave() call for a
// job bumps its revision. An autosave/Manual Save captures the revision
// current AT THE MOMENT it was scheduled; after its persistJob() call
// completes, it may only touch the shared dirty flag / top-bar
// indicator if that captured revision is STILL the latest one for that
// job. This is what stops an OLDER save (Autosave #1) that finishes
// AFTER a newer edit (which scheduled Autosave #2) from incorrectly
// flipping "Unsaved changes" back to "Saved" - the newer edit's own
// revision bump makes the older save's completion recognizably stale,
// even though it's for the exact same job. Works alongside (not
// instead of) the existing per-job save queue/coalescing and the
// existing different-job protection below.
const _editRevisionByJobId = new Map();

function _bumpEditRevision(jobId) {
  const next = (_editRevisionByJobId.get(jobId) || 0) + 1;
  _editRevisionByJobId.set(jobId, next);
  return next;
}

function _latestEditRevision(jobId) {
  return _editRevisionByJobId.get(jobId) || 0;
}

// Diagnostic logging only for a failed save: error name/message, job id,
// photo count and approximate photo payload size (sum of dataUrl string
// lengths). Deliberately logs no field values, names, addresses or
// photo contents. Never throws.
function logSaveFailureDetails(job, err) {
  try {
    let photos = 0, unsavedPhotos = 0, approxBytes = 0;
    const count = (p) => {
      if (!p || !p.id) return;
      photos++;
      if (p.dataUrl) { approxBytes += p.dataUrl.length; if (!p._assetHydrated) unsavedPhotos++; }
    };
    (job.lineItems || []).forEach((row) => (row.photos || []).forEach(count));
    (job.attachments || []).forEach(count);
    console.error("Save failure details:", {
      errorName: err && err.name,
      errorMessage: err && err.message,
      recoverySnapshotSaved: err && err.recoverySaved,
      jobId: job && job.id,
      lineItems: (job.lineItems || []).length,
      photos,
      photosNotYetStored: unsavedPhotos,
      approxPhotoMB: Math.round(approxBytes / 1048576 * 10) / 10
    });
  } catch (e) { /* diagnostics must never affect saving */ }
}

async function doPersistJobOnce(job, opts) {
  job.lastModified = nowStamp();
  job.displayName = computeDisplayName(job);
  // The top-bar Save indicator is shared/global UI, but a save can
  // complete well after the installer has navigated to a DIFFERENT
  // job (an autosave that was already awaiting IndexedDB, or this
  // same navigation's own background flush-save). This save's
  // completion must never visually claim THAT other, currently
  // displayed job was saved (or failed) - only touch the indicator if
  // the job this save is actually for is still the one on screen.
  const isStillActiveJob = () => state.currentJob && state.currentJob.id === job.id;
  // Additionally, even for the SAME job, this save's completion must
  // only touch the indicator if no NEWER edit has happened since this
  // particular save was scheduled - opts.editRevision is only passed by
  // callers (autosave, Manual Save) that participate in this check;
  // callers that don't pass it (Preview/Submit's own silent persists)
  // are unaffected, preserving their existing behavior exactly.
  const isStillLatestRevision = () => opts.editRevision === undefined || _latestEditRevision(job.id) === opts.editRevision;
  const canUpdateSharedUi = () => isStillActiveJob() && isStillLatestRevision();
  try {
    await MwtDB.saveJob(job);
  } catch (err) {
    // Save/autosave failure: never claim Saved, never touch the
    // in-memory job beyond the two harmless fields already set above,
    // never navigate away or reload, never discard the current form
    // data - the installer's edits stay exactly as they are on screen
    // and in state.currentJob.
    console.error("Save failed:", err);
    logSaveFailureDetails(job, err);
    if (canUpdateSharedUi()) {
      setSaveIndicator("error");
    }
    if (!opts.silent) {
      // db.js tags err.recoverySaved === true only when the lightweight
      // measurements recovery snapshot genuinely committed before the full
      // save failed. Only then is it accurate to say measurements were
      // kept; the indicator above still shows the error state (the full
      // job, including photos, was NOT saved), and the failure is still
      // thrown below exactly as before.
      if (err && err.recoverySaved === true) {
        const storageFull = err.name === "QuotaExceededError" || /quota|storage.*full/i.test(String(err.message || ""));
        toast(
          storageFull
            ? "Measurements and job information were saved, but photos could not be stored because device storage is full. Please keep the app open until photos are backed up."
            : "Measurements and job information were saved to a recovery copy, but the full save (including photos) did not complete. Please keep the app open until photos are backed up.",
          "error"
        );
      } else {
        toast("This job could not be saved. Please keep this job open and do not close or refresh the app.", "error");
      }
    }
    throw err;
  }
  // The save genuinely succeeded: only now learn reusable Designer /
  // Design Firm / Product Name / line-item values from it. Best-effort and
  // fully wrapped inside - can never change the outcome of this save.
  learnAutocompleteFromSavedJob(job);
  updateJobInCache(job);
  renderSidebar();
  if (!opts.silent && canUpdateSharedUi()) {
    setSaveIndicator("saved");
  }
}

function scheduleAutosave() {
  state.dirty = true;
  setSaveIndicator("unsaved");
  if (state.autosaveTimer) clearTimeout(state.autosaveTimer);
  // Captures WHICH job this particular autosave belongs to, and this
  // edit's revision number for that job. clearTimeout() above only
  // prevents a timer that hasn't fired yet from firing - it cannot
  // cancel an autosave whose callback has already started and is
  // currently awaiting IndexedDB. That's true whether the installer
  // has since navigated to a different job (handled by
  // isStillActiveJob() above) OR made a further edit to this SAME job
  // (handled by the revision check below) - either way, a stale
  // completion must never clear the dirty flag out from under newer,
  // still-unsaved work.
  const scheduledJob = state.currentJob;
  const scheduledRevision = _bumpEditRevision(scheduledJob.id);
  state.autosaveTimer = setTimeout(async () => {
    if (!scheduledJob) return;
    collectFormData();
    try {
      await persistJob(scheduledJob, { editRevision: scheduledRevision });
      // Only clear the shared dirty flag if the installer is STILL
      // looking at this SAME job AND no newer edit (which would have
      // bumped the revision further and scheduled its own follow-up
      // autosave) has happened since THIS autosave was scheduled - if
      // either isn't true, this completion is stale and must not
      // falsely mark newer, still-unsaved edits as already saved.
      if (state.currentJob === scheduledJob && _latestEditRevision(scheduledJob.id) === scheduledRevision) {
        state.dirty = false;
      }
    } catch (err) {
      // persistJob() already surfaced a visible error and left the
      // save indicator in its error state (guarded the same way, via
      // doPersistJobOnce's own canUpdateSharedUi() check above) -
      // state.dirty intentionally stays true so nothing here pretends
      // the save succeeded. The in-memory job is untouched either way.
    }
  }, 1200);
}

function setSaveIndicator(mode) {
  const indEl = document.getElementById("save-indicator");
  if (!indEl) return;
  indEl.classList.remove("saved", "unsaved", "error");
  if (mode === "saved") {
    indEl.classList.add("saved");
    indEl.textContent = "Saved \u2713  \u00b7  Last saved " + new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  } else if (mode === "unsaved") {
    indEl.classList.add("unsaved");
    indEl.textContent = "Unsaved changes\u2026";
  } else if (mode === "error") {
    indEl.classList.add("error");
    indEl.textContent = "Could not save \u2013 please keep this open";
  } else {
    indEl.textContent = "";
  }
}

// ---------------------------------------------------------------
// Routing
// ---------------------------------------------------------------

function goTo(route) {
  if (state.autosaveTimer) {
    clearTimeout(state.autosaveTimer);
    if (state.currentJob && state.dirty) {
      collectFormData();
      // Fire-and-forget, matching existing navigation behavior - but
      // guarded so a save failure here (already surfaced to the
      // installer via setSaveIndicator/toast inside persistJob) doesn't
      // produce an unhandled promise rejection.
      persistJob(state.currentJob, { silent: true }).catch(() => { /* already surfaced */ });
    }
  }
  state.route = route;
  render();
}

async function render() {
  const content = document.getElementById("content");
  content.innerHTML = "";
  state.currentJob = null;
  state.currentSchema = null;

  if (state.route.type === "dashboard") {
    content.appendChild(await renderDashboard());
  } else if (state.route.type === "newJob") {
    const job = blankJob(state.route.formId);
    try {
      await persistJob(job, { silent: true }); // save immediately so it shows in Saved Jobs right away
    } catch (err) {
      // persistJob() already surfaced a clear, visible error - still
      // show the form below so the installer isn't stuck on a blank
      // screen and can keep working / retry Save themselves. The job
      // simply won't appear in Saved Jobs until a save actually
      // succeeds.
    }
    // Switch the route to editJob for this new job's id so that any later
    // re-render (e.g. after Submit, or Save) edits THIS job instead of
    // creating another blank one every time render() runs.
    state.route = { type: "editJob", jobId: job.id };
    state.currentJob = job;
    state.currentSchema = getFormSchema(job.formType);
    content.appendChild(renderJobForm(job, state.currentSchema, { isNew: true }));
  } else if (state.route.type === "editJob") {
    const job = await MwtDB.getJob(state.route.jobId);
    if (!job) {
      toast("That job could not be found - it may have been deleted.", "error");
      goTo({ type: "dashboard" });
      return;
    }
    state.currentJob = job;
    state.currentSchema = getFormSchema(job.formType);
    primeAutocompleteLearning(job); // values already in this opened job are not "newly typed"
    content.appendChild(renderJobForm(job, state.currentSchema, { isNew: false }));
  } else if (state.route.type === "savedJobs") {
    content.appendChild(await renderSavedJobsList(state.route.filterStatus || null));
  } else if (state.route.type === "itineraryHome") {
    await renderItineraryHomeRoute(content);
  } else if (state.route.type === "itineraryEditor") {
    content.appendChild(await renderItineraryEditorRoute(state.route.itineraryId));
  } else if (state.route.type === "itineraryList") {
    content.appendChild(await renderItineraryListRoute());
  }

  document.getElementById("topbar-title").textContent = topbarTitle();
  renderSidebar();
  window.scrollTo(0, 0);
}

function topbarTitle() {
  if (state.route.type === "dashboard") return "Dashboard";
  if (state.route.type === "newJob") return "New " + (getFormSchema(state.route.formId)?.label || "Job");
  if (state.route.type === "editJob") return state.currentJob ? computeDisplayName(state.currentJob) : "Job";
  if (state.route.type === "savedJobs") return "Saved Jobs";
  if (state.route.type === "itineraryHome" || state.route.type === "itineraryEditor") return "Weekly Itinerary";
  if (state.route.type === "itineraryList") return "Weekly Itineraries";
  return "MWT Installer";
}

// ---------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------

function renderSidebar() {
  const nav = document.getElementById("sidebar-nav");
  nav.innerHTML = "";

  const newGroup = el("div", { class: "nav-group" }, [
    el("h4", {}, "New Job")
  ]);
  MWT_FORM_SCHEMAS.forEach((schema) => {
    if (schema.custom) return; // On-site / Sign-off get their own entries below
    const btn = el(
      "button",
      {
        class: "nav-item" + (state.route.type === "newJob" && state.route.formId === schema.id ? " active" : ""),
        onclick: () => { closeSidebarMobile(); goTo({ type: "newJob", formId: schema.id }); }
      },
      "+ " + schema.shortLabel
    );
    newGroup.appendChild(btn);
  });
  // Weekly Itinerary - a special workflow, not a form schema, so it's
  // added directly here rather than coming from the MWT_FORM_SCHEMAS
  // loop above. Defined in js/itinerary.js.
  newGroup.appendChild(
    el("button", {
      class: "nav-item" + (state.route.type === "itineraryHome" || state.route.type === "itineraryEditor" ? " active" : ""),
      onclick: () => { closeSidebarMobile(); goTo({ type: "itineraryHome" }); }
    }, "+ Weekly Itinerary")
  );
  // On-site Project Description + Job Completion Sign-off (js/newforms.js)
  if (window.MwtNewForms) window.MwtNewForms.sidebarButtons().forEach((b) => newGroup.appendChild(b));
  nav.appendChild(newGroup);

  const dashBtn = el(
    "button",
    { class: "nav-item" + (state.route.type === "dashboard" ? " active" : ""), onclick: () => { closeSidebarMobile(); state.recentFolder = null; goTo({ type: "dashboard" }); } },
    "\u2302 Dashboard"
  );
  const savedGroup = el("div", { class: "nav-group" }, [
    el("h4", {}, "Saved Jobs"),
    el("div", { class: "search-box" }, el("input", {
      type: "text",
      placeholder: "Search saved jobs\u2026",
      value: state.sidebarFilter,
      oninput: (e) => { state.sidebarFilter = e.target.value; renderSidebarJobList(); }
    }))
  ]);
  const jobList = el("div", { id: "sidebar-job-list" });
  savedGroup.appendChild(jobList);

  // Weekly Itineraries - a lightweight link to the itinerary list,
  // mirroring "Saved Jobs" above but for the separate itineraries
  // store (js/itinerary.js). Kept as its own small group rather than
  // merged into Saved Jobs since itineraries are a different record
  // type entirely.
  const itineraryGroup = el("div", { class: "nav-group" }, [
    el("h4", {}, "Weekly Itineraries"),
    el("button", {
      class: "nav-item" + (state.route.type === "itineraryList" ? " active" : ""),
      onclick: () => { closeSidebarMobile(); goTo({ type: "itineraryList" }); }
    }, "\uD83D\uDDD3\uFE0F View All Itineraries")
  ]);

  nav.prepend(dashBtn);
  nav.appendChild(savedGroup);
  nav.appendChild(itineraryGroup);
  nav.appendChild(renderBackupGroup());

  // Account/Log Out renders into the dedicated, always-visible sidebar
  // footer (see index.html #sidebar-footer + .sidebar-footer CSS) -
  // NOT into the scrolling nav above. This is the actual fix for Log
  // Out being pushed out of reach on smaller iPhones: the footer never
  // scrolls away, regardless of how much content (many Saved Jobs,
  // etc.) is above it in the scrollable region.
  const footer = document.getElementById("sidebar-footer");
  if (footer) {
    footer.innerHTML = "";
    footer.appendChild(renderAccountGroup());
  }

  renderSidebarJobList();
}

// ---------------------------------------------------------------
// Backup: Export / Import saved jobs as a single JSON file.
// Purely local file I/O - does not change the offline architecture
// or require any server/account.
// ---------------------------------------------------------------

function renderBackupGroup() {
  const group = el("div", { class: "nav-group" }, [el("h4", {}, "Backup")]);
  group.appendChild(
    el("button", { class: "nav-item", onclick: exportBackup }, "\u2B07 Export Backup")
  );
  const importInput = el("input", {
    type: "file",
    accept: "application/json,.json",
    style: "display:none;",
    onchange: (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) handleImportFile(file);
      e.target.value = "";
    }
  });
  group.appendChild(
    el("button", { class: "nav-item", onclick: () => importInput.click() }, "\u2B06 Import Backup")
  );
  group.appendChild(importInput);
  // Extra safety net specifically for big photo-heavy jobs: saves every
  // measurement/note/field but leaves photos out entirely, so it stays
  // small and reliable even when a job's photos are making storage
  // tight. Does not replace the full backup above.
  group.appendChild(
    el("button", { class: "nav-item", onclick: exportMeasurementsBackup }, "\u{1F4CB} Emergency Measurements Backup")
  );
  return group;
}

function renderAccountGroup() {
  const group = el("div", { class: "nav-group" }, [el("h4", {}, "Account")]);
  group.appendChild(
    el("button", {
      class: "nav-item",
      onclick: () => {
        openModal({
          title: "Log out of Installer Mode?",
          body: "This removes this iPad's Installer authorization. You'll need the 4-digit access code again to create or submit jobs on this device. Saved jobs already on this iPad are not affected.",
          confirmLabel: "Log Out",
          confirmClass: "btn-danger",
          onConfirm: logOutInstaller
        });
      }
    }, "\u23FB Log Out")
  );
  return group;
}

function logOutInstaller() {
  clearDeviceToken();
  location.reload();
}

function logOutAdmin() {
  clearAdminToken();
  location.reload();
}

async function exportBackup() {
  try {
    const jobs = await MwtDB.getAllJobs();
    if (!jobs.length) {
      toast("There are no saved jobs to back up yet.");
      return;
    }
    const payload = {
      app: "MWT Installer Order Manager",
      appVersion: MWT_CONFIG.appVersion,
      exportedAt: nowStamp(),
      jobCount: jobs.length,
      jobs
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    downloadBlob(blob, "mwt-installer-backup-" + stamp + ".json");
    toast("Backup file downloaded (" + jobs.length + " job" + (jobs.length === 1 ? "" : "s") + "). Store it somewhere safe off this tablet.", "success");
  } catch (err) {
    console.error(err);
    toast("Could not create the backup file: " + err.message, "error");
  }
}

// Extra safety net specifically for a big, photo-heavy job: exports
// every measurement/line item/field/note/motorization value and photo
// FILENAME, but never the actual photo picture data. This is
// deliberately lightweight - it uses getAllJobSummaries(), the same
// path the sidebar uses, so it never touches jobAssets at all and
// stays reliable even if photos are the thing making storage tight.
// Does not replace the full Export Backup above.
async function exportMeasurementsBackup() {
  try {
    const jobs = await MwtDB.getAllJobSummaries();

    // If a job is currently open being edited, the on-screen data may
    // be NEWER than whatever's actually persisted - this button exists
    // specifically as the escape route for when normal Save itself is
    // broken (e.g. 173 rows on screen, but IndexedDB only has the last
    // successful save at 130 rows). Capture the CURRENT in-memory job
    // directly and use it in place of (or in addition to) whatever
    // summary IndexedDB has for it. Deliberately does NOT call
    // persistJob() and does NOT require any save to succeed - and never
    // navigates, reloads, or otherwise touches the open job.
    if (state.currentJob) {
      collectFormData();
      const liveSnapshot = summarizeJobForCache(state.currentJob);
      const idx = jobs.findIndex((j) => j.id === liveSnapshot.id);
      if (idx === -1) {
        jobs.push(liveSnapshot);
      } else {
        jobs[idx] = liveSnapshot;
      }
    }

    if (!jobs.length) {
      toast("There are no saved jobs to back up yet.");
      return;
    }
    const payload = {
      app: "MWT Installer Order Manager",
      kind: "measurements-only",
      appVersion: MWT_CONFIG.appVersion,
      exportedAt: nowStamp(),
      jobCount: jobs.length,
      jobs
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    downloadBlob(blob, "mwt-installer-measurements-backup-" + stamp + ".json");
    toast(
      "Measurements backup downloaded (" + jobs.length + " job" + (jobs.length === 1 ? "" : "s") + "). " +
      "This file does NOT include photos - it only protects your measurements, notes, and other job details.",
      "success"
    );
  } catch (err) {
    console.error(err);
    toast("Could not create the measurements backup: " + err.message, "error");
  }
}

async function handleImportFile(file) {
  let payload;
  try {
    const text = await file.text();
    payload = JSON.parse(text);
  } catch (err) {
    toast("That file could not be read as a backup - make sure it's an MWT Installer backup .json file.", "error");
    return;
  }
  if (!payload || !Array.isArray(payload.jobs) || payload.app !== "MWT Installer Order Manager") {
    toast("That doesn't look like an MWT Installer backup file.", "error");
    return;
  }

  // Only .id is needed here for the overlap check - the lightweight
  // summaries path avoids hydrating every existing job's photos just to
  // show this confirmation dialog.
  const existing = await MwtDB.getAllJobSummaries();
  const existingIds = new Set(existing.map((j) => j.id));
  const overlapCount = payload.jobs.filter((j) => existingIds.has(j.id)).length;

  const summary =
    "This file contains " + payload.jobs.length + " job" + (payload.jobs.length === 1 ? "" : "s") +
    " from " + (payload.exportedAt ? new Date(payload.exportedAt).toLocaleString() : "an unknown date") + "." +
    (overlapCount ? " " + overlapCount + " of them share an ID with a job already saved on this tablet and will be OVERWRITTEN with the backup's version." : " None of them conflict with jobs already on this tablet.") +
    " Jobs already on this tablet that are NOT in the backup are left untouched. Continue?";

  openModal({
    title: "Import backup?",
    body: summary,
    confirmLabel: "Import",
    confirmClass: "btn-primary",
    onConfirm: async () => {
      let imported = 0;
      for (const job of payload.jobs) {
        if (job && job.id) {
          // Defensive: an OLD backup (from before this internal marker
          // was made non-enumerable) could still have _assetHydrated:
          // true sitting as a plain, enumerable property in its JSON,
          // which would incorrectly make saveJob() treat a photo as
          // "already stored" and skip writing it - especially dangerous
          // when importing onto a DIFFERENT/fresh tablet where nothing
          // has actually been stored yet. Strip it unconditionally
          // before saving, regardless of source, so every dataUrl in
          // the backup is always treated as real photo data that needs
          // to be written.
          (job.lineItems || []).forEach((row) => {
            (row.photos || []).forEach((p) => { if (p) delete p._assetHydrated; });
          });
          (job.attachments || []).forEach((a) => { if (a) delete a._assetHydrated; });
          await MwtDB.saveJob(job);
          imported++;
        }
      }
      await refreshJobsCache();
      renderSidebar();
      toast("Imported " + imported + " job" + (imported === 1 ? "" : "s") + " from backup.", "success");
      if (state.route.type === "dashboard" || state.route.type === "savedJobs") render();
    }
  });
}

function renderSidebarJobList() {
  const jobList = document.getElementById("sidebar-job-list");
  if (!jobList) return;
  jobList.innerHTML = "";
  const filter = state.sidebarFilter.trim().toLowerCase();
  let jobs = state.jobsCache;
  if (filter) {
    jobs = jobs.filter((j) => computeDisplayName(j).toLowerCase().includes(filter));
  }
  if (jobs.length === 0) {
    jobList.appendChild(el("div", { class: "empty-note" }, filter ? "No jobs match." : "No saved jobs yet."));
    return;
  }
  jobs.slice(0, 40).forEach((j) => {
    const active = state.route.type === "editJob" && state.route.jobId === j.id;
    const item = el(
      "button",
      {
        class: "nav-item job-item status-" + j.status + (active ? " active" : ""),
        onclick: () => { closeSidebarMobile(); goTo({ type: "editJob", jobId: j.id }); }
      },
      [
        el("span", { class: "name" }, computeDisplayName(j)),
        el("span", { class: "status-dot" })
      ]
    );
    jobList.appendChild(item);
  });
  if (state.jobsCache.length > 40) {
    jobList.appendChild(el("div", { class: "empty-note" }, "Showing 40 most recent. Use search or 'Saved Jobs' to see all."));
  }
}

function closeSidebarMobile() {
  document.getElementById("sidebar").classList.remove("open");
}

// ---------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------

async function renderDashboard() {
  await refreshJobsCache();
  const wrap = el("div", {});

  wrap.appendChild(el("h2", {}, "New Job"));
  const tiles = el("div", { class: "dash-grid" });
  MWT_FORM_SCHEMAS.forEach((schema) => {
    if (schema.custom) return; // On-site / Sign-off tiles are added after the Weekly Itinerary tile
    tiles.appendChild(
      el("button", { class: "dash-tile", onclick: () => goTo({ type: "newJob", formId: schema.id }) }, [
        el("div", { class: "tile-icon" }, "\uD83D\uDCCB"),
        el("h3", {}, schema.label),
        el("p", {}, schema.needsReview ? "Needs your review \u2013 see notes inside" : "Start a new order/measurement")
      ])
    );
  });
  wrap.appendChild(tiles);

  // Weekly Itinerary - a distinct workflow, not one of the order-form
  // schemas, so it isn't part of the MWT_FORM_SCHEMAS loop above. Added
  // as a 4th tile in the same grid so it reads as one more dashboard
  // option to installers. Defined in js/itinerary.js.
  tiles.appendChild(renderItineraryDashboardTile());
  if (window.MwtNewForms) window.MwtNewForms.dashboardTiles().forEach((t) => tiles.appendChild(t));

  const recent = state.jobsCache.slice(0, 8);
  wrap.appendChild(
    el("div", { style: "display:flex;align-items:center;justify-content:space-between;" }, [
      el("h2", {}, "Recent Jobs"),
      el("button", { class: "btn btn-outline", onclick: () => goTo({ type: "savedJobs" }) }, "View All Saved Jobs")
    ])
  );

  // v46: four automatic folders. Purely a view over the existing jobs list
  // (classified by the stored formType) - nothing is moved or rewritten.
  const folder = MWT_RECENT_FOLDERS.find((f) => f.id === state.recentFolder);
  if (folder) {
    const inFolder = state.jobsCache.filter((j) => j.formType === folder.id); // jobsCache is newest-first
    wrap.appendChild(el("div", { class: "recent-folder-head" }, [
      el("button", { class: "btn btn-outline", onclick: () => { state.recentFolder = null; render(); } }, "\u2190 All Recent Jobs"),
      el("h3", {}, "\uD83D\uDCC2 " + folder.label + " (" + inFolder.length + ")")
    ]));
    if (inFolder.length === 0) {
      wrap.appendChild(el("div", { class: "empty-state" }, [
        el("div", { class: "big" }, "\uD83D\uDCC1"),
        el("div", {}, "No " + folder.label + " saved on this device yet.")
      ]));
    } else {
      wrap.appendChild(buildJobTable(inFolder));
    }
    return wrap;
  }
  const folderGrid = el("div", { class: "recent-folders" });
  MWT_RECENT_FOLDERS.forEach((f) => {
    const count = state.jobsCache.filter((j) => j.formType === f.id).length;
    folderGrid.appendChild(el("button", {
      class: "recent-folder", type: "button", "aria-label": f.label + ", " + count + " jobs",
      onclick: () => { state.recentFolder = f.id; render(); }
    }, [
      el("span", { class: "recent-folder-icon" }, "\uD83D\uDCC1"),
      el("span", { class: "recent-folder-name" }, f.label),
      el("span", { class: "recent-folder-count" }, String(count))
    ]));
  });
  wrap.appendChild(folderGrid);

  if (recent.length === 0) {
    wrap.appendChild(el("div", { class: "empty-state" }, [
      el("div", { class: "big" }, "\uD83D\uDDC2\uFE0F"),
      el("div", {}, "No jobs yet. Tap a form above to create your first one.")
    ]));
  } else {
    wrap.appendChild(buildJobTable(recent));
  }

  return wrap;
}

async function renderSavedJobsList(filterStatus) {
  await refreshJobsCache();
  const wrap = el("div", {});
  wrap.appendChild(el("h2", {}, "Saved Jobs"));

  const filterBar = el("div", { class: "btn-row", style: "margin-bottom:14px;" });
  const statuses = [["all", "All"], ["draft", "Draft"], ["ready", "Ready"], ["submitted", "Submitted"]];
  statuses.forEach(([key, label]) => {
    filterBar.appendChild(
      el(
        "button",
        {
          class: "btn " + ((filterStatus || "all") === key ? "btn-navy" : "btn-outline"),
          onclick: () => goTo({ type: "savedJobs", filterStatus: key === "all" ? null : key })
        },
        label
      )
    );
  });
  wrap.appendChild(filterBar);

  let jobs = state.jobsCache;
  if (filterStatus) jobs = jobs.filter((j) => j.status === filterStatus);

  if (jobs.length === 0) {
    wrap.appendChild(el("div", { class: "empty-state" }, [
      el("div", { class: "big" }, "\uD83D\uDCC1"),
      el("div", {}, "No jobs in this view yet.")
    ]));
  } else {
    wrap.appendChild(buildJobTable(jobs));
  }
  return wrap;
}

function buildJobTable(jobs) {
  const table = el("table", { class: "job-table" });
  table.appendChild(
    el("thead", {}, el("tr", {}, [
      el("th", {}, "Project / Sidemark"), el("th", {}, "Form Type"), el("th", {}, "Status"),
      el("th", {}, "Last Modified"), el("th", {}, "Actions")
    ]))
  );
  const tbody = el("tbody", {});
  jobs.forEach((j) => {
    const schema = getFormSchema(j.formType);
    tbody.appendChild(
      el("tr", {}, [
        el("td", {}, el("a", { href: "javascript:void(0)", onclick: () => goTo({ type: "editJob", jobId: j.id }) }, computeDisplayName(j))),
        el("td", {}, schema ? schema.shortLabel : j.formType),
        el("td", {}, el("span", { class: "badge badge-" + j.status }, j.status)),
        el("td", {}, fmtTime(j.lastModified)),
        el("td", {}, [
          el("button", { class: "btn btn-ghost", onclick: () => goTo({ type: "editJob", jobId: j.id }) }, "Open"),
          j.formType === "signoff" ? null : el("button", { class: "btn btn-ghost", onclick: () => duplicateJob(j.id) }, "Duplicate"),
          (j.formType === "signoff" && j.signoff && j.signoff.locked) ? null : el("button", { class: "btn btn-ghost", onclick: () => deleteJobConfirm(j.id) }, "Delete")
        ])
      ])
    );
  });
  table.appendChild(tbody);
  return el("div", { class: "card", style: "overflow-x:auto;" }, table);
}

async function duplicateJob(id) {
  const orig = await MwtDB.getJob(id); // full, hydrated read - copy needs the actual photo data
  if (!orig) return;
  const copy = JSON.parse(JSON.stringify(orig));
  copy.id = uid();
  copy.status = "draft";
  copy.createdAt = nowStamp();
  copy.lastModified = nowStamp();
  copy.submittedAt = null;
  copy.revision = 0;
  // A duplicate is a distinct future submission, not a retry of the
  // original - it must get its own submissionId so it can never be
  // treated as "already processed" by the backend's idempotency check.
  copy.submissionId = uid();
  // A duplicate must never inherit a lingering pending-resend id from
  // the original (e.g. if the original had a failed resend attempt in
  // progress) - it's an unrelated future submission with its own fresh
  // submissionId above, so any pending-resend state from the original
  // has no meaning here.
  copy.pendingResubmissionId = null;
  // Additional email recipients belong to the original job only - a
  // duplicate starts with none.
  copy.additionalEmails = [];
  copy.manualName = (orig.manualName || computeDisplayName(orig)) + " (copy)";

  // Every photo/attachment gets its OWN new id, and the _assetHydrated
  // marker (copied verbatim by the JSON deep-clone above) is cleared.
  // Without this, saveJob() would treat the copy's photos as
  // "already-hydrated-and-unchanged" and skip writing them to
  // jobAssets under the copy's own id - which would leave the
  // duplicate's photos pointing at asset rows that conceptually belong
  // to the ORIGINAL job, so deleting either job later could break or
  // orphan the other's photos. Giving every photo a fresh id and
  // letting saveJob() write it fresh keeps the two jobs' assets
  // completely independent, exactly like the rest of the duplicate.
  (copy.lineItems || []).forEach((row) => {
    (row.photos || []).forEach((p) => {
      p.id = uid();
      delete p._assetHydrated;
    });
  });
  (copy.attachments || []).forEach((a) => {
    a.id = uid();
    delete a._assetHydrated;
  });

  await MwtDB.saveJob(copy);
  await refreshJobsCache();
  toast("Job duplicated.", "success");
  goTo({ type: "editJob", jobId: copy.id });
}

function deleteJobConfirm(id) {
  openModal({
    title: "Delete this job?",
    body: "This permanently deletes the job and any attached photos from this tablet. This cannot be undone.",
    confirmLabel: "Delete",
    confirmClass: "btn-danger",
    onConfirm: () => confirmDeleteAgain(async () => {
      try {
        await MwtDB.deleteJob(id);
      } catch (err) {
        // A finalized Sign-off is protected from deletion (js/newforms.js).
        toast(err && err.name === "LockedDocumentError" ? "A finalized sign-off cannot be deleted." : "This job could not be deleted.", "error");
        return;
      }
      await refreshJobsCache();
      toast("Job deleted.");
      if (state.route.type === "editJob" && state.route.jobId === id) {
        goTo({ type: "dashboard" });
      } else {
        render();
      }
    })
  });
}

// ---------------------------------------------------------------
// Job form rendering
// ---------------------------------------------------------------

function renderJobForm(job, schema, opts) {
  // A saved job whose form type this version does not recognize: keep it safe and
  // readable-by-list, and explain instead of failing with a blank screen.
  if (!schema) {
    return el("div", { class: "empty-state" }, [
      el("div", { class: "big" }, "\uD83D\uDCC1"),
      el("div", {}, "This saved job uses a form type that this version of the app does not recognize. Its data has not been changed or removed.")
    ]);
  }
  // On-site Project Description / Job Completion Sign-off render themselves (js/newforms.js)
  if (schema.custom && window.MwtNewForms) return window.MwtNewForms.renderForm(job, schema, opts);
  const wrap = el("div", {});

  const header = el("div", { class: "form-header" }, [
    el("h2", {}, schema.pdfTitle),
    el("div", { class: "job-name-edit" }, [
      "Job name: ",
      el("input", {
        type: "text",
        value: job.manualName || "",
        placeholder: computeDisplayName(job),
        style: "background:rgba(255,255,255,0.12);border:1px solid rgba(255,255,255,0.3);color:#fff;border-radius:6px;padding:6px 10px;min-width:220px;",
        oninput: (e) => { job.manualName = e.target.value; scheduleAutosave(); document.getElementById("topbar-title").textContent = computeDisplayName(job); }
      })
    ])
  ]);
  wrap.appendChild(header);

  const body = el("div", { class: "form-body" });

  if (schema.needsReview) {
    body.appendChild(el("div", { class: "needs-review-banner" }, "\u26A0\uFE0F " + schema.reviewNote));
  }

  // MWT Project # + status row
  const metaGrid = el("div", { class: "field-grid" }, [
    fieldBlock({ id: "__projectNumber", label: "MWT Project #", type: "text" }, job.projectNumber, (v) => { job.projectNumber = v; scheduleAutosave(); }),
    el("div", { class: "field" }, [
      el("label", {}, "Status"),
      el("div", {}, el("span", { class: "badge badge-" + job.status }, job.status))
    ])
  ]);
  body.appendChild(metaGrid);

  if (schema.instructions) {
    body.appendChild(el("div", { class: "needs-review-banner", style: "background:#eef1fb;border-color:#c7d1f0;color:#243a80;" }, schema.instructions));
  }

  if (schema.mainHeaderTitle) {
    body.appendChild(el("div", { class: "fixed-info-box", style: "margin-bottom:16px;" }, [
      el("div", { style: "font-size:17px;font-weight:700;color:var(--mwt-navy);margin-bottom:3px;" }, schema.mainHeaderTitle),
      el("div", {}, MWT_CONFIG.companyPhone + "  \u00b7  " + MWT_CONFIG.shipTo.companyName)
    ]));
  }

  // Sections
  schema.sections.forEach((section) => {
    body.appendChild(el("div", { class: "section-title" }, section.title));
    const grid = el("div", { class: "field-grid" });
    const profileGroup = contactProfileGroupFor(section);
    const profileInputs = {}; // fieldId -> input, for explicit profile fill
    section.fields.forEach((f) => {
      const block = fieldBlock(f, job.fields[f.id] || "", (v) => { job.fields[f.id] = v; scheduleAutosave(); });
      grid.appendChild(block);
      profileInputs[f.id] = block.querySelector("input");
      const isEmailAc = f.type === "email" && DESIGNER_EMAIL_FIELD_IDS.indexOf(f.id) >= 0;
      const isProfileAc = !!profileGroup && profileGroup.triggers.indexOf(f.id) >= 0;
      if (isEmailAc || isProfileAc) {
        attachDesignerEmailAutocomplete(block, block.querySelector("input"), f.id, job,
          isProfileAc ? { group: profileGroup, inputs: profileInputs } : null, isEmailAc);
      }
      if (isEmailAc) attachAdditionalEmails(block, job);
    });
    body.appendChild(grid);
  });

  // Ship To (fixed, read-only)
  body.appendChild(el("div", { class: "section-title" }, "Ship To Location"));
  body.appendChild(renderShipToBox());

  // Service-request specific: request type checkboxes
  if (schema.requestTypeField) {
    body.appendChild(el("div", { class: "section-title" }, "Request Type"));
    body.appendChild(renderCheckboxGroup(schema.requestTypeField, job));
  }
  if (schema.fields) {
    body.appendChild(el("div", { class: "section-title" }, "Service Details"));
    const grid = el("div", { class: "field-grid" });
    schema.fields.forEach((f) => {
      if (f.type === "checkbox-group") {
        grid.appendChild(el("div", { class: "field full" }, [
          el("label", {}, f.label),
          renderCheckboxGroup(f, job)
        ]));
      } else if (f.type === "yesno-count") {
        grid.appendChild(renderYesNoCount(f, job));
      } else {
        grid.appendChild(fieldBlock(f, job.fields[f.id] || "", (v) => { job.fields[f.id] = v; scheduleAutosave(); }));
      }
    });
    body.appendChild(grid);
  }

  // Line items
  if (schema.lineItems) {
    body.appendChild(el("div", { class: "section-title" }, schema.lineItems.title));
    if (schema.lineItems.note) {
      body.appendChild(el("div", { class: "needs-review-banner" }, "\u26A0\uFE0F " + schema.lineItems.note));
    }
    body.appendChild(renderLineItemsTable(job, schema.lineItems));
  }

  // Motorization control devices (drapery)
  if (schema.motorizationControlDevices) {
    body.appendChild(el("div", { class: "section-title" }, schema.motorizationControlDevices.title));
    const grid = el("div", { class: "field-grid" });
    schema.motorizationControlDevices.fields.forEach((f) => {
      // These fields used to be number-only inputs, which blocked letters
      // (e.g. "RTS 5 CH"). Render any "number" field in this section as a
      // plain text input; the stored value is the same string as before.
      const motorField = f.type === "number" ? Object.assign({}, f, { type: "text" }) : f;
      grid.appendChild(fieldBlock(motorField, job.motorization[f.id] || "", (v) => { job.motorization[f.id] = v; scheduleAutosave(); }));
    });
    body.appendChild(grid);
  }

  // Attachments
  body.appendChild(el("div", { class: "section-title" }, "Photos / Files"));
  if (schema.attachmentsHint) {
    body.appendChild(el("div", { class: "help-text", style: "margin:-6px 0 10px;" }, schema.attachmentsHint));
  }
  body.appendChild(renderAttachments(job));

  // Additional notes
  body.appendChild(el("div", { class: "section-title" }, schema.additionalNotesLabel || "Additional Notes"));
  body.appendChild(el("div", { class: "field full" }, [
    el("textarea", {
      rows: 4,
      oninput: (e) => { job.fields.__additionalNotes = e.target.value; scheduleAutosave(); }
    }, job.fields.__additionalNotes || "")
  ]));

  // Action bar
  body.appendChild(renderActionBar(job, schema));

  wrap.appendChild(body);
  return wrap;
}

// ---------------------------------------------------------------
// Saved Designer Email history (local to this browser only)
// ---------------------------------------------------------------
// Remembers ONLY the Designer Email (the same value getDesignerEmail()
// reads) from regular jobs that were successfully submitted, and offers
// it back as suggestions on that one input. Nothing else is stored.
// Kept in one localStorage entry (a plain list of email strings, most
// recent first), shared by everyone using this tablet/browser. Every
// storage access is wrapped, so any failure just behaves as "no
// history" and never affects the rest of the app.
const MWT_DESIGNER_EMAIL_HISTORY_KEY = "mwt_designer_email_history_v1";
const DESIGNER_EMAIL_FIELD_IDS = ["email", "designerEmail"];
const DESIGNER_EMAIL_SUGGEST_RECENT = 15;
const DESIGNER_EMAIL_SUGGEST_SEARCH = 30;
// Designer Emails the installer removed from the suggestions with the
// "x" button (lower-cased). Checked before an email is learned again.
const MWT_DESIGNER_EMAIL_SUPPRESSED_KEY = "mwt_designer_email_suppressed_v1";

function designerEmailSuppressedRead() {
  const out = new Set();
  try {
    const d = JSON.parse(window.localStorage.getItem(MWT_DESIGNER_EMAIL_SUPPRESSED_KEY) || "[]");
    if (Array.isArray(d)) d.forEach((n) => { if (typeof n === "string" && n) out.add(n.toLowerCase()); });
  } catch (e) { /* treat as empty */ }
  return out;
}

function designerEmailSuppressedWrite(set) {
  try { window.localStorage.setItem(MWT_DESIGNER_EMAIL_SUPPRESSED_KEY, JSON.stringify(Array.from(set))); } catch (e) { /* ignore */ }
}

function designerEmailHistoryRead() {
  const out = [];
  try {
    const d = JSON.parse(window.localStorage.getItem(MWT_DESIGNER_EMAIL_HISTORY_KEY) || "[]");
    if (Array.isArray(d)) d.forEach((e) => { if (typeof e === "string" && e.trim()) out.push(e.trim()); });
  } catch (e) { return []; }
  return out;
}

// Called ONLY from the confirmed-success branch of doSubmit() (first
// submission or resubmission). Never throws.
function saveDesignerEmailFromJob(job) {
  try {
    const e = getDesignerEmail(job);
    if (!e || !isValidEmailFormat(e)) return;
    const lower = e.toLowerCase();
    // A removed email only returns when it was typed into this job after
    // the job was opened/last submitted - not merely because an older job
    // that already contained it is submitted again.
    const st = _acLearnState.get(job.id);
    const newlyEntered = !!st && (st.email === undefined || st.email !== lower);
    if (st) st.email = lower;
    const sup = designerEmailSuppressedRead();
    if (sup.has(lower)) {
      if (!newlyEntered) return;
      sup.delete(lower);
      designerEmailSuppressedWrite(sup);
    }
    const list = designerEmailHistoryRead().filter((x) => x.toLowerCase() !== lower);
    list.unshift(e);
    window.localStorage.setItem(MWT_DESIGNER_EMAIL_HISTORY_KEY, JSON.stringify(list));
  } catch (err) { /* storage unavailable/full - history simply isn't kept */ }
}

// v46 - "Send This Report To" (On-site / Sign-off): remember the valid primary
// and additional addresses after an explicit save or a confirmed submission
// (never per keystroke). Shares the Designer Email history and its x-removal
// list. A removed address only comes back when it was typed into this job
// after the job was opened - not merely because an older job containing it
// was saved or resent. Never throws.
const _reportEmailState = new Map(); // jobId -> Set of lowercased addresses already present when opened/last remembered
function reportEmailsBaseline(job) {
  try {
    const set = new Set();
    [getDesignerEmail(job)].concat(Array.isArray(job.additionalEmails) ? job.additionalEmails : []).forEach((v) => {
      const e = String(v || "").trim().toLowerCase();
      if (e) set.add(e);
    });
    _reportEmailState.set(job.id, set);
  } catch (err) { /* ignore */ }
}
function rememberReportEmailsFromJob(job) {
  try {
    const st = _reportEmailState.get(job.id) || new Set();
    _reportEmailState.set(job.id, st);
    const all = [getDesignerEmail(job)].concat(Array.isArray(job.additionalEmails) ? job.additionalEmails : []);
    const seen = new Set();
    all.forEach((v) => {
      const e = String(v || "").trim();
      if (!e || !isValidEmailFormat(e)) return;
      const lower = e.toLowerCase();
      if (seen.has(lower)) return;
      seen.add(lower);
      const newlyEntered = !st.has(lower);
      st.add(lower);
      const sup = designerEmailSuppressedRead();
      if (sup.has(lower)) {
        if (!newlyEntered) return;
        sup.delete(lower);
        designerEmailSuppressedWrite(sup);
      }
      const list = designerEmailHistoryRead().filter((x) => x.toLowerCase() !== lower);
      list.unshift(e);
      window.localStorage.setItem(MWT_DESIGNER_EMAIL_HISTORY_KEY, JSON.stringify(list));
    });
  } catch (err) { /* storage unavailable/full - history simply isn't kept */ }
}

let _designerEmailAcActive = null; // the one open dropdown, if any

// The small "x" shown on every saved suggestion row. It only forgets that
// one remembered suggestion: it never selects the row and never touches
// the form, any saved job or any submitted data.
function makeSuggestionRemoveButton(label, onRemove) {
  const rm = el("button", { type: "button", class: "ac-remove", title: "Remove from suggestions", "aria-label": "Remove " + label }, "\u00d7");
  rm.addEventListener("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); onRemove(); });
  return rm;
}

function attachDesignerEmailAutocomplete(block, input, fieldId, job, profileCtx, withEmails, setValue) {
  if (!input) return;
  input.setAttribute("autocomplete", "off");
  block.classList.add("ac-host");

  let dd = null, hist = null, profiles = null, pointerDown = false, blurTimer = null, upTimer = null;

  function close() {
    clearTimeout(blurTimer);
    clearTimeout(upTimer);
    pointerDown = false;
    document.removeEventListener("pointerdown", onDocPointerDown, true);
    if (dd) { dd.remove(); dd = null; }
    if (_designerEmailAcActive && _designerEmailAcActive.owner === input) _designerEmailAcActive = null;
  }
  function onDocPointerDown(e) {
    if (!dd || dd.contains(e.target) || e.target === input) return;
    close();
  }
  function pick(email) {
    input.value = email;
    if (setValue) setValue(email); // v46: an "additional email" field - only that one entry
    else job.fields[fieldId] = email; // ONLY this input
    scheduleAutosave();
    close();
    try { input.blur(); } catch (e) { /* ignore */ }
  }
  // Explicit profile selection only: fills the nonblank saved values of
  // this one group (never blanks, never anything outside the group).
  function pickProfile(p) {
    const g = profileCtx.group;
    g.fields.forEach((id) => {
      const v = (p[id] || "").trim();
      const inp = profileCtx.inputs[id];
      if (!v || !inp) return;
      inp.value = v;
      job.fields[id] = v;
    });
    scheduleAutosave();
    close();
    try { input.blur(); } catch (e) { /* ignore */ }
  }
  // Forgets one remembered Designer Email only (and remembers that it was
  // removed). Does not touch the job, its fields, saved contact profiles,
  // additional recipients or email sending.
  function removeEmail(email) {
    const lower = email.toLowerCase();
    try {
      const keep = designerEmailHistoryRead().filter((x) => x.toLowerCase() !== lower);
      window.localStorage.setItem(MWT_DESIGNER_EMAIL_HISTORY_KEY, JSON.stringify(keep));
      const sup = designerEmailSuppressedRead();
      sup.add(lower);
      designerEmailSuppressedWrite(sup);
    } catch (e) { /* storage unavailable - still removed from this list below */ }
    hist = hist.filter((x) => x.toLowerCase() !== lower);
    refresh();
  }
  // Forgets one saved reusable profile only (never a job or a form field).
  function removeProfile(p) {
    const ident = contactProfileIdentity(profileCtx.group, p);
    contactProfileRemove(profileCtx.group, ident);
    profiles = profiles.filter((x) => contactProfileIdentity(profileCtx.group, x) !== ident);
    refresh();
  }
  function refresh() {
    if (!dd) return;
    const q = input.value.trim().toLowerCase();
    const search = q.length >= 2;
    const emails = !withEmails ? [] :
      (search ? hist.filter((e) => e.toLowerCase().indexOf(q) >= 0) : hist)
        .slice(0, search ? DESIGNER_EMAIL_SUGGEST_SEARCH : DESIGNER_EMAIL_SUGGEST_RECENT);
    const profs = !profileCtx ? [] :
      (search ? profiles.filter((p) => contactProfileMatches(profileCtx.group, p, q)) : profiles)
        .slice(0, search ? CONTACT_PROFILE_SUGGEST_SEARCH : CONTACT_PROFILE_SUGGEST_RECENT);
    dd.innerHTML = "";
    dd.style.display = (emails.length || profs.length) ? "" : "none";
    if (profs.length && emails.length) dd.appendChild(el("div", { class: "ac-heading" }, "Saved contacts"));
    profs.forEach((p) => {
      const t = contactProfileDisplay(profileCtx.group, p);
      const row = el("div", { class: "ac-item ac-item-removable", role: "option" }, [
        el("div", { class: "ac-text" }, [
          el("div", { class: "ac-title" }, t.title),
          t.sub ? el("div", { class: "ac-sub" }, t.sub) : null
        ]),
        makeSuggestionRemoveButton(t.title || "saved contact", () => removeProfile(p))
      ]);
      row.addEventListener("click", (ev) => { ev.preventDefault(); pickProfile(p); });
      dd.appendChild(row);
    });
    if (profs.length && emails.length) dd.appendChild(el("div", { class: "ac-heading" }, "Email only"));
    emails.forEach((e) => {
      const row = el("div", { class: "ac-item ac-item-removable", role: "option" }, [
        el("div", { class: "ac-title" }, e),
        makeSuggestionRemoveButton(e, () => removeEmail(e))
      ]);
      row.addEventListener("click", (ev) => { ev.preventDefault(); pick(e); });
      dd.appendChild(row);
    });
  }
  function open() {
    clearTimeout(blurTimer); // a pending close from an earlier blur must not shut this reopened list
    if (_designerEmailAcActive && _designerEmailAcActive.owner !== input) _designerEmailAcActive.close();
    if (!dd) {
      hist = withEmails ? designerEmailHistoryRead() : [];
      profiles = profileCtx ? contactProfilesRead(profileCtx.group.key) : [];
      dd = el("div", { class: "ac-dropdown", role: "listbox" });
      dd.style.top = (input.offsetTop + input.offsetHeight + 2) + "px";
      // Keep focus on the input while the list is touched, so a tap on
      // a suggestion is never lost to the input's blur.
      dd.addEventListener("mousedown", (ev) => ev.preventDefault());
      dd.addEventListener("pointerdown", () => { pointerDown = true; clearTimeout(upTimer); });
      const release = () => { clearTimeout(upTimer); upTimer = setTimeout(() => { pointerDown = false; }, 400); };
      dd.addEventListener("pointerup", release);
      dd.addEventListener("pointercancel", release);
      block.appendChild(dd);
      document.addEventListener("pointerdown", onDocPointerDown, true);
      _designerEmailAcActive = { owner: input, close };
    }
    refresh();
    // Make sure the list is not left below the visible area.
    try { if (dd && dd.style.display !== "none") dd.scrollIntoView({ block: "nearest" }); } catch (e) { /* ignore */ }
  }

  input.addEventListener("focus", open);
  input.addEventListener("click", () => { if (!dd) open(); });
  input.addEventListener("input", () => { if (dd) refresh(); else open(); });
  input.addEventListener("blur", () => {
    clearTimeout(blurTimer);
    blurTimer = setTimeout(() => { if (!pointerDown) close(); }, 200);
  });
  input.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
}

// ---------------------------------------------------------------
// Saved reusable contact profiles (local to this browser only)
// ---------------------------------------------------------------
// Two separate kinds, never mixed:
//   soldTo   - the Sold To / Bill To business contact
//   designer - the Designer block of the Service/Retrofit/Cut-Down form
// Only the reusable fields listed below are ever stored. Jobsite /
// Project Information and End-User fields are not in any list, so they
// are never saved, searched, suggested or filled. Written only from the
// confirmed-success branch of doSubmit(). Every storage access is
// wrapped: any failure just behaves as "no saved contacts".
const MWT_CONTACT_PROFILES_KEY = "mwt_contact_history_v2";
const CONTACT_PROFILE_SUGGEST_RECENT = 15;
const CONTACT_PROFILE_SUGGEST_SEARCH = 30;
const CONTACT_PROFILE_GROUPS = {
  soldTo: {
    key: "soldTo",
    marker: "designFirm", // section is Sold To / Bill To if it has this field
    fields: ["designFirm", "contact", "street", "cityStateZip", "phone", "cell", "email"],
    triggers: ["designFirm", "contact", "street", "cityStateZip", "phone", "cell", "email"],
    identity: ["designFirm", "contact", "email"],
    titleField: "designFirm", subFields: ["contact", "email"], altTitleField: "contact"
  },
  designer: {
    key: "designer",
    marker: "designerFirstLast",
    fields: ["designerFirstLast", "designerCell", "designerEmail", "designerAddress", "designerCity", "designerZip"],
    triggers: ["designerFirstLast", "designerCell", "designerEmail", "designerAddress"],
    identity: ["designerFirstLast", "designerEmail"],
    titleField: "designerFirstLast", subFields: ["designerEmail", "designerCity"], altTitleField: "designerEmail"
  }
};

function contactProfileGroupFor(section) {
  const ids = (section.fields || []).map((f) => f.id);
  if (ids.indexOf(CONTACT_PROFILE_GROUPS.soldTo.marker) >= 0) return CONTACT_PROFILE_GROUPS.soldTo;
  if (ids.indexOf(CONTACT_PROFILE_GROUPS.designer.marker) >= 0) return CONTACT_PROFILE_GROUPS.designer;
  return null;
}

function contactProfilesReadAll() {
  const out = { soldTo: [], designer: [] };
  try {
    const d = JSON.parse(window.localStorage.getItem(MWT_CONTACT_PROFILES_KEY) || "{}");
    if (!d || typeof d !== "object") return out;
    Object.keys(out).forEach((k) => {
      if (!Array.isArray(d[k])) return;
      const fields = CONTACT_PROFILE_GROUPS[k].fields;
      d[k].forEach((p) => {
        if (!p || typeof p !== "object") return;
        const clean = {};
        fields.forEach((id) => { clean[id] = typeof p[id] === "string" ? p[id].trim() : ""; });
        out[k].push(clean);
      });
    });
  } catch (e) { return { soldTo: [], designer: [] }; }
  return out;
}

function contactProfilesRead(kind) {
  return contactProfilesReadAll()[kind] || [];
}

function contactProfileIdentity(group, p) {
  return group.identity.map((id) => (p[id] || "").trim().toLowerCase()).join("|");
}

// Saved profiles the installer removed with the "x" button, remembered by
// their normalized identity (see contactProfileIdentity), separately for
// soldTo and designer. Checked before a profile is learned/seeded again.
const MWT_CONTACT_SUPPRESSED_KEY = "mwt_contact_suppressed_v1";

function contactProfileSuppressedRead() {
  const out = { soldTo: new Set(), designer: new Set() };
  try {
    const d = JSON.parse(window.localStorage.getItem(MWT_CONTACT_SUPPRESSED_KEY) || "{}");
    if (d && typeof d === "object") {
      Object.keys(out).forEach((k) => {
        if (Array.isArray(d[k])) d[k].forEach((x) => { if (typeof x === "string" && x) out[k].add(x); });
      });
    }
  } catch (e) { /* treat as empty */ }
  return out;
}

function contactProfileSuppressedWrite(sup) {
  try {
    window.localStorage.setItem(MWT_CONTACT_SUPPRESSED_KEY, JSON.stringify({
      soldTo: Array.from(sup.soldTo), designer: Array.from(sup.designer)
    }));
  } catch (e) { /* ignore */ }
}

// Forgets one saved reusable profile (and remembers that it was removed
// so a rebuild from saved jobs does not bring it back). Touches no job
// and no form field.
function contactProfileRemove(group, ident) {
  try {
    const all = contactProfilesReadAll();
    all[group.key] = all[group.key].filter((x) => contactProfileIdentity(group, x) !== ident);
    window.localStorage.setItem(MWT_CONTACT_PROFILES_KEY, JSON.stringify(all));
    const sup = contactProfileSuppressedRead();
    sup[group.key].add(ident);
    contactProfileSuppressedWrite(sup);
  } catch (e) { /* storage unavailable - still removed from the open list */ }
}

// Called ONLY from the confirmed-success branch of doSubmit() (first
// submission or resubmission). Never throws.
function saveContactProfilesFromJob(job, schema) {
  try {
    const all = contactProfilesReadAll();
    (schema.sections || []).forEach((section) => {
      const group = contactProfileGroupFor(section);
      if (!group) return;
      const p = {};
      group.fields.forEach((id) => { p[id] = String((job.fields || {})[id] || "").trim(); });
      if (!p[group.titleField] && !p[group.altTitleField]) return; // nothing to identify it by
      const ident = contactProfileIdentity(group, p);
      const list = all[group.key];
      const i = list.findIndex((x) => contactProfileIdentity(group, x) === ident);
      if (i >= 0) {
        const old = list.splice(i, 1)[0];
        // newest submitted values win; a blank never erases a stored value
        group.fields.forEach((id) => { if (!p[id]) p[id] = old[id] || ""; });
      }
      list.unshift(p);
    });
    window.localStorage.setItem(MWT_CONTACT_PROFILES_KEY, JSON.stringify(all));
  } catch (err) { /* storage unavailable/full - profiles simply aren't kept */ }
}

function contactProfileMatches(group, p, q) {
  for (let i = 0; i < group.fields.length; i++) {
    if ((p[group.fields[i]] || "").toLowerCase().indexOf(q) >= 0) return true;
  }
  return false;
}

function contactProfileDisplay(group, p) {
  const title = p[group.titleField] || p[group.altTitleField] || "";
  const sub = group.subFields.map((id) => p[id]).filter((v) => v && v !== title).join(" \u00b7 ");
  return { title, sub };
}

// ---------------------------------------------------------------
// Remembered Product Names (local to this browser only)
// ---------------------------------------------------------------
// Remembers ONLY the Product Name text from regular jobs that were
// successfully submitted, and suggests it back on the Product Name cells
// of the line-item table. Own dedicated localStorage key (a plain list
// of strings, most recent first) - never mixed with the Designer Email
// or saved-contact data. Suggestions never change what is typed and
// selecting one fills only that one cell. Every storage access is
// wrapped, so a failure just means "no suggestions".
const MWT_PRODUCT_NAME_HISTORY_KEY = "mwt_product_name_history_v1";
const PRODUCT_NAME_SUGGEST_RECENT = 10;
const PRODUCT_NAME_SUGGEST_SEARCH = 30;
// Product names the installer removed from the suggestions with the "x"
// button (lower-cased). Checked when history is rebuilt from saved jobs
// so a removed/misspelled name does not come straight back.
const MWT_PRODUCT_NAME_SUPPRESSED_KEY = "mwt_product_name_suppressed_v1";

// Line-item columns that learn and suggest their previous values. Each
// has its OWN dedicated localStorage list (never mixed). A column with
// a formType only applies on that form; "removable" shows the x button.
const LINE_ITEM_AC = {
  productName: { key: MWT_PRODUCT_NAME_HISTORY_KEY, supKey: MWT_PRODUCT_NAME_SUPPRESSED_KEY, removable: true },
  liftSystem: { key: "mwt_lift_system_history_v1", supKey: "mwt_lift_system_suppressed_v1", removable: true, formType: "blinds-shades" },
  stack: { key: "mwt_stack_history_v1", supKey: "mwt_stack_suppressed_v1", removable: true, formType: "blinds-shades" },
  fasciaVal: { key: "mwt_fascia_val_history_v1", supKey: "mwt_fascia_val_suppressed_v1", removable: true, formType: "blinds-shades" }
};

function lineItemHistoryRead(key) {
  const out = [];
  try {
    const d = JSON.parse(window.localStorage.getItem(key) || "[]");
    if (Array.isArray(d)) d.forEach((n) => { if (typeof n === "string" && n.trim()) out.push(n.trim()); });
  } catch (e) { return []; }
  return out;
}

function productNameHistoryRead() {
  return lineItemHistoryRead(MWT_PRODUCT_NAME_HISTORY_KEY);
}

// key defaults to the Product Name list; the other line-item columns pass
// their own dedicated suppression key (cfg.supKey) so lists never mix.
function productNameSuppressedRead(key) {
  const out = new Set();
  try {
    const d = JSON.parse(window.localStorage.getItem(key || MWT_PRODUCT_NAME_SUPPRESSED_KEY) || "[]");
    if (Array.isArray(d)) d.forEach((n) => { if (typeof n === "string" && n) out.add(n.toLowerCase()); });
  } catch (e) { /* treat as empty */ }
  return out;
}

function productNameSuppressedWrite(set, key) {
  try { window.localStorage.setItem(key || MWT_PRODUCT_NAME_SUPPRESSED_KEY, JSON.stringify(Array.from(set))); } catch (e) { /* ignore */ }
}

// Called ONLY from the confirmed-success branch of doSubmit(). Never throws.
function saveProductNamesFromJob(job) {
  try {
    const names = [];
    (job.lineItems || []).forEach((row) => {
      const n = String((row && row.productName) || "").trim();
      if (n) names.push(n);
    });
    if (!names.length) return;
    let list = productNameHistoryRead();
    // walk backwards so the job's first line ends up most recent
    for (let i = names.length - 1; i >= 0; i--) {
      const lower = names[i].toLowerCase();
      list = list.filter((x) => x.toLowerCase() !== lower);
      list.unshift(names[i]);
    }
    window.localStorage.setItem(MWT_PRODUCT_NAME_HISTORY_KEY, JSON.stringify(list));
  } catch (err) { /* storage unavailable/full - history simply isn't kept */ }
}

// ---------------------------------------------------------------
// Learning autocomplete history from SAVED jobs
// ---------------------------------------------------------------
// History is updated only AFTER MwtDB.saveJob() has succeeded (called from
// doPersistJobOnce), never before and never after a failed save, and is
// strictly secondary: everything here is wrapped so a localStorage
// problem can never affect the save. Only the reusable Designer / Sold To
// contact fields (see CONTACT_PROFILE_GROUPS) and the line-item columns in
// LINE_ITEM_AC are read - End User and jobsite fields are never touched.
//
// Autosave can fire part-way through typing, so for each job this session
// remembers (in memory only) which history entries IT created; if the
// job later no longer contains such a value (typo fixed, row removed,
// profile identity changed) that provisional entry is dropped again.
// Entries that already existed before are never removed this way.
const _acLearnState = new Map(); // jobId -> { sig, seen, created, prof, profSeen, email }

function lineItemColumnValues(job, col) {
  const out = [];
  const seen = new Set();
  (job.lineItems || []).forEach((row) => {
    const v = String((row && row[col]) || "").trim();
    if (!v) return;
    const l = v.toLowerCase();
    if (seen.has(l)) return;
    seen.add(l);
    out.push(v);
  });
  return out;
}

// { soldTo: {...}|null, designer: {...}|null } - same extraction and
// "needs something to identify it" rule as saveContactProfilesFromJob.
function contactProfileSnapshots(job, schema) {
  const out = {};
  (schema.sections || []).forEach((section) => {
    const group = contactProfileGroupFor(section);
    if (!group) return;
    const p = {};
    group.fields.forEach((id) => { p[id] = String((job.fields || {})[id] || "").trim(); });
    out[group.key] = (p[group.titleField] || p[group.altTitleField]) ? p : null;
  });
  return out;
}

// Called when an existing saved job is opened: remembers (in memory) the
// values it already contained, so a later save only treats values typed
// from now on as newly entered (matters for names removed with the "x").
function primeAutocompleteLearning(job) {
  try {
    if (_acLearnState.has(job.id)) return;
    const st = { sig: "", seen: {}, created: {}, prof: {}, profSeen: {} };
    Object.keys(LINE_ITEM_AC).forEach((c) => {
      const cfg = LINE_ITEM_AC[c];
      if (cfg.formType && cfg.formType !== job.formType) return;
      st.seen[c] = new Set(lineItemColumnValues(job, c).map((v) => v.toLowerCase()));
    });
    // saved profiles / Designer Email this job already contained are not "newly typed" either
    const schema = getFormSchema(job.formType);
    if (schema) {
      const snaps = contactProfileSnapshots(job, schema);
      Object.keys(snaps).forEach((k) => {
        st.profSeen[k] = snaps[k] ? contactProfileIdentity(CONTACT_PROFILE_GROUPS[k], snaps[k]) : null;
      });
    }
    st.email = getDesignerEmail(job).toLowerCase();
    _acLearnState.set(job.id, st);
  } catch (e) { /* ignore */ }
}

function learnAutocompleteFromSavedJob(job) {
  try {
    const schema = getFormSchema(job.formType);
    if (!schema) return;
    const cols = Object.keys(LINE_ITEM_AC).filter((c) => !LINE_ITEM_AC[c].formType || LINE_ITEM_AC[c].formType === job.formType);
    const vals = {};
    cols.forEach((c) => { vals[c] = lineItemColumnValues(job, c); });
    const snaps = contactProfileSnapshots(job, schema);
    const sig = JSON.stringify([vals, snaps]);
    let st = _acLearnState.get(job.id);
    if (st && st.sig === sig) return; // nothing learnable changed since the last save - no writes
    if (!st) { st = { sig: "", seen: {}, created: {}, prof: {}, profSeen: {} }; _acLearnState.set(job.id, st); }
    st.sig = sig;
    cols.forEach((c) => { try { learnLineItemColumn(c, vals[c], st); } catch (e) { /* ignore */ } });
    try { learnContactProfiles(snaps, st); } catch (e) { /* ignore */ }
  } catch (err) { /* history is a convenience only */ }
}

function learnLineItemColumn(col, cur, st) {
  const cfg = LINE_ITEM_AC[col];
  let hist = lineItemHistoryRead(cfg.key);
  let changed = false;
  const curLower = new Set(cur.map((v) => v.toLowerCase()));
  const created = st.created[col] || (st.created[col] = new Set());
  created.forEach((l) => {
    if (curLower.has(l)) return;
    const next = hist.filter((x) => x.toLowerCase() !== l);
    if (next.length !== hist.length) { hist = next; changed = true; }
    created.delete(l);
  });
  const seen = st.seen[col]; // undefined on the first save of this job in this session
  const suppressed = cfg.removable ? productNameSuppressedRead(cfg.supKey) : null;
  let suppressionChanged = false;
  cur.slice().reverse().forEach((v) => { // reversed so the job's first row ends up most recent
    const l = v.toLowerCase();
    const newlyEntered = !!seen && !seen.has(l);
    if (suppressed && suppressed.has(l)) {
      // A removed name only returns when it is typed again in a later save,
      // not merely because an already-open/older job still contains it.
      if (!newlyEntered) return;
      suppressed.delete(l);
      suppressionChanged = true;
    }
    const idx = hist.findIndex((x) => x.toLowerCase() === l);
    if (idx < 0) {
      hist.unshift(v); created.add(l); changed = true;
    } else if (newlyEntered && idx !== 0) {
      const existing = hist.splice(idx, 1)[0]; hist.unshift(existing); changed = true;
    }
  });
  st.seen[col] = curLower;
  if (changed) window.localStorage.setItem(cfg.key, JSON.stringify(hist));
  if (suppressionChanged) productNameSuppressedWrite(suppressed, cfg.supKey);
}

function learnContactProfiles(snaps, st) {
  const all = contactProfilesReadAll();
  const sup = contactProfileSuppressedRead();
  let supChanged = false;
  let changed = false;
  if (!st.profSeen) st.profSeen = {};
  Object.keys(CONTACT_PROFILE_GROUPS).forEach((k) => {
    if (!(k in snaps)) return; // this form has no such group
    const group = CONTACT_PROFILE_GROUPS[k];
    const list = all[k];
    const p = snaps[k];
    const ident = p ? contactProfileIdentity(group, p) : null;
    const prev = st.prof[k];
    if (prev && prev.created && prev.ident !== ident) {
      const j = list.findIndex((x) => contactProfileIdentity(group, x) === prev.ident);
      if (j >= 0) { list.splice(j, 1); changed = true; }
      st.prof[k] = null;
    }
    const seenIdent = st.profSeen[k]; // undefined on the first save of this job in this session
    st.profSeen[k] = p ? ident : null;
    if (!p) return;
    if (sup[k].has(ident)) {
      // A removed profile only returns when it is entered again in a later
      // save, not merely because an already-open/older job contains it.
      if (seenIdent === undefined || seenIdent === ident) return;
      sup[k].delete(ident); supChanged = true;
    }
    const i = list.findIndex((x) => contactProfileIdentity(group, x) === ident);
    if (i >= 0) {
      const old = list[i];
      const merged = {};
      group.fields.forEach((id) => { merged[id] = p[id] || old[id] || ""; }); // a blank never erases a stored value
      if (group.fields.some((id) => merged[id] !== old[id])) {
        list.splice(i, 1); list.unshift(merged); changed = true;
      }
      if (!st.prof[k]) st.prof[k] = { ident, created: false };
    } else {
      list.unshift(p); changed = true;
      st.prof[k] = { ident, created: true };
    }
  });
  if (changed) window.localStorage.setItem(MWT_CONTACT_PROFILES_KEY, JSON.stringify(all));
  if (supChanged) contactProfileSuppressedWrite(sup);
}

// Rebuilds/extends the histories from the jobs already saved on this
// tablet (state.jobsCache - the lightweight summaries, no photo data).
// Existing history keeps its order and is never removed; anything found
// only in older saved jobs is appended after it. Names removed with the
// "x" are skipped. Runs once per app start; nothing here edits any job.
function seedAutocompleteFromSavedJobs() {
  try {
    const jobs = (state.jobsCache || []).slice().sort((a, b) => (b.lastModified || "").localeCompare(a.lastModified || ""));
    if (!jobs.length) return;
    Object.keys(LINE_ITEM_AC).forEach((col) => {
      try {
        const cfg = LINE_ITEM_AC[col];
        const hist = lineItemHistoryRead(cfg.key);
        const have = new Set(hist.map((x) => x.toLowerCase()));
        const suppressed = cfg.removable ? productNameSuppressedRead(cfg.supKey) : null;
        let changed = false;
        jobs.forEach((j) => {
          if (cfg.formType && j.formType !== cfg.formType) return;
          lineItemColumnValues(j, col).forEach((v) => {
            const l = v.toLowerCase();
            if (have.has(l) || (suppressed && suppressed.has(l))) return;
            have.add(l); hist.push(v); changed = true;
          });
        });
        if (changed) window.localStorage.setItem(cfg.key, JSON.stringify(hist));
      } catch (e) { /* ignore this column */ }
    });
    try {
      const all = contactProfilesReadAll();
      const supProf = contactProfileSuppressedRead();
      let changed = false;
      jobs.forEach((j) => {
        const schema = getFormSchema(j.formType);
        if (!schema) return;
        const snaps = contactProfileSnapshots(j, schema);
        Object.keys(CONTACT_PROFILE_GROUPS).forEach((k) => {
          const p = snaps[k];
          if (!p) return;
          const group = CONTACT_PROFILE_GROUPS[k];
          const ident = contactProfileIdentity(group, p);
          if (supProf[k].has(ident)) return; // removed with the "x"
          if (all[k].some((x) => contactProfileIdentity(group, x) === ident)) return;
          all[k].push(p); changed = true;
        });
      });
      if (changed) window.localStorage.setItem(MWT_CONTACT_PROFILES_KEY, JSON.stringify(all));
    } catch (e) { /* ignore profiles */ }
  } catch (err) { /* history is a convenience only */ }
}

let _productNameAcActive = null; // the one open dropdown, if any

function attachProductNameAutocomplete(input, row, colId) {
  const cfg = LINE_ITEM_AC[colId] || LINE_ITEM_AC.productName;
  input.setAttribute("autocomplete", "off");
  let dd = null, hist = null, pointerDown = false, blurTimer = null, upTimer = null;

  function close() {
    clearTimeout(blurTimer);
    clearTimeout(upTimer);
    pointerDown = false;
    document.removeEventListener("pointerdown", onDocPointerDown, true);
    window.removeEventListener("scroll", onScroll, true);
    if (dd) { dd.remove(); dd = null; }
    if (_productNameAcActive && _productNameAcActive.owner === input) _productNameAcActive = null;
  }
  function onDocPointerDown(e) {
    if (!dd || dd.contains(e.target) || e.target === input) return;
    close();
  }
  // The list is position:fixed (the line-item table scrolls and would
  // clip it), so it must not drift away from its cell while scrolling.
  function onScroll(e) {
    if (dd && e.target && dd.contains(e.target)) return; // scrolling the list itself
    close();
  }
  function place() {
    if (!dd) return;
    const r = input.getBoundingClientRect();
    dd.style.left = Math.max(4, r.left) + "px";
    dd.style.top = (r.bottom + 2) + "px";
    dd.style.width = Math.max(r.width, 240) + "px";
  }
  function pick(name) {
    input.value = name;
    row[colId] = name; // ONLY this cell
    scheduleAutosave();
    close();
    try { input.blur(); } catch (e) { /* ignore */ }
  }
  function refresh() {
    if (!dd) return;
    const q = input.value.trim().toLowerCase();
    const search = q.length >= 2;
    const list = (search ? hist.filter((n) => n.toLowerCase().indexOf(q) >= 0) : hist)
      .slice(0, search ? PRODUCT_NAME_SUGGEST_SEARCH : PRODUCT_NAME_SUGGEST_RECENT);
    dd.innerHTML = "";
    dd.style.display = list.length ? "" : "none";
    list.forEach((n) => {
      const kids = [el("div", { class: "ac-title" }, n)];
      if (cfg.removable) {
        const rm = el("button", { type: "button", class: "ac-remove", title: "Remove from suggestions", "aria-label": "Remove " + n }, "\u00d7");
        // Removes ONLY this remembered suggestion; must not also select it.
        rm.addEventListener("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); removeSuggestion(n); });
        kids.push(rm);
      }
      const item = el("div", { class: "ac-item" + (cfg.removable ? " ac-item-removable" : ""), role: "option" }, kids);
      item.addEventListener("click", (ev) => { ev.preventDefault(); pick(n); });
      dd.appendChild(item);
    });
  }
  // Forgets one remembered suggestion of this column (and remembers that it was
  // removed so a rebuild from saved jobs does not bring it back). Never
  // touches any job or line item.
  function removeSuggestion(name) {
    const lower = name.toLowerCase();
    try {
      const keep = lineItemHistoryRead(cfg.key).filter((x) => x.toLowerCase() !== lower);
      window.localStorage.setItem(cfg.key, JSON.stringify(keep));
      const sup = productNameSuppressedRead(cfg.supKey);
      sup.add(lower);
      productNameSuppressedWrite(sup, cfg.supKey);
    } catch (e) { /* storage unavailable - still removed from this list below */ }
    hist = hist.filter((x) => x.toLowerCase() !== lower);
    refresh();
  }
  function open() {
    clearTimeout(blurTimer); // a pending close from an earlier blur must not shut this reopened list
    if (_productNameAcActive && _productNameAcActive.owner !== input) _productNameAcActive.close();
    if (!dd) {
      hist = lineItemHistoryRead(cfg.key);
      dd = el("div", { class: "ac-dropdown ac-fixed", role: "listbox" });
      // Keep focus on the input while the list is touched, so a tap on
      // a suggestion is never lost to the input's blur.
      dd.addEventListener("mousedown", (ev) => ev.preventDefault());
      dd.addEventListener("pointerdown", () => { pointerDown = true; clearTimeout(upTimer); });
      const release = () => { clearTimeout(upTimer); upTimer = setTimeout(() => { pointerDown = false; }, 400); };
      dd.addEventListener("pointerup", release);
      dd.addEventListener("pointercancel", release);
      document.body.appendChild(dd);
      document.addEventListener("pointerdown", onDocPointerDown, true);
      window.addEventListener("scroll", onScroll, true);
      _productNameAcActive = { owner: input, close };
    }
    place();
    refresh();
  }

  input.addEventListener("focus", open);
  input.addEventListener("click", () => { if (!dd) open(); });
  input.addEventListener("input", () => { if (dd) { place(); refresh(); } else open(); });
  input.addEventListener("blur", () => {
    clearTimeout(blurTimer);
    blurTimer = setTimeout(() => { if (!pointerDown) close(); }, 200);
  });
  input.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
}

// ---------------------------------------------------------------
// Additional email recipients (per job)
// ---------------------------------------------------------------
// Extra addresses this ONE job should also be emailed to, in addition to
// the fixed MWT recipients and the Designer Email. Stored on the job
// itself (job.additionalEmails, an array of strings) so they save and
// reopen with the draft. They are deliberately NOT added to any
// autocomplete history, and are never printed in the PDF.
function attachAdditionalEmails(block, job, opts) {
  if (!Array.isArray(job.additionalEmails)) job.additionalEmails = job.additionalEmails ? [String(job.additionalEmails)] : [];
  const wrap = el("div", { class: "extra-emails" });
  const rowsBox = el("div", {});
  const addBtn = el("button", { type: "button", class: "extra-email-add" }, "+ Add Email");
  wrap.appendChild(rowsBox);
  wrap.appendChild(addBtn);
  block.appendChild(wrap);

  function draw(focusLast) {
    rowsBox.innerHTML = "";
    job.additionalEmails.forEach((val, i) => {
      const input = el("input", {
        type: "email",
        placeholder: "Additional email",
        value: val || "",
        autocomplete: "off",
        oninput: (e) => { job.additionalEmails[i] = e.target.value; scheduleAutosave(); }
      });
      const rm = el("button", {
        type: "button",
        class: "extra-email-remove",
        title: "Remove this email",
        onclick: () => { job.additionalEmails.splice(i, 1); scheduleAutosave(); draw(false); }
      }, "Remove");
      const rowEl = el("div", { class: "extra-email-row" }, [input, rm]);
      rowsBox.appendChild(rowEl);
      // v46: only the "Send This Report To" sections (On-site / Sign-off) opt in to
      // remembered suggestions for the extra recipients; the measurement forms
      // keep their existing behavior.
      if (opts && opts.memory) {
        const idx = i;
        attachDesignerEmailAutocomplete(rowEl, input, null, job, null, true, (v) => { job.additionalEmails[idx] = v; });
      }
      if (focusLast && i === job.additionalEmails.length - 1) setTimeout(() => { try { input.focus(); } catch (e) { /* ignore */ } }, 0);
    });
  }
  addBtn.addEventListener("click", () => { job.additionalEmails.push(""); scheduleAutosave(); draw(true); });
  draw(false);
}

// The usable extra recipients for a job: blanks skipped, case-insensitive
// de-duplication (also against the Designer Email, so nobody is emailed
// twice), and any malformed entries reported separately.
function getAdditionalEmails(job) {
  const valid = [], invalid = [];
  const seen = new Set();
  const designer = getDesignerEmail(job).toLowerCase();
  if (designer) seen.add(designer);
  const raw = Array.isArray(job.additionalEmails) ? job.additionalEmails : [];
  raw.forEach((v) => {
    const e = String(v || "").trim();
    if (!e) return;
    if (!isValidEmailFormat(e)) { invalid.push(e); return; }
    const k = e.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    valid.push(e);
  });
  return { valid, invalid };
}

function fieldBlock(f, value, onChange) {
  const wrapper = el("div", { class: "field" + (f.fullWidth ? " full" : "") });
  const label = el("label", {}, [f.label, f.required ? el("span", { class: "req" }, "*") : null]);
  wrapper.appendChild(label);
  let input;
  if (f.type === "textarea") {
    input = el("textarea", { rows: 3, oninput: (e) => onChange(e.target.value) }, value || "");
  } else {
    input = el("input", {
      type: f.type === "email" ? "email" : f.type === "date" ? "date" : f.type === "number" ? "number" : "text",
      value: value || "",
      oninput: (e) => onChange(e.target.value)
    });
  }
  wrapper.appendChild(input);
  if (f.help) wrapper.appendChild(el("div", { class: "help-text" }, f.help));
  return wrapper;
}

function renderShipToBox() {
  const s = MWT_CONFIG.shipTo;
  return el("div", { class: "fixed-info-box" }, [
    el("div", {}, [el("span", { class: "lbl" }, "Company Name: "), s.companyName]),
    el("div", {}, [el("span", { class: "lbl" }, "Contact: "), s.contact]),
    el("div", {}, [el("span", { class: "lbl" }, "Street: "), s.street]),
    el("div", {}, [el("span", { class: "lbl" }, "City/State/Zip: "), s.cityStateZip]),
    el("div", {}, [el("span", { class: "lbl" }, "Phone: "), s.phone]),
    el("div", { style: "margin-top:6px;" }, [el("span", { class: "lbl" }, "Shipping Notes: "), s.shippingNotes])
  ]);
}

function renderCheckboxGroup(f, job) {
  const groupWrap = el("div", { class: "checkbox-group" });
  const current = new Set(job.fields[f.id] ? job.fields[f.id].split("|||") : []);
  f.options.forEach((opt) => {
    const checked = current.has(opt);
    const pill = el("label", { class: "checkbox-pill" + (checked ? " checked" : "") }, [
      el("input", {
        type: "checkbox",
        checked: checked ? "checked" : null,
        onchange: (e) => {
          if (e.target.checked) current.add(opt); else current.delete(opt);
          job.fields[f.id] = Array.from(current).join("|||");
          pill.classList.toggle("checked", e.target.checked);
          scheduleAutosave();
        }
      }),
      opt
    ]);
    groupWrap.appendChild(pill);
  });
  return groupWrap;
}

function renderYesNoCount(f, job) {
  const wrapper = el("div", { class: "field full" });
  wrapper.appendChild(el("label", {}, f.label));
  const val = job.fields[f.id] || "";
  const [yn, count] = val.split("|||");
  const row = el("div", { class: "yesno-row" });
  ["Yes", "No"].forEach((opt) => {
    row.appendChild(
      el("label", { class: "radio-opt" }, [
        el("input", {
          type: "radio",
          name: f.id,
          checked: yn === opt ? "checked" : null,
          onchange: () => { job.fields[f.id] = opt + "|||" + (countInput.value || ""); scheduleAutosave(); }
        }),
        opt
      ])
    );
  });
  const countInput = el("input", {
    type: "number",
    placeholder: "If yes, how many?",
    value: count || "",
    oninput: (e) => { const currentYn = (job.fields[f.id] || "").split("|||")[0] || ""; job.fields[f.id] = currentYn + "|||" + e.target.value; scheduleAutosave(); }
  });
  row.appendChild(countInput);
  wrapper.appendChild(row);
  if (f.help) wrapper.appendChild(el("div", { class: "help-text" }, f.help));
  return wrapper;
}

// ---------------------------------------------------------------
// Line items table
// ---------------------------------------------------------------

// ---------------------------------------------------------------
// Sticky line-item column header
// ---------------------------------------------------------------
// While the page scrolls, the red column header stays visible directly
// under the top bar and stops when the line-item table ends. The vertical
// behavior is pure CSS (position:sticky, see .line-header-sticky): a
// visual-only copy of the real header sits in a wrapper that contains
// ONLY the table, directly over the real header (the table is pulled up
// by the copy's exact height, so no space is added and nothing shifts).
// JavaScript only (re)measures the real column widths and top bar height
// on resize/orientation/size changes and mirrors .table-scroll's own
// horizontal scroll - nothing listens to vertical scrolling. The copy has
// no inputs, ignores pointer events and is removed with its table; the
// few shared listeners go away when the last table is gone.
const _lineHeaderStickies = new Set();
let _lineHeaderListening = false;
let _lineHeaderRaf = 0;
let _lineHeaderTopObserver = null;

// --line-header-top = the real, rendered height of the sticky top bar
// (which already includes any iPhone safe-area padding).
function _lineHeaderUpdateTop() {
  const bar = document.getElementById("topbar");
  if (!bar || !document.documentElement) return;
  document.documentElement.style.setProperty("--line-header-top", bar.getBoundingClientRect().height + "px");
}

function _lineHeaderRemeasureAll() {
  _lineHeaderUpdateTop();
  Array.from(_lineHeaderStickies).forEach((inst) => inst.measure());
}

function _lineHeaderOnResize() {
  if (_lineHeaderRaf) return;
  _lineHeaderRaf = requestAnimationFrame(() => { _lineHeaderRaf = 0; _lineHeaderRemeasureAll(); });
}

function _lineHeaderListen(on) {
  if (on === _lineHeaderListening) return;
  _lineHeaderListening = on;
  const act = on ? "addEventListener" : "removeEventListener";
  window[act]("resize", _lineHeaderOnResize);
  window[act]("orientationchange", _lineHeaderOnResize);
  if (on) {
    const bar = document.getElementById("topbar");
    if (bar && typeof ResizeObserver === "function") {
      _lineHeaderTopObserver = new ResizeObserver(_lineHeaderUpdateTop);
      _lineHeaderTopObserver.observe(bar);
    }
  } else if (_lineHeaderTopObserver) {
    try { _lineHeaderTopObserver.disconnect(); } catch (e) { /* ignore */ }
    _lineHeaderTopObserver = null;
  }
}

function attachStickyLineHeader(wrap, scroll, table) {
  const thead = table.querySelector("thead");
  if (!thead) return;

  const box = el("div", { class: "line-header-sticky", "aria-hidden": "true" });
  const copyTable = el("table", { class: "line-table" });
  box.appendChild(copyTable);
  wrap.insertBefore(box, scroll);

  let everConnected = false;
  let ro = null;

  function destroy() {
    _lineHeaderStickies.delete(inst);
    if (ro) { try { ro.disconnect(); } catch (e) { /* ignore */ } ro = null; }
    scroll.removeEventListener("scroll", syncX);
    scroll.style.marginTop = "";
    wrap.style.paddingTop = "";
    if (box.parentNode) box.parentNode.removeChild(box);
    if (!_lineHeaderStickies.size) _lineHeaderListen(false);
  }

  // Mirrors the table's own horizontal scroll position.
  function syncX() {
    copyTable.style.transform = "translateX(" + (-scroll.scrollLeft) + "px)";
  }
  scroll.addEventListener("scroll", syncX, { passive: true });

  // Copies the real header cells with their rendered widths, sizes the
  // copy exactly like the real header and pulls the table up under it.
  function measure() {
    if (!wrap.isConnected) {
      if (everConnected) destroy();
      return;
    }
    everConnected = true;
    const headH = thead.getBoundingClientRect().height;
    if (!(headH > 0)) { // not laid out / hidden
      box.style.display = "none";
      scroll.style.marginTop = "";
      wrap.style.paddingTop = "";
      return;
    }
    copyTable.innerHTML = "";
    const clone = thead.cloneNode(true);
    copyTable.appendChild(clone);
    const real = thead.querySelectorAll("th");
    const copy = clone.querySelectorAll("th");
    real.forEach((th, i) => {
      const w = th.getBoundingClientRect().width;
      if (copy[i]) { copy[i].style.width = w + "px"; copy[i].style.minWidth = w + "px"; copy[i].style.maxWidth = w + "px"; }
    });
    const tw = table.getBoundingClientRect().width;
    copyTable.style.width = tw + "px";
    copyTable.style.minWidth = tw + "px";
    const ct = scroll.clientTop, cl = scroll.clientLeft;
    box.style.display = "block";
    box.style.height = headH + "px";
    wrap.style.paddingTop = ct + "px"; // (padding, not margin, so it cannot collapse) puts the copy on the real header, inside the table's border
    box.style.marginLeft = cl + "px";
    box.style.width = scroll.clientWidth + "px";
    scroll.style.marginTop = (-(headH + ct)) + "px"; // the copy takes no extra space
    syncX();
  }

  const inst = { measure };
  _lineHeaderStickies.add(inst);
  _lineHeaderListen(true);
  _lineHeaderUpdateTop();
  if (typeof ResizeObserver === "function") {
    ro = new ResizeObserver(measure); // table/columns/rows or container width changed
    ro.observe(table);
    ro.observe(scroll);
  }
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(measure);
  // A table that never got attached to the page cleans itself up (one-shot).
  setTimeout(() => { if (!wrap.isConnected) destroy(); }, 3000);
}

function renderLineItemsTable(job, spec) {
  const container = el("div", {});
  if (spec.columns.length > 8) {
    container.appendChild(el("div", { class: "scroll-hint" }, "\u2190  Swipe or scroll to view all columns  \u2192"));
  }
  const scroll = el("div", { class: "table-scroll" });
  const table = el("table", { class: "line-table" });

  const thead = el("thead", {});
  const headRow = el("tr", {});
  headRow.appendChild(el("th", {}, "#"));
  spec.columns.forEach((c) => {
    headRow.appendChild(el("th", {}, [c.label, c.hint ? el("span", { class: "col-hint" }, c.hint) : null]));
  });
  if (spec.hasPhotoColumn) {
    headRow.appendChild(el("th", {}, "Photo"));
  }
  headRow.appendChild(el("th", {}, ""));
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = el("tbody", {});
  table.appendChild(tbody);

  function redrawRows() {
    tbody.innerHTML = "";
    job.lineItems.forEach((row, idx) => {
      if (!row.photos) row.photos = [];
      const tr = el("tr", {});
      tr.appendChild(el("td", { class: "rownum" }, String(idx + 1)));
      spec.columns.forEach((c) => {
        const td = el("td", c.id === "qty" ? { class: "qty-col" } : {});
        if (c.type === "select") {
          const select = el("select", {
            onchange: (e) => { row[c.id] = e.target.value; scheduleAutosave(); }
          });
          select.appendChild(el("option", { value: "" }, "\u2014"));
          c.options.forEach((opt) => {
            select.appendChild(el("option", { value: opt, selected: row[c.id] === opt ? "selected" : null }, opt));
          });
          td.appendChild(select);
        } else {
          const cellInput = el("input", {
            type: "text",
            value: row[c.id] || "",
            oninput: (e) => { row[c.id] = e.target.value; scheduleAutosave(); }
          });
          td.appendChild(cellInput);
          const acCfg = LINE_ITEM_AC[c.id];
          if (acCfg && (!acCfg.formType || acCfg.formType === job.formType)) attachProductNameAutocomplete(cellInput, row, c.id);
        }
        tr.appendChild(td);
      });

      if (spec.hasPhotoColumn) {
        const photoTd = el("td", { class: "photo-col" });
        const photoBtn = el("button", {
          class: "photo-row-btn" + ((row.photos && row.photos.length) ? " has-photos" : ""),
          title: "Photos for line " + (idx + 1),
          onclick: () => openLinePhotoManager(job, row, idx + 1, redrawRows)
        }, photoButtonLabel(row));
        photoTd.appendChild(photoBtn);
        tr.appendChild(photoTd);
      }

      const removeTd = el("td", { class: "remove-col" });
      removeTd.appendChild(
        el("button", {
          class: "remove-row-btn",
          title: "Remove row",
          onclick: () => {
            if (job.lineItems.length <= 1) {
              toast("At least one row must remain.");
              return;
            }
            const photoCount = (row.photos || []).length;
            openModal({
              title: "Remove line " + (idx + 1) + "?",
              body: "This removes line " + (idx + 1) + " from this job" +
                (photoCount ? ", including its " + photoCount + " attached photo" + (photoCount === 1 ? "" : "s") : "") +
                ". This cannot be undone.",
              confirmLabel: "Remove Line",
              confirmClass: "btn-danger",
              onConfirm: () => {
                job.lineItems.splice(idx, 1);
                scheduleAutosave();
                redrawRows();
              }
            });
          }
        }, "\u2715")
      );
      tr.appendChild(removeTd);
      tbody.appendChild(tr);
    });
  }
  redrawRows();

  scroll.appendChild(table);
  // The wrapper contains ONLY the table, so the sticky header ends with it.
  const stickyWrap = el("div", { class: "line-sticky-wrap" });
  stickyWrap.appendChild(scroll);
  container.appendChild(stickyWrap);
  attachStickyLineHeader(stickyWrap, scroll, table);

  const addBar = el("div", { class: "add-row-bar" });
  addBar.appendChild(
    el("button", {
      class: "btn btn-navy",
      onclick: () => {
        job.lineItems.push(makeBlankRow(spec.columns));
        scheduleAutosave();
        redrawRows();
      }
    }, "+ Add Row")
  );
  container.appendChild(addBar);
  return container;
}

// ---------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------

// ---------------------------------------------------------------
// Full-screen photo viewer (display-only)
// ---------------------------------------------------------------
// Opened by tapping a photo thumbnail (general attachments and per-line
// photos). It only READS the photo's already-stored dataUrl string and
// hands it to a single <img>; no copy, re-encode or resize of the image
// is made, only one viewer exists at a time, and nothing here touches
// the job, scheduleAutosave() or IndexedDB. Pinch zoom / pan / double-tap
// are handled natively with Pointer Events (no library), because the
// page viewport deliberately disables browser zoom. Closing removes the
// viewer DOM, its listeners and the <img> source, so nothing is retained.
// Closing uses the "click" event (never pointerup) so the browser's
// follow-up click can never land on the Remove button underneath.
let _photoViewerClose = null;

function openPhotoViewer(src, title) {
  if (!src) return;
  if (_photoViewerClose) _photoViewerClose();

  const MAX_SCALE = 6;
  const img = el("img", { class: "photo-viewer-img", alt: title || "Photo", draggable: "false" });
  const stage = el("div", { class: "photo-viewer-stage" }, [img]);
  const closeBtn = el("button", {
    type: "button",
    class: "photo-viewer-close",
    title: "Close",
    "aria-label": "Close photo",
    onclick: () => close()
  }, "✕");
  const viewer = el("div", { class: "photo-viewer", role: "dialog", "aria-modal": "true" }, [stage, closeBtn]);

  let scale = 1, tx = 0, ty = 0;
  let closed = false;
  let gestured = false;      // true once a drag/pinch happened - suppresses the tap-to-close click
  let lastTap = 0;
  let downX = 0, downY = 0;
  let prevDist = 0, prevMx = 0, prevMy = 0;
  const pointers = new Map();

  function apply() {
    img.style.transform = "translate(" + tx + "px," + ty + "px) scale(" + scale + ")";
  }
  function clampPan() {
    const maxX = Math.max(0, (img.offsetWidth * scale - stage.clientWidth) / 2);
    const maxY = Math.max(0, (img.offsetHeight * scale - stage.clientHeight) / 2);
    tx = Math.min(maxX, Math.max(-maxX, tx));
    ty = Math.min(maxY, Math.max(-maxY, ty));
  }
  // Sizes the <img> to the largest size that fits the screen at its own
  // aspect ratio (so it is never stretched), then re-applies the transform.
  function layout() {
    const nw = img.naturalWidth, nh = img.naturalHeight;
    const vw = stage.clientWidth, vh = stage.clientHeight;
    if (!nw || !nh || !vw || !vh) return;
    const fit = Math.min(vw / nw, vh / nh);
    img.style.width = Math.round(nw * fit) + "px";
    img.style.height = Math.round(nh * fit) + "px";
    clampPan();
    apply();
  }
  // Zoom to newScale keeping the content under stage-centre-relative point (mx,my).
  function zoomAbout(newScale, mx, my) {
    const s = Math.min(MAX_SCALE, Math.max(1, newScale));
    const ratio = s / scale;
    tx = mx - (mx - tx) * ratio;
    ty = my - (my - ty) * ratio;
    scale = s;
    if (scale <= 1.001) { scale = 1; tx = 0; ty = 0; }
    clampPan();
    apply();
  }
  function rel(e) {
    const r = stage.getBoundingClientRect();
    return { x: e.clientX - (r.left + r.width / 2), y: e.clientY - (r.top + r.height / 2) };
  }
  function pinchInfo() {
    const pts = Array.from(pointers.values());
    const a = pts[0], b = pts[1];
    const r = stage.getBoundingClientRect();
    return {
      dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      mx: (a.x + b.x) / 2 - (r.left + r.width / 2),
      my: (a.y + b.y) / 2 - (r.top + r.height / 2)
    };
  }

  function onDown(e) {
    if (e.target === closeBtn) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      gestured = false;
      downX = e.clientX; downY = e.clientY;
    } else if (pointers.size === 2) {
      gestured = true;
      const p = pinchInfo();
      prevDist = p.dist; prevMx = p.mx; prevMy = p.my;
    }
  }
  function onMove(e) {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
    prev.x = e.clientX; prev.y = e.clientY;
    if (pointers.size >= 2) {
      const p = pinchInfo();
      const s = Math.min(MAX_SCALE, Math.max(1, scale * (p.dist / prevDist)));
      const ratio = s / scale;
      // Keep the content under the previous pinch midpoint under the new one.
      tx = p.mx - (prevMx - tx) * ratio;
      ty = p.my - (prevMy - ty) * ratio;
      scale = s;
      prevDist = p.dist; prevMx = p.mx; prevMy = p.my;
      clampPan();
      apply();
    } else {
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 8) gestured = true;
      if (scale > 1) {
        tx += dx; ty += dy;
        clampPan();
        apply();
      }
    }
  }
  function onUp(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (scale <= 1.02) { scale = 1; tx = 0; ty = 0; apply(); }
    if (pointers.size === 1) {
      // Finger lifted from a pinch: continue as a pan from the remaining finger.
      gestured = true;
      const rest = pointers.values().next().value;
      downX = rest.x; downY = rest.y;
    }
    // Double-tap on the image toggles between fit and 2.5x.
    if (e.type === "pointerup" && !gestured && pointers.size === 0 && e.target === img) {
      const now = Date.now();
      if (now - lastTap < 320) {
        lastTap = 0;
        const c = rel(e);
        if (scale > 1) zoomAbout(1, 0, 0); else zoomAbout(2.5, c.x, c.y);
      } else {
        lastTap = now;
      }
    }
  }
  // Tap on the dark area outside the photo closes the viewer; taps on the
  // photo itself, or the end of a drag/pinch, never do.
  function onClick(e) {
    if (gestured) { gestured = false; return; }
    if (e.target === viewer || e.target === stage) close();
  }
  function onKey(e) {
    if (e.key === "Escape") close();
  }

  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey);
    window.removeEventListener("resize", layout);
    viewer.removeEventListener("pointerdown", onDown);
    viewer.removeEventListener("pointermove", onMove);
    viewer.removeEventListener("pointerup", onUp);
    viewer.removeEventListener("pointercancel", onUp);
    viewer.removeEventListener("click", onClick);
    img.onload = null;
    img.onerror = null;
    img.removeAttribute("src");
    pointers.clear();
    viewer.remove();
    if (_photoViewerClose === close) _photoViewerClose = null;
  }

  viewer.addEventListener("pointerdown", onDown);
  viewer.addEventListener("pointermove", onMove);
  viewer.addEventListener("pointerup", onUp);
  viewer.addEventListener("pointercancel", onUp);
  viewer.addEventListener("click", onClick);
  document.addEventListener("keydown", onKey);
  window.addEventListener("resize", layout);
  img.onload = () => { layout(); img.classList.add("ready"); };
  img.onerror = () => { toast("Could not display this photo.", "error"); close(); };

  _photoViewerClose = close;
  document.body.appendChild(viewer);
  img.src = src;
}

function renderAttachments(job) {
  const wrap = el("div", {});
  const list = el("div", { class: "attach-list" });

  function redraw() {
    list.innerHTML = "";
    job.attachments.forEach((att) => {
      const isImg = att.type && att.type.startsWith("image/");
      const chip = el("div", { class: "attach-chip" + (isImg ? " has-thumb" : "") }, [
        isImg ? el("img", { class: "thumb", src: att.dataUrl, title: "Tap to enlarge", onclick: () => openPhotoViewer(att.dataUrl, att.name) }) : null,
        el("span", {}, att.name + " (" + humanSize(att.size) + ")"),
        el("button", {
          class: "remove",
          title: "Remove attachment",
          onclick: () => {
            job.attachments = job.attachments.filter((a) => a.id !== att.id);
            scheduleAutosave();
            redraw();
          }
        }, "\u2715")
      ]);
      list.appendChild(chip);
    });
  }
  redraw();

  const drop = el("div", { class: "file-drop" }, "Tap to add photos or files (JPG, PNG, PDF, MOV, MP4)");
  const input = el("input", {
    type: "file",
    accept: "image/*,video/*,.pdf",
    multiple: "multiple",
    style: "display:none;",
    onchange: async (e) => {
      const files = Array.from(e.target.files || []);
      for (const file of files) {
        try {
          // Images get the same compression already used for per-line
          // photos (matches compressImageFile's own JPEG output/size
          // accounting exactly) - non-image attachments (PDF, MOV, MP4,
          // etc.) are read as-is, completely unchanged. This only
          // affects NEW uploads; any already-saved job's existing
          // attachments keep whatever bytes they already have and
          // continue to render exactly as before.
          const isImage = file.type && file.type.startsWith("image/");
          if (isImage) {
            const dataUrl = await compressImageFile(file);
            job.attachments.push({
              id: uid(),
              name: file.name,
              type: "image/jpeg",
              size: Math.round(dataUrl.length * 0.75),
              dataUrl
            });
          } else {
            const dataUrl = await fileToDataUrl(file);
            job.attachments.push({
              id: uid(),
              name: file.name,
              type: file.type,
              size: file.size,
              dataUrl
            });
          }
        } catch (err) {
          toast("Could not read " + file.name + ": " + err.message, "error");
        }
      }
      const totalBytes = totalJobPhotoBytes(job);
      if (totalBytes > MWT_CONFIG.attachmentWarningBytes) {
        toast("Heads up: attachments on this job are getting large (" + humanSize(totalBytes) + "). Storage may become slow on this tablet.", "error");
      }
      scheduleAutosave();
      redraw();
      e.target.value = "";
    }
  });
  drop.addEventListener("click", () => input.click());

  wrap.appendChild(list);
  wrap.appendChild(drop);
  wrap.appendChild(input);
  return wrap;
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error("read failed"));
    reader.readAsDataURL(file);
  });
}

function humanSize(bytes) {
  if (!bytes) return "0 KB";
  const kb = bytes / 1024;
  if (kb < 1024) return Math.round(kb) + " KB";
  return (kb / 1024).toFixed(1) + " MB";
}

// ---------------------------------------------------------------
// Per-line-item photos (Blinds & Shades "camera" column)
// ---------------------------------------------------------------

function photoButtonLabel(row) {
  const n = (row.photos || []).length;
  if (!n) return "\uD83D\uDCF7";
  return "\uD83D\uDCF7 " + n;
}

// Downscales + re-compresses a photo before it's stored, so a job with
// several full-resolution phone photos doesn't balloon local storage or
// the generated PDF. Applied only to the new per-line-item photo feature;
// the general Photos/Files attachments elsewhere are left untouched.
function compressImageFile(file, maxDim, quality) {
  maxDim = maxDim || 1600;
  quality = quality || 0.82;
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width >= height) {
            height = Math.round(height * (maxDim / width));
            width = maxDim;
          } else {
            width = Math.round(width * (maxDim / height));
            height = maxDim;
          }
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, width, height);
        try {
          resolve(canvas.toDataURL("image/jpeg", quality));
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = () => reject(new Error("could not load image"));
      img.src = reader.result;
    };
    reader.onerror = () => reject(reader.error || new Error("read failed"));
    reader.readAsDataURL(file);
  });
}

function totalJobPhotoBytes(job) {
  let total = (job.attachments || []).reduce((sum, a) => sum + (a.size || 0), 0);
  (job.lineItems || []).forEach((row) => {
    total += (row.photos || []).reduce((sum, p) => sum + (p.size || 0), 0);
  });
  return total;
}

function openLinePhotoManager(job, row, lineNumber, onChange) {
  if (!row.photos) row.photos = [];
  const overlay = el("div", { class: "modal-overlay", onclick: (e) => { if (e.target === overlay) close(); } });
  const modal = el("div", { class: "modal" });
  modal.appendChild(el("h3", {}, "Photos \u2014 Line " + lineNumber));

  const grid = el("div", { class: "attach-list" });
  modal.appendChild(grid);

  function redraw() {
    grid.innerHTML = "";
    if (!row.photos.length) {
      grid.appendChild(el("div", { class: "help-text" }, "No photos yet for this line."));
    }
    row.photos.forEach((p) => {
      const chip = el("div", { class: "attach-chip has-thumb" }, [
        el("img", { class: "thumb thumb-lg", src: p.dataUrl, title: "Tap to enlarge", onclick: () => openPhotoViewer(p.dataUrl, p.name) }),
        el("span", {}, (p.name || "Photo") + " (" + humanSize(p.size) + ")"),
        el("button", {
          class: "remove",
          title: "Remove this photo",
          onclick: () => {
            row.photos = row.photos.filter((x) => x.id !== p.id);
            scheduleAutosave();
            redraw();
            if (onChange) onChange();
          }
        }, "\u2715")
      ]);
      grid.appendChild(chip);
    });
  }
  redraw();

  const fileInput = el("input", {
    type: "file",
    accept: "image/*",
    multiple: "multiple",
    style: "display:none;",
    onchange: async (e) => {
      const files = Array.from(e.target.files || []);
      for (const file of files) {
        try {
          const dataUrl = await compressImageFile(file);
          row.photos.push({
            id: uid(),
            name: file.name,
            type: "image/jpeg",
            size: Math.round(dataUrl.length * 0.75),
            dataUrl
          });
        } catch (err) {
          toast("Could not process " + file.name + ": " + err.message, "error");
        }
      }
      const totalBytes = totalJobPhotoBytes(job);
      if (totalBytes > MWT_CONFIG.attachmentWarningBytes) {
        toast("Heads up: photos on this job are getting large (" + humanSize(totalBytes) + "). Storage may become slow on this tablet.", "error");
      }
      scheduleAutosave();
      redraw();
      if (onChange) onChange();
      e.target.value = "";
    }
  });

  // A single generic file input works, but on iPad it's not always
  // obvious that tapping it can open the camera - so we offer two
  // explicit, clearly-labeled buttons instead. "Take Photo" uses the
  // capture attribute to jump straight to the camera; "Choose Photo"
  // opens the normal photo library picker (and still allows selecting
  // several photos at once). Both funnel into the same fileInput above,
  // just toggling the capture attribute right before opening it.
  const takePhotoBtn = el("button", {
    class: "btn btn-navy",
    style: "margin-top:10px;",
    onclick: () => {
      fileInput.removeAttribute("multiple");
      fileInput.setAttribute("capture", "environment");
      fileInput.click();
    }
  }, "\uD83D\uDCF7 Take Photo");

  const choosePhotoBtn = el("button", {
    class: "btn btn-outline",
    style: "margin-top:10px;",
    onclick: () => {
      fileInput.removeAttribute("capture");
      fileInput.setAttribute("multiple", "multiple");
      fileInput.click();
    }
  }, "\uD83D\uDDBC Choose Photo");

  const photoBtnRow = el("div", { class: "btn-row" });
  photoBtnRow.appendChild(takePhotoBtn);
  photoBtnRow.appendChild(choosePhotoBtn);
  modal.appendChild(photoBtnRow);
  modal.appendChild(fileInput);

  const btnRow = el("div", { class: "btn-row" });
  btnRow.appendChild(el("button", { class: "btn btn-outline", onclick: close }, "Close"));
  modal.appendChild(btnRow);

  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  function close() { overlay.remove(); }
}

// ---------------------------------------------------------------
// Form -> job data collection (reads any inputs not bound live)
// ---------------------------------------------------------------

function collectFormData() {
  // Most fields write directly into state.currentJob via closures as the
  // installer types, so there's usually nothing left to pull here. This
  // exists so Save/PDF/Submit always work from a fully up-to-date object
  // even if a change event hasn't fired yet (e.g. a field still focused).
  return state.currentJob;
}

function validateRequired(job, schema) {
  const missing = [];
  (schema.sections || []).forEach((section) => {
    section.fields.forEach((f) => {
      if (f.required && !(job.fields[f.id] || "").toString().trim()) {
        missing.push(f.label);
      }
    });
  });
  // Required line-item columns (e.g. Control Side / IB-OB-Ceiling on
  // Blinds & Shades) - same "required: true" convention as the section
  // fields above, extended to schema.lineItems.columns. Only columns
  // explicitly marked required are checked, against every existing line
  // item, so a form with no required columns costs nothing extra here.
  // This only ever runs where validateRequired() already ran (Submit &
  // Send) - Save/autosave never call this function, so drafts remain
  // fully allowed to have incomplete line items.
  const lineItemColumns = (schema.lineItems && schema.lineItems.columns) || [];
  const requiredColumns = lineItemColumns.filter((c) => c.required);
  if (requiredColumns.length) {
    (job.lineItems || []).forEach((row, idx) => {
      requiredColumns.forEach((c) => {
        const value = (row[c.id] || "").toString().trim();
        // A required select column (e.g. Control Side, IB / OB /
        // Ceiling) is only satisfied by an EXACT match against one of
        // its own options - not merely "non-empty". This matters
        // specifically for backward compatibility: the old Blinds &
        // Shades "controls" field used to be free text, so an existing
        // saved job can still have a legacy value like "Tilt Left"
        // sitting in row.controls. That value is non-empty but isn't
        // one of the new R/L/RL choices, so the renderer already shows
        // the dropdown as unselected for it - validation must agree
        // with what's visibly selected, or Submit & Send could succeed
        // without the installer ever having picked a valid option. The
        // stored legacy value itself is never touched here - only
        // read - so the job still opens and saves as a draft normally
        // until the installer explicitly changes the field.
        const isValid = c.type === "select" && Array.isArray(c.options)
          ? c.options.indexOf(row[c.id]) !== -1
          : !!value;
        if (!isValid) {
          missing.push("Line " + (idx + 1) + ": " + c.label);
        }
      });
    });
  }
  return missing;
}

// ---------------------------------------------------------------
// Action bar: Save / PDF / Submit
// ---------------------------------------------------------------

function renderActionBar(job, schema) {
  const bar = el("div", { class: "action-bar" });

  const saveBtn = el("button", {
    class: "btn btn-outline",
    onclick: async () => {
      collectFormData();
      // Same revision-based guard as autosave: Manual Save always saves
      // whatever is currently on screen (the latest state, since
      // job.fields/lineItems are mutated in place as the installer
      // types), but if a NEWER edit happens while this save is still
      // awaiting IndexedDB, that edit will have bumped the revision and
      // scheduled its own autosave - so this save's own completion
      // must not clear "Unsaved changes" out from under it.
      const scheduledJob = job;
      const scheduledRevision = _latestEditRevision(job.id);
      try {
        await persistJob(job, { editRevision: scheduledRevision });
        if (state.currentJob === scheduledJob && _latestEditRevision(scheduledJob.id) === scheduledRevision) {
          state.dirty = false;
        }
        toast("Job saved.", "success");
      } catch (err) {
        // persistJob() already shows its own clear error and sets the
        // indicator to its error state - avoid a second, contradictory
        // "Job saved" success toast on top of that.
      }
    }
  }, "\uD83D\uDCBE  Save");

  const pdfBtn = el("button", {
    class: "btn btn-navy",
    onclick: async () => {
      collectFormData();
      try {
        await persistJob(job, { silent: true });
      } catch (err) {
        // Do NOT proceed to PDF generation on a job that failed to
        // save - the job remains open/untouched here. persistJob() was
        // called with {silent:true} so it does not show its own toast
        // for this attempt; show one clear, Preview-specific message
        // instead so the installer isn't left with no feedback at all.
        toast("This job could not be saved, so the PDF preview was not opened. Please keep this job open.", "error");
        return;
      }
      await previewPdf(job, schema);
    }
  }, "\uD83D\uDCC4  Preview PDF");

  const submitBtn = el("button", {
    class: "btn btn-primary",
    onclick: () => confirmSubmit(job, schema)
  }, "\u2713  Submit & Send");

  bar.appendChild(saveBtn);
  bar.appendChild(pdfBtn);
  bar.appendChild(el("div", { class: "spacer" }));
  bar.appendChild(submitBtn);
  return bar;
}

// ---------------------------------------------------------------
// PDF viewer (Preview PDF / Admin View PDF)
//
// Renders every page of the generated PDF directly inside the app
// using PDF.js, as stacked <canvas> elements the user scrolls through
// vertically - the same code path on desktop, iPhone, iPad, Android,
// and installed PWA mode. There is no intermediate menu: tapping
// Preview PDF (or View PDF) opens straight into the rendered pages.
//
// This replaces an earlier iframe/Blob-URL/data-URI approach that
// looked reasonable in headless testing but failed on real iPhone/iPad
// hardware (the iframe only rendered page 1; window.open() on a
// data: URI opened a blank Safari tab). PDF.js sidesteps browser PDF
// handling entirely by decoding and drawing the PDF itself, so there's
// nothing platform-specific left to fail.
// ---------------------------------------------------------------

// Resolves a vendor/pdfjs file to an absolute URL relative to this
// page's own location (works whether the app is hosted at a domain
// root or under a subpath) - matches how every other vendor file in
// this project (e.g. vendor/jspdf.umd.min.js) is referenced relative
// to index.html, not relative to js/app.js.
function pdfjsAssetUrl(filename) {
  return new URL("vendor/pdfjs/" + filename, document.baseURI).href;
}

let _pdfjsLibPromise = null;
function loadPdfJs() {
  if (!_pdfjsLibPromise) {
    _pdfjsLibPromise = import(pdfjsAssetUrl("pdf.min.mjs")).then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = pdfjsAssetUrl("pdf.worker.min.mjs");
      return lib;
    }).catch((err) => {
      // Do NOT permanently cache a rejected promise here - a transient
      // failure loading the PDF.js module itself (e.g. a flaky network
      // blip on first use) would otherwise silently break every later
      // PDF view for the rest of the session, with no way to recover
      // short of a full page reload. Resetting to null lets the very
      // next call try importing again from scratch.
      _pdfjsLibPromise = null;
      throw err;
    });
  }
  return _pdfjsLibPromise;
}

// ---------------------------------------------------------------
// PDF viewer zoom (display-only)
// ---------------------------------------------------------------
// Shared by the Installer Preview PDF viewer and the Admin single-page
// viewer. It only changes the CSS display size of the canvases that are
// ALREADY rendered - the PDF is never regenerated and PDF.js is never
// asked to re-render, so there is no extra memory or CPU per pinch.
//   - Two-finger pinch zooms between 1x and 4x around the fingers;
//     double-tap toggles 1x <-> 2.5x.
//   - While zoomed, the scroller's own native overflow scrolling pans
//     (one finger, both axes). At 1x nothing is changed: the viewer
//     keeps its normal vertical scrolling.
//   - Touch listeners are removed by detach(), which both viewers call
//     when they close; reset() restores the exact original canvas sizes.
function attachPdfZoom(scroller) {
  const MAX_SCALE = 4;
  const DOUBLE_TAP_SCALE = 2.5;
  let scale = 1;
  const base = new Map(); // canvas -> its original (1x) inline width/height
  let pinching = false, startDist = 0, startScale = 1;
  let tapMoved = true, tapStartT = 0, lastTap = 0, lastTapX = 0, lastTapY = 0, tapX = 0, tapY = 0;

  // Allows native one-finger scrolling but hands pinch gestures to us.
  scroller.style.touchAction = "pan-x pan-y";

  function liveCanvases() {
    return Array.from(scroller.querySelectorAll("canvas.pdf-page-canvas"))
      .filter((c) => c.getBoundingClientRect().width > 0);
  }
  function restoreBase() {
    base.forEach((b, c) => {
      c.style.width = b.w;
      c.style.height = b.h;
      c.style.maxWidth = "";
      c.style.flexShrink = "";
      c.style.alignSelf = "";
      c.style.marginLeft = "";
      c.style.marginRight = "";
    });
    base.clear();
    scale = 1;
  }
  // Sets the zoom, keeping the point of the page under (midX, midY)
  // (client coordinates) fixed on screen.
  function setScale(next, midX, midY) {
    next = Math.min(MAX_SCALE, Math.max(1, next));
    if (next === scale) return;
    const canvases = liveCanvases();
    if (!canvases.length) return;
    if (scale === 1) {
      base.clear();
      canvases.forEach((c) => {
        const r = c.getBoundingClientRect();
        base.set(c, { w: c.style.width, h: c.style.height, wn: parseFloat(c.style.width) || r.width, hn: parseFloat(c.style.height) || r.height });
      });
    }
    // Anchor = the canvas nearest the focal point, and where in it.
    let anchor = null, best = Infinity;
    canvases.forEach((c) => {
      const r = c.getBoundingClientRect();
      const d = midY < r.top ? r.top - midY : (midY > r.bottom ? midY - r.bottom : 0);
      if (d < best) {
        best = d;
        anchor = {
          c,
          u: Math.min(1, Math.max(0, (midX - r.left) / r.width)),
          v: Math.min(1, Math.max(0, (midY - r.top) / r.height))
        };
      }
    });
    if (next === 1) {
      restoreBase();
    } else {
      scale = next;
      base.forEach((b, c) => {
        c.style.width = (b.wn * scale) + "px";
        c.style.height = (b.hn * scale) + "px";
        c.style.maxWidth = "none";
        c.style.flexShrink = "0";
        // Auto margins centre the page when it fits and fall back to the
        // left edge (still fully scrollable) when it is wider than the view.
        c.style.alignSelf = "flex-start";
        c.style.marginLeft = "auto";
        c.style.marginRight = "auto";
      });
    }
    if (anchor) {
      const r = anchor.c.getBoundingClientRect();
      scroller.scrollTop += (r.top + anchor.v * r.height) - midY;
      scroller.scrollLeft += (r.left + anchor.u * r.width) - midX;
    }
    if (scale === 1) scroller.scrollLeft = 0; // back to the normal centred position
  }

  function dist(t) { return Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY) || 1; }
  function mid(t) { return { x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 }; }

  function endPinch() {
    if (!pinching) return;
    pinching = false;
    scroller.style.overflow = "";
    if (scale < 1.02 && scale !== 1) {
      const r = scroller.getBoundingClientRect();
      setScale(1, r.left + r.width / 2, r.top + r.height / 2);
    }
  }
  function onTouchStart(e) {
    if (e.touches.length === 2) {
      pinching = true;
      startDist = dist(e.touches);
      startScale = scale;
      tapMoved = true;
      // Native scrolling must not fight the pinch's own repositioning.
      scroller.style.overflow = "hidden";
      if (e.cancelable) e.preventDefault();
    } else if (e.touches.length === 1) {
      tapMoved = false;
      tapStartT = Date.now();
      tapX = e.touches[0].clientX;
      tapY = e.touches[0].clientY;
    } else {
      tapMoved = true;
    }
  }
  function onTouchMove(e) {
    if (pinching && e.touches.length >= 2) {
      if (e.cancelable) e.preventDefault();
      const m = mid(e.touches);
      setScale(startScale * (dist(e.touches) / startDist), m.x, m.y);
    } else if (!tapMoved && e.touches.length === 1) {
      if (Math.hypot(e.touches[0].clientX - tapX, e.touches[0].clientY - tapY) > 10) tapMoved = true;
    }
  }
  function onTouchEnd(e) {
    if (pinching) {
      if (e.touches.length < 2) endPinch();
      return;
    }
    if (e.touches.length === 0 && !tapMoved && e.changedTouches.length === 1 && Date.now() - tapStartT < 300) {
      const t = e.changedTouches[0];
      const now = Date.now();
      if (now - lastTap < 300 && Math.hypot(t.clientX - lastTapX, t.clientY - lastTapY) < 40) {
        lastTap = 0;
        setScale(scale > 1 ? 1 : DOUBLE_TAP_SCALE, t.clientX, t.clientY);
      } else {
        lastTap = now;
        lastTapX = t.clientX;
        lastTapY = t.clientY;
      }
    }
  }
  function onTouchCancel() {
    tapMoved = true;
    endPinch();
  }
  // Safari's own page-zoom gesture events - suppressed so only our
  // pinch handling applies inside the viewer.
  function onGesture(e) { e.preventDefault(); }

  const opts = { passive: false };
  scroller.addEventListener("touchstart", onTouchStart, opts);
  scroller.addEventListener("touchmove", onTouchMove, opts);
  scroller.addEventListener("touchend", onTouchEnd, opts);
  scroller.addEventListener("touchcancel", onTouchCancel, opts);
  scroller.addEventListener("gesturestart", onGesture, opts);
  scroller.addEventListener("gesturechange", onGesture, opts);
  scroller.addEventListener("gestureend", onGesture, opts);

  return {
    // Back to the exact original 1x canvas sizes and gesture state.
    reset() {
      const wasZoomed = scale !== 1;
      pinching = false;
      tapMoved = true;
      lastTap = 0;
      scroller.style.overflow = "";
      restoreBase();
      scroller.scrollLeft = 0;
      if (wasZoomed) scroller.scrollTop = 0; // a page opened after zooming starts at its top
    },
    // Removes every listener this zoom added and resets all state.
    detach() {
      scroller.removeEventListener("touchstart", onTouchStart, opts);
      scroller.removeEventListener("touchmove", onTouchMove, opts);
      scroller.removeEventListener("touchend", onTouchEnd, opts);
      scroller.removeEventListener("touchcancel", onTouchCancel, opts);
      scroller.removeEventListener("gesturestart", onGesture, opts);
      scroller.removeEventListener("gesturechange", onGesture, opts);
      scroller.removeEventListener("gestureend", onGesture, opts);
      pinching = false;
      tapMoved = true;
      lastTap = 0;
      scroller.style.overflow = "";
      scroller.style.touchAction = "";
      restoreBase();
    }
  };
}

async function showPdfDocument(blob, opts) {
  opts = opts || {};
  const title = opts.title || "PDF";

  const overlay = el("div", { class: "pdf-viewer-overlay" });
  const closeBtn = el("button", { class: "btn btn-outline pdf-viewer-close" }, "Close");
  const bar = el("div", { class: "pdf-viewer-bar" }, [
    el("div", { class: "pdf-viewer-title" }, title),
    closeBtn
  ]);
  const pageList = el("div", { class: "pdf-page-list" },
    el("div", { class: "help-text", style: "padding:30px;text-align:center;color:#fff;" }, "Loading PDF\u2026")
  );
  overlay.appendChild(bar);
  overlay.appendChild(pageList);
  document.body.appendChild(overlay);
  document.body.classList.add("pdf-viewer-open");

  let pdfDoc = null;
  const renderedCanvases = [];
  let pdfZoom = null;
  let viewerClosed = false;

  // Frees the decoded PDF and every rendered canvas's pixel buffer as
  // soon as the preview closes, rather than leaving them for the
  // garbage collector to get to eventually - matters on iPhone/iPad
  // where a job's PDF can include several photo pages.
  function cleanup() {
    viewerClosed = true;
    if (pdfZoom) { pdfZoom.detach(); pdfZoom = null; }
    renderedCanvases.forEach((canvas) => {
      const ctx = canvas.getContext("2d");
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      canvas.width = 0;
      canvas.height = 0;
    });
    renderedCanvases.length = 0;
    if (pdfDoc) {
      try { pdfDoc.destroy(); } catch (e) { /* ignore */ }
      pdfDoc = null;
    }
    overlay.remove();
    document.body.classList.remove("pdf-viewer-open");
  }

  closeBtn.addEventListener("click", cleanup);

  try {
    const pdfjsLib = await loadPdfJs();
    const arrayBuffer = await blob.arrayBuffer();
    const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
    pdfDoc = await loadingTask.promise;

    pageList.innerHTML = "";

    // Fit each page to the available width. Resolution is capped
    // (devicePixelRatio limited to 2x) so a high-DPI iPad doesn't render
    // an unnecessarily huge canvas for every page of a multi-page,
    // multi-photo PDF - and pages are rendered one at a time (awaited
    // in sequence, not in parallel) to keep peak memory bounded rather
    // than decoding every page's bitmap simultaneously.
    const containerWidth = Math.max(Math.min(overlay.clientWidth || window.innerWidth, 900) - 24, 280);
    const isSmallPortrait =
      window.innerWidth < 500 &&
      window.innerHeight > window.innerWidth;
    const pixelRatio = Math.min(
      window.devicePixelRatio || 1,
      isSmallPortrait ? 3 : 2
    );

    for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      const baseViewport = page.getViewport({ scale: 1 });
      const fitScale = containerWidth / baseViewport.width;
      const displayViewport = page.getViewport({ scale: fitScale });
      const renderViewport = page.getViewport({ scale: fitScale * pixelRatio });

      const canvas = el("canvas", { class: "pdf-page-canvas" });
      canvas.width = Math.round(renderViewport.width);
      canvas.height = Math.round(renderViewport.height);
      canvas.style.width = Math.round(displayViewport.width) + "px";
      canvas.style.height = Math.round(displayViewport.height) + "px";
      pageList.appendChild(canvas);
      renderedCanvases.push(canvas);

      const ctx = canvas.getContext("2d");
      await page.render({ canvasContext: ctx, viewport: renderViewport }).promise;
      page.cleanup();
    }
    // Zoom is enabled once every page is drawn (opens at 1x as before).
    if (!viewerClosed) pdfZoom = attachPdfZoom(pageList);
  } catch (err) {
    console.error(err);
    pageList.innerHTML = "";
    pageList.appendChild(
      el("div", { class: "needs-review-banner", style: "margin:20px;" }, "Could not display the PDF: " + err.message)
    );
  }
}

// ---------------------------------------------------------------
// Large-photo-job PDF optimization (rendering-time only)
//
// A genuinely photo-heavy regular job (Matthew's real stress case:
// ~172 line items, ~40 photos) could freeze the iPad while
// buildJobPdfBlob() was synchronously running every photo at its full
// stored resolution through jsPDF. This never touches the STORED
// photo data (row.photos[].dataUrl / job.attachments[].dataUrl) at
// all - only a temporary, in-memory-only, resized/recompressed copy of
// each image is ever handed to jsPDF's addImage() when large-photo
// mode is active, one photo at a time, and only for jobs that actually
// need it (line-item COUNT alone never triggers this).
// ---------------------------------------------------------------

const LARGE_PHOTO_JOB_IMAGE_COUNT_THRESHOLD = 20;
const LARGE_PHOTO_JOB_BYTES_THRESHOLD = 12 * 1024 * 1024; // 12 MB
const VERY_LARGE_PHOTO_JOB_IMAGE_COUNT_THRESHOLD = 40;
const VERY_LARGE_PHOTO_JOB_BYTES_THRESHOLD = 25 * 1024 * 1024; // ~25 MB

// Adaptive PDF-rendering-time compression profiles. A normal/small job
// (below the "large" thresholds) is never recompressed at all - the
// original stored image data is used exactly as before this change.
// These are photos shown as relatively small project-photo thumbnails
// inside the PDF, so each profile is tuned for a strong visual-
// quality/file-size balance at that size, not archival fidelity.
const PHOTO_COMPRESSION_PROFILES = {
  large: { maxDim: 900, quality: 0.68 },
  veryLarge: { maxDim: 800, quality: 0.62 }
};

// Prefers the recorded `size` field (set at upload time), but safely
// estimates from the dataUrl's own length for older records that may
// not have perfect size metadata - never treats a missing size as
// zero, since that could under-count and fail to activate large-photo
// mode for a job that genuinely needs it.
function estimateStoredImageBytes(item) {
  if (item && typeof item.size === "number" && item.size > 0) return item.size;
  if (item && typeof item.dataUrl === "string" && item.dataUrl.length) {
    // Base64 encodes 3 bytes as 4 characters - the same length*0.75
    // approximation already used elsewhere in this app (see
    // compressImageFile's own size accounting) for exactly this
    // purpose.
    return Math.round(item.dataUrl.length * 0.75);
  }
  return 0;
}

// Every image that will actually be rendered in the PDF, in the same
// order pdf.js renders them (line-item photos first, then image
// attachments) - used both for large-photo-job detection and to give
// buildJobPdfBlob() a total count for "Preparing photo X of Y"
// progress. Never includes non-image attachments.
function collectJobPdfImages(job) {
  const images = [];
  (job.lineItems || []).forEach((row) => {
    (row.photos || []).forEach((p) => { images.push(p); });
  });
  (job.attachments || []).forEach((a) => {
    if (a.type && a.type.startsWith("image/")) images.push(a);
  });
  return images;
}

// Determines which PDF-rendering-time photo compression profile a job
// falls into, based on total in-PDF image count and estimated total
// source bytes - never based on line-item count alone (172 text-only
// measurement rows is not, on its own, a reason to recompress
// anything). "veryLarge" takes precedence whenever EITHER of its own
// thresholds is reached, even if the job would also independently
// qualify for "large" - a job is only ever in exactly one profile.
// Returns null for a normal job: use the original stored image data
// completely unmodified, exactly as before this change.
function getPhotoCompressionProfile(job) {
  const images = collectJobPdfImages(job);
  let totalBytes = 0;
  for (const img of images) totalBytes += estimateStoredImageBytes(img);

  if (images.length >= VERY_LARGE_PHOTO_JOB_IMAGE_COUNT_THRESHOLD || totalBytes >= VERY_LARGE_PHOTO_JOB_BYTES_THRESHOLD) {
    return "veryLarge";
  }
  if (images.length >= LARGE_PHOTO_JOB_IMAGE_COUNT_THRESHOLD || totalBytes >= LARGE_PHOTO_JOB_BYTES_THRESHOLD) {
    return "large";
  }
  return null;
}


// Produces a TEMPORARY, resized/recompressed copy of an existing
// stored dataURL for PDF rendering only - takes a dataURL directly
// (not a File), unlike compressImageFile() above, which is the
// existing UPLOAD-time compression helper and is left completely
// untouched by this. The original dataURL passed in is only ever read,
// never mutated, and the returned value is not written back anywhere -
// callers use it for one addImage() call and then let it go.
function compressDataUrlForPdf(dataUrl, maxDim, quality) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      // The ENTIRE processing body is wrapped here - resize math,
      // canvas creation, getContext, drawImage, and toDataURL - so that
      // an exception at ANY of those steps properly rejects the promise
      // instead of potentially throwing uncaught inside this plain
      // onload callback and leaving the promise pending forever. That
      // matters especially here: this feature exists specifically for
      // memory-constrained iPads, where a stuck-pending optimization
      // could stall the whole submission.
      let canvas = null;
      try {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width >= height) {
            height = Math.round(height * (maxDim / width));
            width = maxDim;
          } else {
            width = Math.round(width * (maxDim / height));
            height = maxDim;
          }
        }
        canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Could not get a 2D canvas context for PDF image optimization.");
        ctx.drawImage(img, 0, 0, width, height);
        const optimized = canvas.toDataURL("image/jpeg", quality);
        resolve(optimized);
      } catch (err) {
        reject(err);
      } finally {
        // Release the temporary canvas either way - success or
        // failure - never left referencing pixel data longer than this
        // one photo's turn. The original dataUrl/img.src passed in is
        // never touched here, only read.
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
          canvas = null;
        }
      }
    };
    img.onerror = () => reject(new Error("Could not load image for PDF optimization"));
    img.src = dataUrl;
  });
}

// iOS-safe yield: requestAnimationFrame alone can be throttled/starved
// under heavy synchronous work, and requestIdleCallback's Safari
// support/behavior is unreliable, so this combines a frame callback
// with a 0ms timeout fallback to reliably hand control back to the
// browser (so it can actually paint/respond) between photo operations.
function yieldToEventLoop() {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => setTimeout(resolve, 0));
    } else {
      setTimeout(resolve, 0);
    }
  });
}

// Full-screen "Preparing PDF..." state, shown immediately after the
// installer confirms Submit & Send or Preview PDF, before any heavy
// PDF work begins - reuses the existing .pdf-viewer-overlay / .help-text
// styling (same dark full-screen backdrop already used by the Admin PDF
// viewer's own loading state) rather than introducing new CSS.
function showPreparingPdfOverlay() {
  const overlay = el("div", { class: "pdf-viewer-overlay" });
  const msg = el("div", { style: "padding:30px 24px 8px;text-align:center;color:#fff;font-size:16px;font-weight:600;" }, "Preparing PDF\u2026");
  const sub = el("div", { style: "padding:0 24px;text-align:center;color:rgba(255,255,255,0.75);font-size:13px;" },
    "Large jobs with many photos may take a moment. Please keep the app open.");
  overlay.appendChild(msg);
  overlay.appendChild(sub);
  document.body.appendChild(overlay);
  document.body.classList.add("pdf-viewer-open");
  return {
    updateProgress(current, total) {
      msg.textContent = "Preparing photo " + current + " of " + total + "\u2026";
    },
    // Switches the overlay to a different stage without ever
    // closing/reopening it - used by Submit & Send to move from
    // "Preparing PDF..." to "Sending..." so the SAME overlay instance
    // stays visible for the whole submission transaction (PDF
    // generation through the network round trip), not just the
    // PDF-generation portion.
    setStage(title, subtitle) {
      msg.textContent = title;
      sub.textContent = subtitle;
    },
    close() {
      overlay.remove();
      document.body.classList.remove("pdf-viewer-open");
    }
  };
}

async function previewPdf(job, schema) {
  // Overlay must actually paint BEFORE the (possibly heavy) PDF work
  // starts - show it, then yield one frame/event-loop turn, then begin.
  const overlay = showPreparingPdfOverlay();
  await yieldToEventLoop();
  try {
    const images = collectJobPdfImages(job);
    const profile = getPhotoCompressionProfile(job);
    const largeMode = profile !== null;
    const settings = profile ? PHOTO_COMPRESSION_PROFILES[profile] : null;
    const blob = await buildJobPdfBlob(job, schema, {
      largePhotoMode: largeMode,
      photoMaxDim: settings ? settings.maxDim : undefined,
      photoQuality: settings ? settings.quality : undefined,
      totalImageCount: images.length,
      onProgress: largeMode ? (cur, total) => overlay.updateProgress(cur, total) : null
    });
    overlay.close();
    await showPdfDocument(blob, { title: "PDF Preview", filename: pdfFileName(job, schema) });
  } catch (err) {
    overlay.close();
    console.error(err);
    toast("Could not generate the PDF preview: " + err.message, "error");
  }
}

// ---------------------------------------------------------------
// Admin PDF viewer - a separate, lower-memory path from
// showPdfDocument() above (used only by Installer Preview PDF, which
// is deliberately left unchanged). Used by BOTH Administrator
// "Submitted Jobs" View PDF and "Weekly Itineraries" View PDF.
//
// Differences from the Installer viewer, all specifically to address
// real production instability reports on iPhone with large photo PDFs:
//   - the viewer overlay opens IMMEDIATELY on tap, before the network
//     request even starts, so there is never a moment where nothing
//     visibly happens after tapping View PDF;
//   - only ONE page is ever rendered/kept in memory at a time (Prev/
//     Next reuse the same canvas) instead of rendering and retaining
//     every page's canvas simultaneously;
//   - the fetched bytes are handed to PDF.js directly as a Uint8Array,
//     skipping the extra Blob + second ArrayBuffer copy the old path
//     made, and the base64 string is dropped as soon as it's decoded;
//   - errors are distinguished (auth / not found / backend / invalid
//     response / timeout / network) with a small bounded retry (never
//     unbounded) for the transient categories only.
// ---------------------------------------------------------------

function pdfSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------
// Shared bounded-timeout / transient-retry POST helper - used by
// Administrator Login, Submitted Jobs, and Submit & Send/Resend below.
// Never retries a genuine, successfully-parsed backend response (an
// application/auth-level result, whether success or a real error like
// "Incorrect password.") - only network failures, request timeouts,
// unreadable/non-JSON responses, and HTTP 408/429/5xx are treated as
// transient and eligible for a bounded retry. This is what prevents a
// real incorrect-password response from ever being retried (which
// could otherwise consume additional password attempts), while still
// giving genuinely transient failures a real chance to recover.
// ---------------------------------------------------------------
function isTransientHttpStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

// One POST attempt. Resolves with the parsed JSON payload whenever the
// HTTP response was OK and its body parsed as JSON - this is ALWAYS
// the final result (never retried by the wrapper below), regardless of
// whether payload.success is true or false. Throws a classified error
// (err.transient === true/false) for everything else.
async function postToBackendOnce(bodyObj, timeoutMs) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(MWT_CONFIG.submitApiUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(bodyObj),
      signal: controller.signal
    });

    if (!resp.ok) {
      const err = new Error("Server returned status " + resp.status);
      err.transient = isTransientHttpStatus(resp.status);
      err.httpStatus = resp.status;
      throw err;
    }

    try {
      return await resp.json();
    } catch (parseErr) {
      // An unreadable/non-JSON response on an otherwise-OK status can
      // never be a genuine, readable application error - there is
      // nothing to read - so it must always be treated as transient,
      // never shown as a real backend rejection.
      const err = new Error("The server's response could not be read.");
      err.transient = true;
      throw err;
    }
  } catch (err) {
    if (err && typeof err.transient === "boolean") throw err; // already classified above
    if (err && err.name === "AbortError") {
      const timeoutErr = new Error("The request timed out.");
      timeoutErr.transient = true;
      throw timeoutErr;
    }
    const netErr = new Error("A network error occurred.");
    netErr.transient = true;
    throw netErr;
  } finally {
    clearTimeout(timeoutId);
  }
}

// Bounded transient retry - up to opts.maxAttempts (default 3) total
// attempts, a short bounded delay between them, ONLY retrying when
// postToBackendOnce() classified the failure as transient. `bodyObj`
// is sent UNCHANGED on every attempt - callers that need idempotent
// retries (Submit & Send) build it once, before the first attempt, and
// never reconstruct it between retries.
async function postToBackendWithRetry(bodyObj, opts) {
  opts = opts || {};
  const maxAttempts = opts.maxAttempts || 3;
  const timeoutMs = opts.timeoutMs || 12000;
  const retryDelayMs = opts.retryDelayMs || 700;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await postToBackendOnce(bodyObj, timeoutMs);
    } catch (err) {
      lastErr = err;
      if (!err.transient || attempt >= maxAttempts) throw err;
      await pdfSleep(retryDelayMs * attempt);
    }
  }
  throw lastErr;
}

// Decodes a base64 string into a Uint8Array without ever materializing
// one full-size intermediate binary string for the whole file at once
// (which is what plain atob(base64) on the entire string does). Instead
// this decodes CHUNK_BASE64_CHARS worth of base64 at a time - each
// chunk only ever produces a small, short-lived binary string that's
// immediately copied into the pre-sized target array and then eligible
// for garbage collection, rather than one large decoded string living
// alongside both the original base64 string and the final Uint8Array
// for the whole file's duration. No external library - just atob().
// CHUNK_BASE64_CHARS is a multiple of 4 (base64's own atomic group
// size), so every chunk - including the final, possibly-shorter one -
// is itself always a valid, independently-decodable base64 segment.
const CHUNK_BASE64_CHARS = 32768;
function base64ToUint8ArrayChunked(base64) {
  const totalChars = base64.length;
  let padding = 0;
  if (base64.endsWith("==")) padding = 2;
  else if (base64.endsWith("=")) padding = 1;
  const totalBytes = Math.floor(totalChars / 4) * 3 - padding;

  const bytes = new Uint8Array(totalBytes);
  let bytesWritten = 0;
  for (let charIndex = 0; charIndex < totalChars; charIndex += CHUNK_BASE64_CHARS) {
    const chunk = base64.slice(charIndex, charIndex + CHUNK_BASE64_CHARS);
    const decodedChunk = atob(chunk);
    for (let i = 0; i < decodedChunk.length; i++) {
      bytes[bytesWritten++] = decodedChunk.charCodeAt(i);
    }
  }
  return bytes;
}

class PdfLoadError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind; // "auth" | "notfound" | "backend" | "invalid" | "timeout" | "network" | "cancelled"
  }
}

// Maps the existing "getSubmissionPdf" / "getItineraryPdf" action names
// (unchanged - every call site below still passes exactly these) to
// their new paired chunked-metadata/chunked-fetch backend actions, so
// no caller needs to know two actions exist per PDF source.
const ADMIN_PDF_CHUNKED_ACTIONS = {
  getSubmissionPdf: { meta: "getSubmissionPdfMeta", chunk: "getSubmissionPdfChunk" },
  getItineraryPdf: { meta: "getItineraryPdfMeta", chunk: "getItineraryPdfChunk" }
};

const ADMIN_PDF_CHUNK_TIMEOUT_MS = 25000; // per-request, not per-whole-file - a single ~1MB chunk should always complete well within this
const ADMIN_PDF_CHUNK_MAX_ATTEMPTS = 3; // bounded - 1 try + up to 2 retries per CHUNK, never unbounded, and never re-fetches the whole PDF
const ADMIN_PDF_META_MAX_ATTEMPTS = 3; // bounded retry for the metadata request only - never restarts an already-downloading PDF

function classifyAdminPdfBackendError(payload) {
  const msg = String((payload && payload.error) || "").toLowerCase();
  if (msg.indexOf("not authorized") !== -1) return new PdfLoadError("auth", payload.error);
  if (msg.indexOf("not found") !== -1 || msg.indexOf("could not be found") !== -1 || msg.indexOf("out of range") !== -1) {
    return new PdfLoadError("notfound", payload.error);
  }
  return new PdfLoadError("backend", (payload && payload.error) || "The server reported an error.");
}

// Combines a per-request timeout with an external cancellation signal
// (the Admin viewer's own "I was closed" signal) into ONE signal to
// hand to fetch(), so either one aborts the actual in-flight HTTP
// request immediately - not just a boolean checked between awaits.
// Deliberately implemented by hand (rather than AbortSignal.any(),
// which is not reliably available on the iPad/iPhone Safari versions
// this app targets) so this stays broadly compatible. cleanup() must
// be called once the request settles, either way, to clear the timer
// and detach the listener.
function createRequestSignal(externalSignal, timeoutMs) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), timeoutMs);
  function onExternalAbort() {
    controller.abort(externalSignal.reason);
  }
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timeoutId);
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
    }
  };
}

// Classifies a caught fetch error as "cancelled" (the viewer was
// closed - silent, never shown to the user, never retried) vs a
// genuine "timeout" (the per-request timer elapsed - the user should
// be told, and it IS eligible for the normal bounded retry).
function classifyAdminPdfFetchAbort(err, externalSignal) {
  if (externalSignal && externalSignal.aborted) {
    return new PdfLoadError("cancelled", "Cancelled.");
  }
  if (err && (err.name === "AbortError" || err.name === "TimeoutError")) {
    return new PdfLoadError("timeout", "The PDF is taking longer than expected to load.");
  }
  return null; // not an abort-shaped error at all
}

// One metadata request - filename, exact byte size, and chunk count.
// Small, but can still fail transiently due to Apps Script/network
// latency, so this gets its OWN bounded retry (up to
// ADMIN_PDF_META_MAX_ATTEMPTS total attempts) for transient failures
// (backend/invalid/timeout/network) - auth/notfound/cancelled are
// permanent and never retried. This only ever retries the metadata
// call itself; it never restarts an already-downloading PDF, since
// chunk downloading hasn't begun yet at this point.
async function fetchAdminPdfMeta(metaAction, adminToken, submissionId, externalSignal) {
  let lastErr = null;
  for (let attempt = 1; attempt <= ADMIN_PDF_META_MAX_ATTEMPTS; attempt++) {
    if (externalSignal && externalSignal.aborted) throw new PdfLoadError("cancelled", "Cancelled.");
    const { signal, cleanup } = createRequestSignal(externalSignal, ADMIN_PDF_CHUNK_TIMEOUT_MS);
    try {
      const resp = await fetch(MWT_CONFIG.submitApiUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ action: metaAction, adminToken, submissionId }),
        signal
      });

      if (!resp.ok) {
        lastErr = new PdfLoadError("backend", "The server had a problem (status " + resp.status + ").");
        if (attempt < ADMIN_PDF_META_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw lastErr;
      }

      // resp.json() is still under the SAME signal used for fetch()
      // itself - the timeout timer and external-abort listener stay
      // live through this whole call (cleanup() only runs in the
      // finally below, after this settles), so closing the viewer or
      // hitting the timeout while the response body is still being
      // read/parsed aborts this immediately rather than only being
      // noticed after it eventually finishes on its own.
      let payload;
      try {
        payload = await resp.json();
      } catch (parseErr) {
        const abortClassified = classifyAdminPdfFetchAbort(parseErr, externalSignal);
        if (abortClassified) {
          if (abortClassified.kind === "cancelled") throw abortClassified;
          lastErr = abortClassified;
          if (attempt < ADMIN_PDF_META_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
          throw lastErr;
        }
        lastErr = new PdfLoadError("invalid", "The server's response could not be read.");
        if (attempt < ADMIN_PDF_META_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw lastErr;
      }

      if (!payload.success) {
        const classified = classifyAdminPdfBackendError(payload);
        if (classified.kind === "auth" || classified.kind === "notfound") throw classified; // permanent
        lastErr = classified;
        if (attempt < ADMIN_PDF_META_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw lastErr;
      }

      if (!(payload.size >= 0) || !(payload.chunkCount >= 1) || !(payload.chunkSize > 0)) {
        lastErr = new PdfLoadError("invalid", "The server did not return valid PDF information.");
        if (attempt < ADMIN_PDF_META_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw lastErr;
      }

      return { filename: payload.filename, size: payload.size, chunkSize: payload.chunkSize, chunkCount: payload.chunkCount };
    } catch (err) {
      if (err instanceof PdfLoadError) {
        if (err.kind === "auth" || err.kind === "notfound") throw err;
        lastErr = err;
        if (attempt < ADMIN_PDF_META_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw err;
      }
      const abortClassified = classifyAdminPdfFetchAbort(err, externalSignal);
      if (abortClassified) {
        if (abortClassified.kind === "cancelled") throw abortClassified; // permanent, silent
        lastErr = abortClassified;
        if (attempt < ADMIN_PDF_META_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw lastErr;
      }
      lastErr = new PdfLoadError("network", "Could not reach the server. Check your connection and try again.");
      if (attempt < ADMIN_PDF_META_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
      throw lastErr;
    } finally {
      // Runs ONLY after this whole attempt (fetch AND resp.json()) has
      // fully settled, one way or another - never before the response
      // body has actually finished being read/parsed. This is what
      // keeps the timeout/external-abort signal genuinely active for
      // the entire request, not just the initial fetch() call.
      cleanup();
    }
  }
  throw lastErr || new PdfLoadError("network", "Could not load the PDF's information.");
}

// One chunk request, with its OWN bounded retry - a failure here only
// ever retries THIS chunk, never restarts the whole PDF. auth/notfound/
// cancelled are treated as permanent (retrying can't fix them, and a
// cancellation must never trigger a retry attempt at all); backend/
// invalid/timeout/network get up to ADMIN_PDF_CHUNK_MAX_ATTEMPTS total
// tries with a short bounded delay between them.
//
// `expectedChunkSize` is the EXACT byte count this specific chunk must
// have - the caller (fetchAdminPdfBytesChunked) already computes this
// correctly for both a full-size chunk and the final, shorter
// remainder chunk, so this function applies one single, strict,
// exact-match check regardless of position: chunkIndex must exist, be
// an integer, and match what was requested; byteLength must exist, be
// a finite non-negative integer, and match the actually-decoded byte
// count; and that decoded byte count must exactly equal
// expectedChunkSize - never merely "at most". Any mismatch, for the
// final chunk exactly as much as any other, is classified as
// "invalid" and goes through this same bounded retry - a short final
// chunk is caught right here, not left to be discovered later when
// the whole file's assembled size is checked.
async function fetchAdminPdfChunk(chunkAction, adminToken, submissionId, chunkIndex, expectedChunkSize, externalSignal) {
  let lastErr = null;
  for (let attempt = 1; attempt <= ADMIN_PDF_CHUNK_MAX_ATTEMPTS; attempt++) {
    if (externalSignal && externalSignal.aborted) throw new PdfLoadError("cancelled", "Cancelled.");
    const { signal, cleanup } = createRequestSignal(externalSignal, ADMIN_PDF_CHUNK_TIMEOUT_MS);
    try {
      const resp = await fetch(MWT_CONFIG.submitApiUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ action: chunkAction, adminToken, submissionId, chunkIndex }),
        signal
      });

      if (!resp.ok) {
        lastErr = new PdfLoadError("backend", "The server had a problem (status " + resp.status + ").");
        if (attempt < ADMIN_PDF_CHUNK_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw lastErr;
      }

      // Same principle as fetchAdminPdfMeta() above - resp.json() stays
      // under the same signal as fetch() itself, so a cancellation or
      // timeout while this specific chunk's body is still downloading
      // is caught here, not only after it eventually finishes.
      let payload;
      try {
        payload = await resp.json();
      } catch (parseErr) {
        const abortClassified = classifyAdminPdfFetchAbort(parseErr, externalSignal);
        if (abortClassified) {
          if (abortClassified.kind === "cancelled") throw abortClassified;
          lastErr = abortClassified;
          if (attempt < ADMIN_PDF_CHUNK_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
          throw lastErr;
        }
        lastErr = new PdfLoadError("invalid", "A part of the PDF could not be read.");
        if (attempt < ADMIN_PDF_CHUNK_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw lastErr;
      }

      if (!payload.success) {
        const classified = classifyAdminPdfBackendError(payload);
        if (classified.kind === "auth" || classified.kind === "notfound") throw classified; // permanent - no point retrying
        lastErr = classified;
        if (attempt < ADMIN_PDF_CHUNK_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw lastErr;
      }

      if (!payload.chunkBase64) {
        lastErr = new PdfLoadError("invalid", "A part of the PDF was empty.");
        if (attempt < ADMIN_PDF_CHUNK_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw lastErr;
      }

      const reportedByteLength = payload.byteLength;
      const reportedChunkIndex = payload.chunkIndex;

      // Strict validation of the SERVER'S OWN reported fields, before
      // even touching the Base64 payload - a missing/wrong/malformed
      // field is rejected immediately, exactly like a mismatched byte
      // count below.
      if (!Number.isInteger(reportedChunkIndex) || reportedChunkIndex !== chunkIndex) {
        lastErr = new PdfLoadError("invalid", "A part of the PDF arrived out of order.");
        if (attempt < ADMIN_PDF_CHUNK_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw lastErr;
      }
      if (!Number.isInteger(reportedByteLength) || !Number.isFinite(reportedByteLength) || reportedByteLength < 0) {
        lastErr = new PdfLoadError("invalid", "A part of the PDF reported an invalid size.");
        if (attempt < ADMIN_PDF_CHUNK_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw lastErr;
      }

      // Decoded immediately and the base64 string discarded right
      // after - this one chunk's Base64 never lingers alongside the
      // growing final byte array.
      const bytes = base64ToUint8ArrayChunked(payload.chunkBase64);
      payload.chunkBase64 = null;
      payload = null;

      if (bytes.length !== reportedByteLength) {
        lastErr = new PdfLoadError("invalid", "A part of the PDF did not match its reported size.");
        if (attempt < ADMIN_PDF_CHUNK_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw lastErr;
      }
      // Exact match required either way - a short final chunk is
      // caught right here, not left for the whole-file assembly check
      // to discover later.
      if (bytes.length !== expectedChunkSize) {
        lastErr = new PdfLoadError("invalid", "A part of the PDF was an unexpected size.");
        if (attempt < ADMIN_PDF_CHUNK_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw lastErr;
      }

      return bytes;
    } catch (err) {
      if (err instanceof PdfLoadError) {
        if (err.kind === "auth" || err.kind === "notfound" || err.kind === "cancelled") throw err; // permanent
        lastErr = err;
        if (attempt < ADMIN_PDF_CHUNK_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw err;
      }
      const abortClassified = classifyAdminPdfFetchAbort(err, externalSignal);
      if (abortClassified) {
        if (abortClassified.kind === "cancelled") throw abortClassified; // permanent, silent
        lastErr = abortClassified;
        if (attempt < ADMIN_PDF_CHUNK_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
        throw lastErr;
      }
      lastErr = new PdfLoadError("network", "Could not reach the server. Check your connection and try again.");
      if (attempt < ADMIN_PDF_CHUNK_MAX_ATTEMPTS) { await pdfSleep(attempt * 500); continue; }
      throw lastErr;
    } finally {
      // Same reasoning as fetchAdminPdfMeta() above - only clears the
      // timeout/listener once this whole attempt has genuinely
      // finished, so a cancellation during body download is caught
      // immediately rather than only at the next between-attempts
      // check.
      cleanup();
    }
  }
  throw lastErr || new PdfLoadError("network", "Could not load this part of the PDF.");
}

// The one shared Admin PDF byte loader - used by View PDF, Download
// PDF, Submitted Jobs, and Weekly Itineraries alike (all four funnel
// through this single function, so there is only one chunking/retry/
// progress implementation to maintain). Fetches metadata once, then
// downloads each chunk SEQUENTIALLY (deliberately conservative - no
// concurrency - to stay gentle on Apps Script and keep behavior
// predictable), decoding, VALIDATING, and placing each one directly
// into the correct offset of a single pre-sized Uint8Array allocated
// up front from the known total size. No duplicate full-size Base64
// copy is ever held in memory, and each chunk's own Base64 is released
// immediately after decoding (see fetchAdminPdfChunk above). Once
// every chunk has landed, the final assembled byte count is checked
// against the metadata's own reported size as one last consistency
// check.
//
// `onProgress(bytesReceived, totalBytes)` is called after metadata
// arrives (0, total) and after every chunk lands, so callers can show
// real byte-based progress rather than an artificial timer.
// `externalSignal`, if provided, is threaded through to every
// underlying fetch (metadata AND every chunk) via createRequestSignal()
// above - aborting it cancels whichever single request is actually in
// flight immediately, not just at the next between-chunks check, and
// the resulting PdfLoadError("cancelled", ...) propagates straight out
// so no further chunks are attempted and no retry is ever triggered by
// a cancellation.
async function fetchAdminPdfBytesChunked(action, adminToken, submissionId, onProgress, externalSignal) {
  const actions = ADMIN_PDF_CHUNKED_ACTIONS[action];
  if (!actions) {
    throw new PdfLoadError("invalid", "Unknown PDF source.");
  }
  if (externalSignal && externalSignal.aborted) throw new PdfLoadError("cancelled", "Cancelled.");

  const meta = await fetchAdminPdfMeta(actions.meta, adminToken, submissionId, externalSignal);

  const bytes = new Uint8Array(meta.size);
  let bytesReceived = 0;
  if (onProgress) onProgress(0, meta.size);

  for (let chunkIndex = 0; chunkIndex < meta.chunkCount; chunkIndex++) {
    const isLastChunk = chunkIndex === meta.chunkCount - 1;
    const expectedThisChunkSize = isLastChunk ? (meta.size - chunkIndex * meta.chunkSize) : meta.chunkSize;
    const chunkBytes = await fetchAdminPdfChunk(actions.chunk, adminToken, submissionId, chunkIndex, expectedThisChunkSize, externalSignal);
    bytes.set(chunkBytes, chunkIndex * meta.chunkSize);
    bytesReceived += chunkBytes.length;
    if (onProgress) onProgress(bytesReceived, meta.size);
  }

  if (bytesReceived !== meta.size) {
    throw new PdfLoadError("invalid", "The PDF did not download completely (received " + bytesReceived + " of " + meta.size + " bytes).");
  }

  return { bytes, filename: meta.filename };
}

function pdfLoadErrorMessage(err) {
  const kind = err && err.kind;
  if (kind === "auth") return "You're not authorized to view this PDF. Please log in again.";
  if (kind === "notfound") return "That PDF could not be found. It may have been deleted.";
  // A server/request timeout is not necessarily an internet problem -
  // only genuine "network" errors below tell the admin to check their
  // connection.
  if (kind === "timeout") return "The PDF is taking longer than expected to load. Please try again.";
  if (kind === "invalid") return "The server's response could not be read. Please try again.";
  if (kind === "network") return "Could not reach the server. Check your connection and try again.";
  if (kind === "backend") return err.message || "The server reported an error.";
  return "Could not display the PDF" + (err && err.message ? ": " + err.message : ".");
}

// The Admin single-page viewer itself - opens immediately, fetches in
// the background, renders one page at a time.
async function showAdminPdfDocument(action, adminToken, submissionId, opts) {
  opts = opts || {};
  const title = opts.title || "PDF";

  const overlay = el("div", { class: "pdf-viewer-overlay" });
  const closeBtn = el("button", { class: "btn btn-outline pdf-viewer-close" }, "Close");
  const bar = el("div", { class: "pdf-viewer-bar" }, [
    el("div", { class: "pdf-viewer-title" }, title),
    closeBtn
  ]);
  const statusArea = el("div", { class: "help-text", style: "padding:30px;text-align:center;color:#fff;" }, "Loading PDF\u2026");
  const canvas = el("canvas", { class: "pdf-page-canvas", style: "display:none;" });
  const pageArea = el("div", { class: "pdf-page-list" }, [statusArea, canvas]);
  const pdfZoom = attachPdfZoom(pageArea);

  const prevBtn = el("button", { class: "btn btn-outline" }, "\u2039 Previous");
  const pageLabel = el("div", { class: "pdf-page-label" }, "");
  const nextBtn = el("button", { class: "btn btn-outline" }, "Next \u203A");
  const navBar = el("div", { class: "pdf-page-nav", style: "display:none;" }, [prevBtn, pageLabel, nextBtn]);

  overlay.appendChild(bar);
  overlay.appendChild(pageArea);
  overlay.appendChild(navBar);
  document.body.appendChild(overlay);
  document.body.classList.add("pdf-viewer-open");

  let pdfDoc = null;
  let currentPage = 1;
  let closed = false;
  // Real cancellation for the Admin PDF fetch itself - closing the
  // viewer aborts whichever single metadata/chunk request is currently
  // in flight immediately (not just "stop starting new ones at the
  // next between-chunks check"), and the resulting PdfLoadError with
  // kind "cancelled" is treated as permanent everywhere in the
  // chunk/metadata retry logic, so a cancellation can never trigger a
  // retry. Entirely separate from currentRenderTask below, which
  // cancels PDF.js's own in-flight page render - the two are
  // independent and this never interferes with that.
  const fetchAbortController = new AbortController();
  // Safe rendering lock: true for the entire span from "a render just
  // started" to "that render (or its cleanup/error handling) finished" -
  // this is what actually stops a rapid double-tap on Previous/Next
  // from starting a second PDF.js page.render() against the same
  // canvas while the first one is still in flight. currentRenderTask
  // holds the in-flight PDF.js RenderTask (if any) so it can be
  // cancelled cleanly if the viewer is closed mid-render, rather than
  // leaving that render's promise to reject with nobody handling it.
  let isRendering = false;
  let currentRenderTask = null;

  // Only ONE canvas exists for the whole life of this viewer - changing
  // pages clears and redraws it rather than creating a new one, so
  // memory use never grows with page count the way the old "render
  // every page and keep every canvas" approach did.
  function cleanup() {
    closed = true;
    pdfZoom.detach();
    // Aborts the currently outstanding Admin PDF network request (if
    // any) right away - fetchAdminPdfBytesChunked() and everything it
    // calls thread this same signal all the way down to the actual
    // fetch() calls, so this is a real cancellation of the in-flight
    // request, not just a flag checked between chunks.
    fetchAbortController.abort();
    if (currentRenderTask) {
      // Cancel BEFORE resetting canvas dimensions below - PDF.js's
      // cancel() makes its .promise reject with a
      // RenderingCancelledException, which renderPage()'s own
      // try/catch already handles, so this never surfaces as an
      // unhandled rejected render promise. Cancelling first (rather
      // than just letting it run to completion into a canvas that's
      // about to be zeroed out) also avoids drawing into a canvas
      // whose dimensions are changing underneath it.
      try { currentRenderTask.cancel(); } catch (e) { /* ignore */ }
      currentRenderTask = null;
    }
    const ctx = canvas.getContext("2d");
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    canvas.width = 0;
    canvas.height = 0;
    if (pdfDoc) {
      try { pdfDoc.destroy(); } catch (e) { /* ignore */ }
      pdfDoc = null;
    }
    overlay.remove();
    document.body.classList.remove("pdf-viewer-open");
  }
  closeBtn.addEventListener("click", cleanup);

  function showError(message) {
    statusArea.style.display = "";
    statusArea.textContent = message;
    canvas.style.display = "none";
    navBar.style.display = "none";
  }

  // Previous/Next are disabled for the ENTIRE duration a render is in
  // flight (not just at page boundaries), which is what actually makes
  // overlapping renders impossible from the UI - a disabled button
  // does not fire click events at all, so a rapid double-tap's second
  // tap simply does nothing rather than queuing another render.
  function updateNavButtons() {
    if (isRendering) {
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      return;
    }
    prevBtn.disabled = currentPage <= 1;
    nextBtn.disabled = !pdfDoc || currentPage >= pdfDoc.numPages;
  }

  async function renderPage(pageNum) {
    if (!pdfDoc || closed) return;
    // Re-entry guard - the actual lock. Even though the buttons are
    // disabled while isRendering is true (the normal way this would be
    // reached), this keeps renderPage() itself safe against ever being
    // called again before the current render has fully finished,
    // regardless of what triggers the call.
    if (isRendering) return;
    isRendering = true;
    updateNavButtons();

    let page = null;
    try {
      page = await pdfDoc.getPage(pageNum);
      if (closed) return;
      const containerWidth = Math.max(Math.min(overlay.clientWidth || window.innerWidth, 900) - 24, 280);
      const isSmallPortrait =
        window.innerWidth < 500 &&
        window.innerHeight > window.innerWidth;
      const pixelRatio = Math.min(
        window.devicePixelRatio || 1,
        isSmallPortrait ? 3 : 2
      );
      const baseViewport = page.getViewport({ scale: 1 });
      const fitScale = containerWidth / baseViewport.width;
      const displayViewport = page.getViewport({ scale: fitScale });
      const renderViewport = page.getViewport({ scale: fitScale * pixelRatio });

      canvas.width = Math.round(renderViewport.width);
      canvas.height = Math.round(renderViewport.height);
      canvas.style.width = Math.round(displayViewport.width) + "px";
      canvas.style.height = Math.round(displayViewport.height) + "px";

      const ctx = canvas.getContext("2d");
      const renderTask = page.render({ canvasContext: ctx, viewport: renderViewport });
      currentRenderTask = renderTask;
      await renderTask.promise;
      currentRenderTask = null;
      if (closed) return;
      pageLabel.textContent = "Page " + pageNum + " of " + pdfDoc.numPages;
    } catch (err) {
      currentRenderTask = null;
      // A render cancelled by cleanup() during teardown rejects with a
      // RenderingCancelledException - closed is set to true BEFORE that
      // cancel() is ever called, so checking closed here reliably tells
      // the two apart: expected/harmless cancellation (silent) versus a
      // REAL rendering failure while the viewer is still open, which
      // must never be swallowed - it's surfaced with the same
      // showError() used for load failures, so the admin is never left
      // looking at a blank/stale canvas with no explanation.
      if (!closed) {
        console.error(err);
        showError("Could not display this page. Please try again.");
      }
    } finally {
      // Runs whether the render succeeded, failed, or was cancelled -
      // as long as a page object was actually obtained, its resources
      // are released either way, not only on the success path.
      if (page) {
        try { page.cleanup(); } catch (e) { /* ignore */ }
      }
      isRendering = false;
      if (!closed) updateNavButtons();
    }
  }

  prevBtn.addEventListener("click", () => {
    if (isRendering || !pdfDoc || currentPage <= 1) return;
    pdfZoom.reset(); // each page opens at 1x
    currentPage--;
    renderPage(currentPage);
  });
  nextBtn.addEventListener("click", () => {
    if (isRendering || !pdfDoc || currentPage >= pdfDoc.numPages) return;
    pdfZoom.reset(); // each page opens at 1x
    currentPage++;
    renderPage(currentPage);
  });

  try {
    const pdfjsLibPromise = loadPdfJs();
    const fetched = await fetchAdminPdfBytesChunked(
      action, adminToken, submissionId,
      (received, total) => {
        // Real byte-based progress, not an artificial timer - reflects
        // bytes actually received from the chunked backend so far.
        if (closed) return;
        const pct = total > 0 ? Math.floor((received / total) * 100) : 0;
        statusArea.textContent = "Loading PDF\u2026 " + pct + "%";
      },
      fetchAbortController.signal // real cancellation - aborts the in-flight request immediately when the viewer is closed
    );
    if (closed) return; // admin closed the viewer while this was still loading

    const pdfjsLib = await pdfjsLibPromise;
    if (closed) return;

    const loadingTask = pdfjsLib.getDocument({ data: fetched.bytes });
    pdfDoc = await loadingTask.promise;
    if (closed) { try { pdfDoc.destroy(); } catch (e) { /* ignore */ } return; }

    statusArea.style.display = "none";
    canvas.style.display = "";
    navBar.style.display = "flex";
    currentPage = 1;
    await renderPage(currentPage);
  } catch (err) {
    // A cancellation (the admin closed the viewer) must be completely
    // silent - never shown as an error, and closed is already true by
    // the time this runs (cleanup() sets it before aborting), so the
    // existing "!closed" guard below already suppresses showError()
    // for it; the explicit "cancelled" kind check here is what stops
    // the chunk/metadata retry loops from ever attempting a retry in
    // response to a cancellation in the first place (see
    // fetchAdminPdfChunk/fetchAdminPdfMeta above).
    if (err && err.kind === "cancelled") return;
    console.error(err);
    if (!closed) showError(pdfLoadErrorMessage(err));
  }
}

// Shared Download PDF handler for both Submitted Jobs and Weekly
// Itineraries - uses the SAME chunked backend/loader as View PDF
// above, reconstructs the whole PDF in memory, creates a temporary
// Blob, downloads it under its real archived filename via the
// existing downloadBlob() helper (which already revokes its own Blob
// URL after a short delay), then never touches that Blob again. Never
// opens, reveals, or requires access to Google Drive - the PDF only
// ever exists in the browser as this one temporary Blob for the
// download.
async function downloadAdminPdf(action, adminToken, submissionId, fallbackFilename) {
  toast("Preparing download\u2026");
  try {
    const fetched = await fetchAdminPdfBytesChunked(action, adminToken, submissionId, null, null);
    if (!fetched) return;
    const blob = new Blob([fetched.bytes], { type: "application/pdf" });
    downloadBlob(blob, fetched.filename || fallbackFilename || "document.pdf");
  } catch (err) {
    console.error(err);
    toast(pdfLoadErrorMessage(err), "error");
  }
}

// Reads the Designer's email from whichever field holds it on this
// form (Blinds & Shades / Drapery use "email" in Sold To / Bill To;
// Service / Retrofit / Cut-Down uses its own "designerEmail" field).
function getDesignerEmail(job) {
  return (job.fields.email || job.fields.designerEmail || "").trim();
}

function isValidEmailFormat(addr) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr);
}

function confirmSubmit(job, schema) {
  collectFormData();
  const missing = validateRequired(job, schema);
  if (missing.length) {
    toast("Please fill in required fields first: " + missing.join(", "), "error");
    return;
  }

  const designerEmail = getDesignerEmail(job);

  if (designerEmail && !isValidEmailFormat(designerEmail)) {
    // Do NOT submit, and do not even open a confirmation - the installer
    // must fix or clear the field first.
    toast("Please correct or remove the Designer Email before submitting.", "error");
    return;
  }

  const extraCheck = getAdditionalEmails(job);
  if (extraCheck.invalid.length) {
    toast("Please correct or remove the additional email" + (extraCheck.invalid.length === 1 ? "" : "s") + " before submitting: " + extraCheck.invalid.join(", "), "error");
    return;
  }

  // A job whose status is already "submitted" needs an explicit,
  // clearly-worded confirmation before an intentional resend - shown
  // before the Designer-Email-missing check / "Submit this project?"
  // confirmation below, which still run exactly as they always have
  // (same condition, same wording) once the resend itself is confirmed,
  // via confirmSubmitAfterResendGate() - so first-time submission
  // behavior, and the Designer Email check itself, are both completely
  // unchanged by this.
  if (job.status === "submitted") {
    openModal({
      title: "This job has already been submitted.",
      body: "Do you want to send an updated version? This will generate a new PDF and email the job again.",
      confirmLabel: "Resend Updated Job",
      confirmClass: "btn-primary",
      onConfirm: () => confirmSubmitAfterResendGate(job, schema, designerEmail)
    });
    return;
  }

  confirmSubmitAfterResendGate(job, schema, designerEmail);
}

// Exactly today's existing Designer-Email-missing / "Submit this
// project?" logic, unchanged - shared by both the first-time path
// (called directly from confirmSubmit above) and the resend path
// (called after the resend confirmation above), so a resend still gets
// the same designer-email safety check a first-time submission does,
// without changing that check's own condition or wording at all.
function confirmSubmitAfterResendGate(job, schema, designerEmail) {
  if (!designerEmail) {
    openModal({
      title: "Designer email is missing.",
      body: "Are you sure you want to submit this job without sending a copy to the designer?",
      confirmLabel: "Submit Without Designer Email",
      confirmClass: "btn-primary",
      cancelLabel: "Go Back",
      onConfirm: () => doSubmit(job, schema)
    });
    return;
  }

  if (job.status === "submitted") {
    // Already confirmed via the resend gate in confirmSubmit() above -
    // proceed directly, no redundant second "confirm before sending"
    // modal on top of that one.
    doSubmit(job, schema);
    return;
  }

  openModal({
    title: "Submit this project?",
    body: "You're about to finalize \u201c" + computeDisplayName(job) + "\u201d, generate the PDF, and send it by email. Recipients include Katie, MWT Measures, and the Designer on this job. You can still reopen and correct it after submitting if needed.",
    confirmLabel: "Submit & Send",
    confirmClass: "btn-primary",
    onConfirm: () => doSubmit(job, schema)
  });
}

async function doSubmit(job, schema) {
  // Intentional resend of an already-submitted job: reuse a pending
  // resend id if one is already in progress (e.g. a previous attempt
  // that failed, timed out, or had its response lost, now being
  // retried), otherwise mint a fresh one now - BEFORE persisting or
  // making the network call - so a retry after a lost/failed request
  // reuses the exact same id instead of minting a second one and
  // risking two separate "successful" emails for what the installer
  // intends as a single resend. The backend's own alreadyProcessed
  // protection (keyed on this id, unchanged in Code.gs) is what
  // actually prevents the duplicate email on retry - this is what
  // makes that protection work correctly for resends too, without
  // weakening it for anything else.
  const isResend = job.status === "submitted";
  if (isResend && !job.pendingResubmissionId) {
    job.pendingResubmissionId = uid();
  }

  try {
    await persistJob(job, { silent: true });
  } catch (err) {
    // Do NOT silently hang, generate a PDF, or attempt to send an
    // incomplete/unsaved job - persistJob() already logged the real
    // error and set the save indicator; this adds a clear, specific
    // explanation for why Submit & Send did not proceed. No processing
    // overlay has been shown yet at this point, so there's nothing to
    // dismiss - the job remains exactly as it was, open and unsubmitted.
    toast("This job could not be saved, so it was not submitted. Please keep this job open and do not close or refresh the app.", "error");
    return;
  }

  if (!navigator.onLine) {
    // For a job that has never been submitted, "ready" correctly means
    // "queued, nothing has ever gone out yet" - unchanged. For a
    // RESEND, the job's previous submission is genuinely still
    // submitted; being offline right now only means this particular
    // resend attempt hasn't gone out yet, so status must stay
    // "submitted" rather than being overwritten to "ready". The
    // pending resend id above is already persisted either way, so the
    // next online attempt picks up exactly where this one left off.
    if (!isResend) {
      job.status = "ready";
      try {
        await persistJob(job, { silent: true });
      } catch (err) {
        // The job is still genuinely queued/unsent either way - this
        // only affects whether that "ready" status itself made it to
        // disk. Already surfaced via persistJob()'s own error handling;
        // fall through to the normal offline messaging below rather
        // than compounding it with a second, confusing error.
      }
    }
    toast("No internet connection. Your project is saved. Please submit when a connection is available.", "error");
    render();
    return;
  }

  const overlay = showPreparingPdfOverlay();
  // Overlay must actually paint BEFORE the (possibly heavy) PDF work
  // starts - show it, then yield one frame/event-loop turn, then begin.
  await yieldToEventLoop();

  // The overlay stays up for the ENTIRE submission transaction - PDF
  // generation AND the Base64 conversion/network round trip that
  // follows it - not just PDF generation. Closing it right after
  // buildJobPdfBlob() would let the (already-dismissed) confirm modal's
  // underlying screen become visible again, exposing the Submit button
  // while a request is still genuinely in flight - on a large job this
  // can look exactly like the original frozen-Submit&Send problem this
  // whole feature exists to fix. A single try/finally around the whole
  // transaction guarantees the overlay closes on every exit path (PDF
  // failure, Base64 failure, network error, backend error, or success)
  // and can never be left stuck on screen.
  try {
    let blob;
    try {
      const images = collectJobPdfImages(job);
      const profile = getPhotoCompressionProfile(job);
      const largeMode = profile !== null;
      const settings = profile ? PHOTO_COMPRESSION_PROFILES[profile] : null;
      blob = await buildJobPdfBlob(job, schema, {
        largePhotoMode: largeMode,
        photoMaxDim: settings ? settings.maxDim : undefined,
        photoQuality: settings ? settings.quality : undefined,
        totalImageCount: images.length,
        onProgress: largeMode ? (cur, total) => overlay.updateProgress(cur, total) : null
      });
    } catch (err) {
      // PDF generation genuinely failed - the outer finally below still
      // closes the overlay; the job stays saved and NOT marked
      // submitted (nor is a resend's pendingResubmissionId cleared - a
      // retry will reuse it correctly).
      console.error("PDF generation failed:", err);
      toast("Could not generate the PDF. Your job is still saved. Please try again.", "error");
      return;
    }

    // PDF generation is done, but the submission itself is not - switch
    // the SAME overlay to the next stage (never close/reopen it here)
    // and yield once so the new message actually paints before the
    // network work begins.
    overlay.setStage("Sending\u2026", "Please keep the app open until the submission is complete.");
    await yieldToEventLoop();

    // Revision prefix - ONLY for a true resubmission of an already
    // submitted job (isResend). job.revision is the existing counter
    // that is incremented once per successful submission (original = 1
    // after it succeeds, so the first true resubmission is "Revision 1",
    // the next "Revision 2", etc.). It is not touched until a submission
    // actually succeeds, so a retry of the same pending submission keeps
    // the same number. The original submission gets no prefix at all.
    // The prefix is added in FRONT of the unchanged, already-generated
    // filename / email subject.
    const revisionPrefix = isResend ? "Revision " + Math.max(1, job.revision || 0) + " - " : "";
    const fileName = revisionPrefix + pdfFileName(job, schema);
    const jobName = computeDisplayName(job);
    const formType = schema.label || schema.pdfTitle;
    // Email subject is ONLY "Design Firm - Sidemark" (e.g. "MWT \u2013 Kandl"),
    // built directly from the entered field values - NOT the manually
    // entered Job Name, and with no form name appended. (The PDF's own
    // "Job Name" line still uses computeDisplayName() as before - this
    // only affects the email subject.) For a true resubmission only,
    // the unchanged subject is prefixed with "Revision N - " (see
    // revisionPrefix above).
    const subject = revisionPrefix + buildEmailSubject(job);
    const designerEmail = getDesignerEmail(job);

    // Backward-compat: a job saved before this update won't have a
    // submissionId yet - generate one now rather than block submission.
    if (!job.submissionId) job.submissionId = uid();

    // The id actually sent to the backend for THIS request: the pending
    // resend id for an intentional resend, or the job's normal
    // submissionId otherwise (first-time submission, or a plain retry of
    // a first-time submission that has not yet succeeded).
    const submissionIdForRequest = isResend ? job.pendingResubmissionId : job.submissionId;

    try {
      const base64Pdf = await blobToBase64(blob);

      // The backend is a Google Apps Script Web App. Sending the request
      // with Content-Type "text/plain" (rather than "application/json")
      // keeps this a CORS "simple request" - Apps Script Web Apps don't
      // reliably answer the OPTIONS preflight a JSON content-type would
      // trigger, which silently breaks the request in the browser. The
      // body itself is still plain JSON text; Apps Script parses it with
      // JSON.parse(e.postData.contents) on the other end.
      //
      // Note: only the (optional, validated) designerEmail is sent - the
      // app never sends a recipient list. The three fixed company
      // addresses are hard-coded server-side and cannot be changed or
      // seen from here.
      //
      // bodyObj is built ONCE, here, before any network attempt - every
      // retry below (via postToBackendWithRetry) sends this EXACT SAME
      // object, so submissionIdForRequest (and therefore
      // pendingResubmissionId for a resend) is guaranteed identical
      // across every attempt of this one submission. This is what keeps
      // retries idempotent: if an earlier attempt actually succeeded
      // server-side but its response was lost, a retry with the SAME id
      // lets the backend's existing alreadyProcessed protection answer
      // safely instead of sending a second email.
      const bodyObj = {
        action: "submit",
        installerToken: getDeviceToken(),
        submissionId: submissionIdForRequest,
        subject,
        filename: fileName,
        jobName,
        formType,
        designFirm: job.fields.designFirm || "",
        sidemark: job.fields.sidemark || "",
        projectNumber: job.projectNumber || "",
        designerEmail,
        additionalEmails: getAdditionalEmails(job).valid,
        pdfBase64: base64Pdf
      };

      // Bounded timeout + transient retry (up to 3 total attempts,
      // network failures / timeouts / HTTP 408,429,5xx / unreadable
      // responses only) - a genuine parsed backend response (success or
      // a real application error) resolves on the first attempt and is
      // never retried. A longer timeout than the shared default is used
      // here since this request carries the PDF itself.
      let payload;
      try {
        payload = await postToBackendWithRetry(bodyObj, { timeoutMs: 60000 });
      } catch (err) {
        // Every attempt failed (or a non-transient failure occurred) -
        // the job stays saved, is NOT marked submitted, and for a
        // resend pendingResubmissionId is left completely untouched, so
        // a later manual retry (Submit & Send / Resend Updated Job
        // again) reuses the exact same id rather than minting a new one.
        console.error("Submit & Send failed:", err);
        toast(
          err && err.transient
            ? "The server is temporarily not responding. Your job is still saved. Please try again."
            : "Submission could not be emailed. Your job is still saved. Please try again.",
          "error"
        );
        return;
      }

      if (payload && payload.success) {
        if (isResend) {
          // The resend is now confirmed successful - the new id becomes
          // the job's current submissionId, and the temporary pending
          // state is cleared only now, after that success is confirmed
          // (never before, so a retry after any earlier failure always
          // had the same id to reuse).
          job.submissionId = job.pendingResubmissionId;
          job.pendingResubmissionId = null;
        }
        job.status = "submitted";
        job.submittedAt = nowStamp();
        job.revision = (job.revision || 0) + 1;
        // Local-only Designer Email history: updated here, at the
        // confirmed success point only. Never throws.
        saveDesignerEmailFromJob(job);
        try {
          await persistJob(job, { silent: true });
          toast("Submitted successfully.", "success");
        } catch (err) {
          // The email genuinely was already sent and confirmed by the
          // backend at this point - only recording that locally failed.
          // Say so plainly rather than a flat "Submitted successfully"
          // that would overstate what's actually saved on this tablet.
          toast("Submitted successfully, but this tablet could not record it locally. Please keep this job open and try Save again.", "error");
        }
        render();
      } else {
        // Do NOT mark the job submitted, clear it, or claim success - the
        // email genuinely was not confirmed sent. The job stays saved so
        // the installer can simply try again once the issue is resolved.
        // For a resend, pendingResubmissionId is deliberately left set,
        // so that retry reuses the exact same id rather than minting a
        // new one.
        const errMsg = (payload && payload.error) ? payload.error : "The server reported an error.";
        console.error("Submit & Send failed:", errMsg);
        toast("Submission could not be emailed. Your job is still saved. Please try again.", "error");
      }
    } catch (err) {
      // Network error, backend unreachable/not deployed yet, CORS failure, etc.
      console.error("Submit & Send failed:", err);
      toast("Submission could not be emailed. Your job is still saved. Please try again.", "error");
    }
  } finally {
    // Guaranteed to run on every exit path above - the processing
    // overlay can never be left stuck on screen.
    overlay.close();
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function pdfFileName(job, schema) {
  const namePart = computeDisplayName(job).replace(/[^a-z0-9]+/gi, "_");
  const formPart = schema ? (schema.label || schema.pdfTitle || "").replace(/[^a-z0-9]+/gi, "_") : "";
  const combined = [namePart, formPart].filter(Boolean).join("_").replace(/_+/g, "_").slice(0, 90);
  return combined + ".pdf";
}

// Converts a Blob to a plain base64 string (no "data:...;base64," prefix)
// so it can travel inside a JSON payload to the Apps Script backend.
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error("Could not read PDF for upload."));
    reader.readAsDataURL(blob);
  });
}

// ---------------------------------------------------------------
// Modal
// ---------------------------------------------------------------

// Second, final confirmation shown after the existing Delete confirmation
// of a saved/submitted file (job or weekly itinerary). The delete itself
// only runs from THIS dialog's confirm button.
function confirmDeleteAgain(onConfirm) {
  openModal({
    title: "Are you absolutely sure?",
    body: "This action cannot be undone. Please confirm that you really want to delete this file.",
    confirmLabel: "Yes, Delete",
    confirmClass: "btn-danger",
    onConfirm
  });
}

function openModal({ title, body, bodyNode, confirmLabel, confirmClass, onConfirm, hideCancel, cancelLabel, wide }) {
  const overlay = el("div", { class: "modal-overlay", onclick: (e) => { if (e.target === overlay) close(); } });
  const modal = el("div", { class: "modal", style: wide ? "max-width:900px;" : "" });
  modal.appendChild(el("h3", {}, title));
  if (bodyNode) modal.appendChild(bodyNode);
  else if (body) modal.appendChild(el("p", {}, body));

  const btnRow = el("div", { class: "btn-row" });
  if (!hideCancel) {
    btnRow.appendChild(el("button", { class: "btn btn-outline", onclick: close }, cancelLabel || "Cancel"));
  }
  btnRow.appendChild(
    el("button", {
      class: "btn " + (confirmClass || "btn-navy"),
      onclick: async () => { await onConfirm?.(); close(); }
    }, confirmLabel || "OK")
  );
  modal.appendChild(btnRow);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  function close() { overlay.remove(); }
}

// ---------------------------------------------------------------
// Authorization: Installer (PIN) and Administrator (password) are two
// separate roles with separate tokens, separate localStorage keys, and
// separate server-side permissions - an Installer token can never be
// used for Admin actions and vice versa (enforced in Code.gs, not just
// hidden in this UI).
// ---------------------------------------------------------------

function getDeviceToken() {
  try {
    return localStorage.getItem(MWT_CONFIG.deviceTokenStorageKey) || "";
  } catch (e) {
    return ""; // private-browsing / storage disabled - falls through to asking for the PIN every time
  }
}

function setDeviceToken(token) {
  try {
    localStorage.setItem(MWT_CONFIG.deviceTokenStorageKey, token);
  } catch (e) {
    // Storage unavailable (e.g. some private-browsing modes) - the PIN
    // will simply be asked for again next time the app opens in that
    // case, which is a safe fallback rather than a broken state.
  }
}

function clearDeviceToken() {
  try { localStorage.removeItem(MWT_CONFIG.deviceTokenStorageKey); } catch (e) { /* ignore */ }
}

function getAdminToken() {
  try {
    return localStorage.getItem(MWT_CONFIG.adminTokenStorageKey) || "";
  } catch (e) {
    return "";
  }
}

function setAdminToken(token) {
  try {
    localStorage.setItem(MWT_CONFIG.adminTokenStorageKey, token);
  } catch (e) { /* ignore */ }
}

function clearAdminToken() {
  try { localStorage.removeItem(MWT_CONFIG.adminTokenStorageKey); } catch (e) { /* ignore */ }
}

function renderAccessTypeScreen() {
  document.getElementById("sidebar").style.display = "none";
  document.getElementById("topbar").style.display = "none";
  const content = document.getElementById("content");
  content.innerHTML = "";

  const wrap = el("div", { class: "auth-gate" });
  const card = el("div", { class: "auth-card access-type-card" });

  card.appendChild(el("div", { class: "auth-logo" }, ["MWT ", el("span", {}, "INSTALLER")]));
  card.appendChild(el("h2", {}, "Select Access Type"));

  card.appendChild(
    el("button", { class: "access-type-btn", onclick: () => renderAuthScreen("installer") }, [
      el("div", { class: "access-type-title" }, "Installer"),
      el("div", { class: "access-type-desc" }, "Create, edit and submit jobs")
    ])
  );
  card.appendChild(
    el("button", { class: "access-type-btn", onclick: () => renderAuthScreen("admin") }, [
      el("div", { class: "access-type-title" }, "Administrator"),
      el("div", { class: "access-type-desc" }, "View submitted jobs and archived PDFs")
    ])
  );

  wrap.appendChild(card);
  content.appendChild(wrap);
}

function renderAuthScreen(role) {
  const isAdmin = role === "admin";
  document.getElementById("sidebar").style.display = "none";
  document.getElementById("topbar").style.display = "none";
  const content = document.getElementById("content");
  content.innerHTML = "";

  const wrap = el("div", { class: "auth-gate" });
  const card = el("div", { class: "auth-card" });

  card.appendChild(el("div", { class: "auth-logo" }, ["MWT ", el("span", {}, "INSTALLER")]));
  card.appendChild(el("h2", {}, isAdmin ? "Administrator Login" : "Device Authorization"));
  card.appendChild(el("div", { class: "help-text", style: "margin-bottom:16px;" }, isAdmin ? "Enter Admin Password" : "Enter Access Code"));

  const input = isAdmin
    ? el("input", { type: "password", autocomplete: "off", class: "auth-pin-input auth-password-input", placeholder: "Password" })
    : el("input", {
        type: "tel", inputmode: "numeric", pattern: "[0-9]*", maxlength: "4", autocomplete: "off",
        class: "auth-pin-input", placeholder: "\u2022\u2022\u2022\u2022"
      });

  input.addEventListener("input", () => {
    if (!isAdmin) input.value = input.value.replace(/[^0-9]/g, "").slice(0, 4);
    errorBox.textContent = "";
  });
  card.appendChild(input);

  const errorBox = el("div", { class: "auth-error" }, "");
  card.appendChild(errorBox);

  const authorizeBtn = el("button", { class: "btn btn-primary auth-btn" }, isAdmin ? "Authorize Administrator" : "Authorize iPad");
  card.appendChild(authorizeBtn);
  card.appendChild(el("button", { class: "btn btn-ghost auth-back-btn", onclick: () => renderAccessTypeScreen() }, "\u2190 Back"));

  function setBusy(busy) {
    authorizeBtn.disabled = busy;
    input.disabled = busy;
    authorizeBtn.textContent = busy ? "Checking\u2026" : (isAdmin ? "Authorize Administrator" : "Authorize iPad");
  }

  async function attemptAuthorize() {
    const value = input.value.trim();
    if (!isAdmin && value.length !== 4) {
      errorBox.textContent = "Enter the 4-digit access code.";
      return;
    }
    if (isAdmin && !value) {
      errorBox.textContent = "Enter the administrator password.";
      return;
    }
    if (!navigator.onLine) {
      errorBox.textContent = "No internet connection. Connect this device to the internet once to authorize it.";
      return;
    }
    setBusy(true);
    errorBox.textContent = "";
    try {
      const bodyObj = isAdmin
        ? { action: "authorizeAdmin", password: value }
        : { action: "authorizeInstaller", pin: value };

      let payload = null;
      let requestOk = false;
      if (isAdmin) {
        // Administrator Login: bounded timeout + transient retry (up to
        // 3 total attempts) - network failures, timeouts, HTTP
        // 408/429/5xx, and unreadable/non-JSON responses are retried;
        // a genuine parsed backend response - correct password OR a
        // real "Incorrect password." - resolves on the very first
        // attempt and is never retried, so a real wrong password can
        // never be silently re-attempted. Installer PIN authorization
        // below is completely unchanged.
        try {
          payload = await postToBackendWithRetry(bodyObj);
          // postToBackendOnce() only ever returns a payload here after a
          // genuinely OK (2xx) HTTP response - any non-OK status is
          // thrown instead (see its own !resp.ok branch) - so a
          // successful return already implies requestOk.
          requestOk = true;
        } catch (err) {
          errorBox.textContent = err && err.transient
            ? "The server did not respond correctly. Please try again."
            : "Could not reach the server. Check your connection and try again.";
          input.value = "";
          input.focus();
          return;
        }
      } else {
        // Installer PIN authorization - completely unchanged: a single
        // request, no timeout, no retry, and the SAME resp.ok
        // requirement as before this whole reliability change.
        const resp = await fetch(MWT_CONFIG.submitApiUrl, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify(bodyObj)
        });
        requestOk = resp.ok;
        try { payload = await resp.json(); } catch (parseErr) { /* handled below */ }
      }

      if (requestOk && payload && payload.success && payload.token) {
        if (isAdmin) setAdminToken(payload.token);
        else setDeviceToken(payload.token);

        content.innerHTML = "";
        content.appendChild(el("div", { class: "auth-gate" }, el("div", { class: "auth-card" }, [
          el("div", { class: "auth-logo" }, ["MWT ", el("span", {}, "INSTALLER")]),
          el("h2", {}, isAdmin ? "This device has been authorized as Administrator." : "This iPad has been authorized."),
          el("div", { class: "help-text" }, "Opening the dashboard\u2026")
        ])));
        setTimeout(async () => {
          if (isAdmin) {
            renderAdminDashboard();
          } else {
            document.getElementById("sidebar").style.display = "";
            document.getElementById("topbar").style.display = "";
            await refreshJobsCache();
            await cleanupOldSubmittedJobs();
            await cleanupOldSubmittedItineraries();
            render();
          }
        }, 900);
      } else {
        errorBox.textContent = (payload && payload.error) ? payload.error : ("Incorrect " + (isAdmin ? "password" : "access code") + ".");
        input.value = "";
        input.focus();
      }
    } catch (err) {
      errorBox.textContent = "Could not reach the server. Check your connection and try again.";
    } finally {
      setBusy(false);
    }
  }

  authorizeBtn.addEventListener("click", attemptAuthorize);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") attemptAuthorize(); });

  wrap.appendChild(card);
  content.appendChild(wrap);
  input.focus();
}

// ---------------------------------------------------------------
// Local retention: submitted jobs are kept locally for convenience for
// a limited time, then their local copy (and photos) are removed - the
// central Drive/Sheet archive is untouched and Admins keep seeing them
// there. Drafts and "ready" (offline-pending) jobs are NEVER
// auto-deleted, no matter how old.
// ---------------------------------------------------------------
async function cleanupOldSubmittedJobs() {
  try {
    // Only status/submittedAt/id are needed here - the lightweight
    // summaries path never touches jobAssets, so this runs on every app
    // open without hydrating any photo data at all.
    const jobs = await MwtDB.getAllJobSummaries();
    const cutoffMs = (MWT_CONFIG.submittedJobRetentionDays || 60) * 24 * 60 * 60 * 1000;
    const now = Date.now();
    for (const job of jobs) {
      if (job.status !== "submitted" || !job.submittedAt) continue;
      if (job.formType === "signoff") continue; // signed sign-offs are never auto-removed
      const age = now - new Date(job.submittedAt).getTime();
      if (age > cutoffMs) {
        await MwtDB.deleteJob(job.id);
      }
    }
  } catch (err) {
    console.warn("Local retention cleanup skipped:", err);
  }
}

// ---------------------------------------------------------------
// Administrator Dashboard - "Submitted Jobs"
// Only ever loads paginated metadata from the backend; the actual PDF
// for a row is fetched only when that row's "View PDF" is tapped.
// Installer drafts/local jobs are never shown here and never queried -
// this view talks only to the central archive via the Admin token.
// ---------------------------------------------------------------

const adminState = {
  page: 1,
  pageSize: 25,
  designFirm: "",
  sidemark: "",
  projectNumber: "",
  formType: "",
  rows: [],
  total: 0,
  loading: false,
  error: ""
};

// Which Admin tab is showing - "jobs" (Submitted Jobs, existing/
// untouched) or "itineraries" (Weekly Itineraries, new). Kept as a
// tiny piece of module state so switching tabs just re-renders the
// same dashboard function with a different branch taken.
let adminActiveTab = "jobs";

async function renderAdminDashboard() {
  document.getElementById("sidebar").style.display = "none";
  document.getElementById("topbar").style.display = "none";
  const content = document.getElementById("content");
  content.innerHTML = "";

  const wrap = el("div", { class: "admin-wrap" });

  const header = el("div", { class: "admin-header" }, [
    el("div", { class: "admin-title" }, adminActiveTab === "jobs" ? "Submitted Jobs" : "Weekly Itineraries"),
    el("button", {
      class: "btn btn-outline",
      onclick: () => {
        openModal({
          title: "Log out of Administrator Mode?",
          body: "This removes this device's Administrator authorization. You'll need the admin password again to view Submitted Jobs.",
          confirmLabel: "Log Out",
          confirmClass: "btn-danger",
          onConfirm: logOutAdmin
        });
      }
    }, "\u23FB Log Out")
  ]);
  wrap.appendChild(header);

  // Tab bar - Submitted Jobs / Weekly Itineraries. Switching tabs just
  // re-renders this same function with adminActiveTab changed; the
  // Submitted Jobs branch below is completely unchanged from before
  // this feature existed.
  const tabBar = el("div", { class: "admin-tab-bar" }, [
    el("button", {
      class: "admin-tab-btn" + (adminActiveTab === "jobs" ? " active" : ""),
      onclick: () => { adminActiveTab = "jobs"; renderAdminDashboard(); }
    }, "Submitted Jobs"),
    el("button", {
      class: "admin-tab-btn" + (adminActiveTab === "itineraries" ? " active" : ""),
      onclick: () => { adminActiveTab = "itineraries"; renderAdminDashboard(); }
    }, "Weekly Itineraries")
  ]);
  wrap.appendChild(tabBar);

  const filterBar = el("div", { class: "admin-filter-bar" });
  const resultsBox = el("div", { class: "admin-results" });

  if (adminActiveTab === "itineraries") {
    wrap.appendChild(filterBar);
    wrap.appendChild(resultsBox);
    content.appendChild(wrap);
    await renderItineraryAdminSection(resultsBox, filterBar);
    return;
  }

  const dfInput = el("input", { type: "text", placeholder: "Design Firm", value: adminState.designFirm });
  const sideInput = el("input", { type: "text", placeholder: "Sidemark", value: adminState.sidemark });
  const projInput = el("input", { type: "text", placeholder: "MWT Project #", value: adminState.projectNumber });
  const formSelect = el("select", {}, [
    el("option", { value: "" }, "All form types"),
    ...MWT_FORM_SCHEMAS.map((s) => el("option", { value: s.label, selected: adminState.formType === s.label ? "selected" : null }, s.label))
  ]);
  const searchBtn = el("button", { class: "btn btn-navy" }, "Search");
  [dfInput, sideInput, projInput].forEach((inp) => {
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") doSearch(); });
  });
  function doSearch() {
    adminState.designFirm = dfInput.value.trim();
    adminState.sidemark = sideInput.value.trim();
    adminState.projectNumber = projInput.value.trim();
    adminState.formType = formSelect.value;
    adminState.page = 1;
    loadAndRenderResults();
  }
  searchBtn.addEventListener("click", doSearch);
  formSelect.addEventListener("change", doSearch);

  filterBar.appendChild(dfInput);
  filterBar.appendChild(sideInput);
  filterBar.appendChild(projInput);
  filterBar.appendChild(formSelect);
  filterBar.appendChild(searchBtn);
  wrap.appendChild(filterBar);

  wrap.appendChild(resultsBox);

  content.appendChild(wrap);

  // Guards against overlapping Submitted Jobs requests - Search (and
  // the form-type "change" handler, which also calls doSearch(), plus
  // the pager's Prev/Next buttons below) can otherwise fire more than
  // one request that races to control the SAME resultsBox. Only one
  // request is ever allowed to be in flight at a time; a new call
  // while one is already running simply does nothing.
  let submittedJobsLoadInFlight = false;

  async function loadAndRenderResults() {
    if (submittedJobsLoadInFlight) return;
    submittedJobsLoadInFlight = true;
    searchBtn.disabled = true;

    try {
      resultsBox.innerHTML = "";
      if (!navigator.onLine) {
        resultsBox.appendChild(el("div", { class: "needs-review-banner" }, "No internet connection. Submitted Jobs requires an internet connection to load - please reconnect and search again."));
        return;
      }
      resultsBox.appendChild(el("div", { class: "help-text" }, "Loading\u2026"));

      const bodyObj = {
        action: "listSubmissions",
        adminToken: getAdminToken(),
        page: adminState.page,
        pageSize: adminState.pageSize,
        designFirm: adminState.designFirm,
        sidemark: adminState.sidemark,
        projectNumber: adminState.projectNumber,
        formType: adminState.formType
      };

      // Submitted Jobs gets its OWN dedicated request budget here -
      // NOT the shared 12-second default (which is still used exactly
      // as before by Administrator Login, and the shared 60-second
      // Submit & Send/Resend call is also unaffected) - a real listing
      // request can genuinely take longer than 12 seconds, and is
      // deliberately bounded to just 2 total attempts (rather than 3)
      // since each attempt already gets a full 60 seconds. The
      // underlying transient-vs-permanent classification (network
      // failure / timeout / HTTP 408,429,5xx / unreadable response vs
      // a genuine parsed backend result) is the SAME shared logic used
      // everywhere else - only these two options differ for this one
      // call site.
      let payload;
      try {
        payload = await mwtListByForm(bodyObj, { maxAttempts: 2, timeoutMs: 60000 });
      } catch (err) {
        resultsBox.innerHTML = "";
        resultsBox.appendChild(el("div", { class: "needs-review-banner" },
          err && err.transient
            ? "The server is temporarily not responding. Please try again."
            : "Could not reach the server. Check your connection and try again."
        ));
        return;
      }

      resultsBox.innerHTML = "";
      if (!payload || !payload.success) {
        resultsBox.appendChild(el("div", { class: "needs-review-banner" }, (payload && payload.error) ? payload.error : "Could not load submitted jobs."));
        return;
      }

      // A successful response must still have a genuinely usable rows
      // array before anything downstream (renderResultsTable, which
      // calls .forEach on it) ever touches it - an unexpected shape
      // here must be a visible error, never a silent blank screen.
      if (!Array.isArray(payload.rows)) {
        resultsBox.appendChild(el("div", { class: "needs-review-banner" }, "The server returned submitted jobs in an unexpected format. Please try again."));
        return;
      }

      adminState.rows = payload.rows;
      adminState.total = payload.total || 0;

      // renderResultsTable() clears and rebuilds resultsBox itself - if
      // it throws partway through for any unexpected reason, the box
      // would otherwise be left cleared with nothing re-added (exactly
      // the reported blank-screen symptom). Catching it here guarantees
      // a visible message instead.
      try {
        renderResultsTable(resultsBox);
      } catch (renderErr) {
        console.error("renderResultsTable failed:", renderErr);
        resultsBox.innerHTML = "";
        resultsBox.appendChild(el("div", { class: "needs-review-banner" }, "Submitted jobs were received but could not be displayed. Please refresh and try again."));
      }
    } finally {
      submittedJobsLoadInFlight = false;
      searchBtn.disabled = false;
    }
  }

  function renderResultsTable(box) {
    box.innerHTML = "";
    if (!adminState.rows.length) {
      box.appendChild(el("div", { class: "empty-state" }, [
        el("div", { class: "big" }, "\uD83D\uDCC1"),
        el("div", {}, "No submitted jobs match this search.")
      ]));
      return;
    }

    // Backend Sheet values can legitimately come back as numbers (e.g.
    // a numeric Project #) rather than strings - the shared el()
    // helper only converts STRING children into real text nodes (see
    // its own typeof check), so passing a raw number straight through
    // as a child throws inside appendChild(). This local helper safely
    // converts any backend row value into a displayable string (or the
    // existing "\u2014" placeholder for a missing value) before it
    // ever reaches el() - el() itself is untouched.
    function displayValue(value) {
      if (value === null || value === undefined || value === "") return "\u2014";
      return String(value);
    }

    const table = el("table", { class: "job-table" });
    table.appendChild(el("thead", {}, el("tr", {}, [
      el("th", {}, "Submitted"), el("th", {}, "Design Firm"), el("th", {}, "Sidemark"),
      el("th", {}, "Project #"), el("th", {}, "Form Type"), el("th", {}, "Designer Email"), el("th", {}, "")
    ])));
    const tbody = el("tbody", {});
    adminState.rows.forEach((r) => {
      // fmtTime() already returns a string for any input, including an
      // unparseable one (new Date(x).toLocaleString() renders as the
      // string "Invalid Date" rather than throwing), so it does not
      // itself need to change to stay safe - and converting its input
      // to a string BEFORE calling it would risk breaking a
      // legitimately numeric epoch-millis timestamp (new Date(number)
      // parses correctly; new Date(String(number)) generally does
      // not), which would change the visible date format for valid
      // data. This try/catch is kept purely as a genuine
      // belt-and-suspenders guard around the call site for any
      // truly unanticipated failure, without altering fmtTime() itself
      // or how any valid timestamp displays.
      let submittedDisplay;
      try {
        submittedDisplay = fmtTime(r.timestamp);
      } catch (e) {
        submittedDisplay = "";
      }
      tbody.appendChild(el("tr", {}, [
        el("td", {}, submittedDisplay),
        el("td", {}, displayValue(r.designFirm)),
        el("td", {}, displayValue(r.sidemark)),
        el("td", {}, displayValue(r.projectNumber)),
        el("td", {}, displayValue(mwtFormTypeDisplay(r.formType))),
        el("td", {}, displayValue(r.designerEmail)),
        el("td", {}, [
          el("button", { class: "btn btn-ghost", onclick: () => viewSubmittedPdf(r) }, "View PDF"),
          el("button", { class: "btn btn-ghost", onclick: () => downloadAdminPdf("getSubmissionPdf", getAdminToken(), r.submissionId, r.pdfFilename) }, "Download PDF"),
          String(r.formType) === "Job Completion Sign-off" ? null : el("button", { class: "btn btn-ghost itinerary-admin-delete-btn", onclick: () => confirmDeleteSubmission(r) }, "Delete")
        ])
      ]));
    });
    table.appendChild(tbody);
    box.appendChild(el("div", { class: "card", style: "overflow-x:auto;" }, table));

    const totalPages = Math.max(1, Math.ceil(adminState.total / adminState.pageSize));
    const pager = el("div", { class: "btn-row", style: "margin-top:12px;" }, [
      el("button", { class: "btn btn-outline", disabled: adminState.page <= 1 ? "disabled" : null, onclick: () => { adminState.page--; loadAndRenderResults(); } }, "\u2190 Prev"),
      el("div", { class: "help-text", style: "align-self:center;" }, "Page " + adminState.page + " of " + totalPages + " (" + adminState.total + " total)"),
      el("button", { class: "btn btn-outline", disabled: adminState.page >= totalPages ? "disabled" : null, onclick: () => { adminState.page++; loadAndRenderResults(); } }, "Next \u2192")
    ]);
    box.appendChild(pager);
  }

  function viewSubmittedPdf(row) {
    // Opens the low-memory single-page Admin viewer immediately (before
    // the network request even starts) - see showAdminPdfDocument().
    showAdminPdfDocument("getSubmissionPdf", getAdminToken(), row.submissionId, {
      title: "Submitted PDF \u2014 " + (row.designFirm || "") + " \u2013 " + (row.sidemark || "")
    });
  }

  // Admin-only, same safety pattern as the existing Weekly Itinerary
  // delete: this whole "Submitted Jobs" section is only ever reached
  // once already authorized as Administrator, so the button itself is
  // never visible to an Installer; the backend's deleteSubmission
  // action additionally requires a valid Admin token itself, enforced
  // server-side, not just by hiding the button. Purely a central-
  // archive action - never touches an installer's own local IndexedDB
  // copy of the job.
  function confirmDeleteSubmission(row) {
    openModal({
      title: "Delete this submitted job?",
      body: "This will remove this job from the Administrator archive and move its archived PDF to Google Drive Trash. An email that was already sent cannot be recalled.",
      confirmLabel: "Delete",
      confirmClass: "btn-danger",
      onConfirm: () => confirmDeleteAgain(() => doDeleteSubmission(row))
    });
  }

  async function doDeleteSubmission(row) {
    if (!navigator.onLine) {
      toast("No internet connection. Connect to delete this job.", "error");
      return;
    }
    toast("Deleting\u2026");
    try {
      const resp = await fetch(MWT_CONFIG.submitApiUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ action: "deleteSubmission", adminToken: getAdminToken(), submissionId: row.submissionId })
      });
      let payload = null;
      try { payload = await resp.json(); } catch (e) { /* handled below */ }
      if (!resp.ok || !payload || !payload.success) {
        // Row stays visible - do not remove anything from view on failure.
        toast((payload && payload.error) ? payload.error : "Could not delete that job.", "error");
        return;
      }
      toast("Job deleted.", "success");
      await loadAndRenderResults();
    } catch (err) {
      toast("Could not reach the server. Check your connection and try again.", "error");
    }
  }

  await loadAndRenderResults();
}

// ---------------------------------------------------------------
// Init
// ---------------------------------------------------------------

function updateOfflineBanner() {
  const banner = document.getElementById("offline-banner");
  if (!banner) return;
  banner.classList.toggle("show", !navigator.onLine);
}

window.addEventListener("online", updateOfflineBanner);
window.addEventListener("offline", updateOfflineBanner);

document.addEventListener("DOMContentLoaded", async () => {
  document.getElementById("menu-btn").addEventListener("click", () => {
    document.getElementById("sidebar").classList.toggle("open");
  });
  updateOfflineBanner();

  if (getDeviceToken()) {
    // Already authorized as Installer on this iPad - go straight to the
    // dashboard, no network call needed (keeps app opening fully
    // offline-capable).
    await refreshJobsCache();
    await cleanupOldSubmittedJobs();
    await cleanupOldSubmittedItineraries();
    render();
    // Rebuild autocomplete history from jobs already saved on this tablet
    // (after first paint, best-effort, never blocks opening the app).
    setTimeout(seedAutocompleteFromSavedJobs, 1500);
  } else if (getAdminToken()) {
    // Already authorized as Administrator - Submitted Jobs itself needs
    // a connection to load, but opening the app does not.
    renderAdminDashboard();
  } else {
    renderAccessTypeScreen();
  }
});
