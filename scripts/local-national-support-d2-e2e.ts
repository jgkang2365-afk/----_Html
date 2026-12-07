import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import bcrypt from "bcryptjs";
import { createClient } from "@supabase/supabase-js";

const api = "http://127.0.0.1:59321";
const app = "http://127.0.0.1:3197";
const mock = "http://127.0.0.1:3198";
const targets = ["A", "B", "C", "D", "E"].map(letter => "D2" + randomBytes(2).toString("hex") + letter);
const year = Number(new Intl.DateTimeFormat("en", { timeZone: "Asia/Seoul", year: "numeric" }).format());
const period = "하반기";
const children = new Set<ChildProcess>();
const dbKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";

function checkIsolatedEnvironment() {
  assert.equal(process.env.NEXT_PUBLIC_APP_ENV, "local");
  assert.equal(process.env.NEXT_PUBLIC_SUPABASE_URL, api);
  assert.equal(process.env.SUPABASE_URL, api);
  assert.ok(dbKey && anonKey && process.env.NATIONAL_SUPPORT_CHROMEDRIVER);
}

function stop(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } else {
    process.kill(-child.pid, "SIGTERM");
  }
}

function launch(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, args, {
    env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32",
  });
  children.add(child);
  child.stdout?.on("data", (chunk: Buffer) => process.stdout.write(chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk.toString()));
  return child;
}

function assertDb<T>(result: { data: T; error: { message: string } | null }): T {
  if (result.error) throw new Error(result.error.message);
  return result.data;
}

async function until<T>(description: string, read: () => Promise<T | null>, timeoutMs = 100_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (value !== null) return value;
    await wait(250);
  } while (Date.now() < deadline);
  throw new Error(description);
}

async function verifyPausedAdminScreen(cookie: string, env: NodeJS.ProcessEnv) {
  const script = [
    "import os, sys",
    "from selenium import webdriver",
    "from selenium.webdriver.chrome.options import Options",
    "from selenium.webdriver.chrome.service import Service",
    "from selenium.webdriver.common.by import By",
    "from selenium.webdriver.support.ui import WebDriverWait",
    "options = Options()",
    "options.page_load_strategy = 'eager'",
    "options.add_argument('--headless=new')",
    "options.add_argument('--disable-background-networking')",
    "options.add_argument('--no-proxy-server')",
    "options.add_argument('--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1')",
    "service = Service(os.environ['NATIONAL_SUPPORT_CHROMEDRIVER'], service_args=['--disable-build-check'])",
    "name, value = sys.stdin.readline().strip().split('=', 1)",
    "with webdriver.Chrome(service=service, options=options) as driver:",
    "    driver.set_page_load_timeout(50)",
    "    driver.get('http://127.0.0.1:3197/api/test-env')",
    "    driver.add_cookie({'name': name, 'value': value, 'path': '/'})",
    "    driver.get('http://127.0.0.1:3197/users')",
    "    WebDriverWait(driver, 35).until(lambda browser: browser.execute_script(\"return Array.from(document.querySelectorAll('button')).some(button => button.innerText.trim() === '조회 재개')\"))",
    "    assert '건강디딤돌 조회 중단' in driver.find_element(By.TAG_NAME, 'body').text",
  ].join("\n");
  await new Promise<void>((resolve, reject) => {
    const child = spawn("python", ["-B", "-c", script], {
      env: { ...env, PYTHONUTF8: "1" }, stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true, detached: process.platform !== "win32",
    });
    children.add(child);
    let errorOutput = "";
    child.stderr?.on("data", (chunk: Buffer) => { errorOutput += chunk.toString(); });
    child.stdin?.end(cookie + "\n");
    child.on("error", reject);
    child.on("exit", code => code === 0 ? resolve() : reject(new Error(errorOutput || "Admin pause screen check failed")));
  });
}

const emptyResultGrid = "<table id=applicateGrid><tr><td>조회된 내역이 없습니다.</td></tr></table>";

function fixturePage() {
  return '<!doctype html><html lang="ko"><meta charset="utf-8"><form action="/fixture/result"><main id="contents"><article>' +
    '<div class="listSearch"><div><figure><div><input name="sanjae" type="text" aria-label="산재"></div></figure><figure></figure>' +
    '<figure><div><input name="representative" type="text" aria-label="대표자"></div></figure>' +
    '<figure><div><input name="commencement" type="text" aria-label="개시"></div></figure></div>' +
    '<button type="button" onclick="lookup(this.form)">조회</button>' +
    '</div><div id="result"></div></article></main></form><script>' +
    'function lookup(form) { const result = document.querySelector("#result"); result.innerHTML=' +
    JSON.stringify(emptyResultGrid) + '; fetch(form.action+"?"+new URLSearchParams(new FormData(form)))' +
    '.then(r=>r.text()).then(html=>result.innerHTML=html); }</script></html>';
}

function applicationFixturePage() {
  const searchDialog = '<div><div><section><div><div><input id="searchText"><input id="bizStrtNo">' +
    '<button>조회</button></div></div><footer><button>취소</button><button>확인</button></footer></section></div></div>';
  const radioDialog = '<div><div><section><div><div class="table"><table><tbody><tr>' +
    '<td class="case0"><label><input type="radio"></label></td></tr></tbody></table></div></div></section></div></div>';
  const institution = '<div id="MeasurementInstitutionListGrid"><div><div><div></div><div><div></div><div><div><div>' +
    '<table><tbody><tr><td><label>합성 기관</label></td></tr></tbody></table></div></div></div></div></div></div></div>';
  return '<!doctype html><html lang="ko"><meta charset="utf-8"><body><div id="app"><div id="contents">' +
    '<header><div></div><div><button>신청</button></div></header><div><div><a href="#form">50인 미만 신청</a></div></div>' +
    '<section id="form"><div><label>약관</label></div><section><div><div><button>사업장 검색</button></div>' +
    '<section><footer><label>서약</label></footer></section></div></section>' +
    '<section><div><div><label>작업환경측정</label></div></div><button title="반기 종류 선택">반기</button><ul><li><span>하반기</span></li></ul></section>' +
    '<section><div><button>기관 검색</button></div>' + institution + '</section><section></section><section></section>' +
    '<section><div></div><div><div><input type="text"></div></div></section>' +
    '<section><div><div><button>근로자수 확인</button></div></div><span id="percentage">50인 미만</span></section>' +
    '<section><div></div><div><label>환수 동의</label></div></section></section>' +
    '<input id="businessRvNm"><input id="name"><footer><div></div><div><button id="next">다음</button></div></footer>' +
    '<p>접수연도 ' + year + '</p><p id="application-result"></p></div>' +
    '<div></div><div></div><div></div><div></div><div></div><div><div><section><footer>' +
    '<button>취소</button><button><span>확인</span></button></footer></section></div>' +
    '<section id="confirm-application" hidden><footer><button>취소</button><button>확인</button></footer></section></div></div><div></div>' +
    searchDialog + radioDialog + '<script>let clicks=0;document.querySelector("#next").onclick=()=>{' +
    'if(++clicks===2){document.querySelector("#confirm-application").hidden=false;' +
    'fetch("/fixture/application",{method:"POST"}).then(r=>r.text()).then(s=>' +
    'document.querySelector("#application-result").textContent=s);}};</script></body></html>';
}

async function run() {
  checkIsolatedEnvironment();
  const db = createClient(api, dbKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const password = randomBytes(24).toString("base64url");
  const hash = await bcrypt.hash(password, 8);
  const users = assertDb(await db.from("users").select("id,name,role").in("id", [9001, 9002]));
  const admin = users.find(user => user.role === "관리자");
  const ordinary = users.find(user => user.role === "사용자");
  assert.ok(admin && ordinary, "Synthetic admin and ordinary accounts are required");
  assertDb(await db.from("users").update({ password_hash: hash }).in("id", [admin.id, ordinary.id]));
  const temp = path.join(process.cwd(), "node_modules", ".cache", "national-support-d2-e2e");
  mkdirSync(temp, { recursive: true });
  const localEnv = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp,
    NEXT_PUBLIC_VERCEL_ENV: "development", VERCEL_ENV: "development", NEXT_TELEMETRY_DISABLED: "1" };
  const next = path.resolve("node_modules", "next", "dist", "bin", "next");
  const nextMode = process.env.NATIONAL_SUPPORT_E2E_USE_BUILD === "true" ? "start" : "dev";
  launch([next, nextMode, "--hostname", "127.0.0.1", "--port", "3197"], {
    ...localEnv, VERCEL: "1", REPORT_STORAGE_ROOT: "", NATIONAL_SUPPORT_WORKER_ENABLED: "false",
    GOOGLE_CALENDAR_ID: "", GOOGLE_CREDENTIALS_JSON: "",
  });

  let mode: "support" | "restricted" | "none" | "apply" = "support";
  let navigations = 0;
  let submittedLookups = 0;
  let applications = 0;
  let submittedApplications = 0;
  const server = createServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    const url = new URL(request.url || "/", mock);
    const route = url.pathname;
    if (route.endsWith("/cont/sub1")) {
      navigations++;
      if (mode === "restricted") {
        response.writeHead(429, { "Retry-After": "120" });
        response.end("Too many requests");
      } else response.end(fixturePage());
    } else if (route === "/fixture/result") {
      if (url.searchParams.get("representative") !== "합성대표" ||
          !/^\d{11}$/.test(url.searchParams.get("sanjae") || "") ||
          url.searchParams.get("commencement") !== "00000000000") {
        response.writeHead(400).end();
        return;
      }
      submittedLookups++;
      if (mode === "support") {
        const finalResult = "<table id=applicateGrid><tr><th>결과</th></tr><tr><td>" + year + "</td><td>" + period + "</td><td>대상</td></tr></table>";
        setTimeout(() => response.end(finalResult), 2200);
      } else {
        response.end(emptyResultGrid);
      }
    } else if (route.endsWith("/step-stone/info")) {
      applications++;
      response.end(applicationFixturePage());
    } else if (route === "/fixture/application" && request.method === "POST") {
      submittedApplications++;
      response.end("신청이 완료되었습니다.");
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(3198, "127.0.0.1", resolve);
  });

  function newWorker() {
    return launch([path.resolve("node_modules", "tsx", "dist", "cli.mjs"), process.argv[1], "--worker"], {
      ...localEnv, REPORT_STORAGE_ROOT: temp, NATIONAL_SUPPORT_WORKER_ENABLED: "true",
      NATIONAL_SUPPORT_HEADLESS: "true", NATIONAL_SUPPORT_MOCK_ORIGIN: mock,
    });
  }

  async function request(route: string, body?: unknown, cookie?: string, method?: "PATCH") {
    const response = await fetch(app + route, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json().catch(() => null);
    return { status: response.status, result, cookie: response.headers.get("set-cookie")?.split(";", 1)[0] };
  }

  async function login(name: string) {
    const logged = await request("/api/auth/login", { name, password, rememberMe: false });
    assert.equal(logged.status, 200, JSON.stringify(logged.result));
    assert.ok(logged.cookie?.startsWith("auth_session="));
    return logged.cookie;
  }

  async function target(index: number, day: string | null, confirmed = false, canApply = false) {
    const code = targets[index];
    assertDb(await db.from("business_info").insert({ code, business_name: code, representative_name: "합성대표" }));
    const row = assertDb(await db.from("measurement_target_business").insert({
      code, year, period, measurement_date: day, business_name: code, is_registered: "미실시",
      industrial_accident_number: "1000000000" + (index + 1), commencement_number: "00000000000",
      representative_name: "합성대표", national_support_status: confirmed ? "비대상" : null,
      sync_status: confirmed ? "수동확정" : null,
      manager_name: canApply ? "합성담당" : null, manager_mobile: canApply ? "01098765432" : null,
    }).select("id,code,year,period").single());
    return { ...row, target_id: row.id, intent: "direct", mode: "lookup_only" };
  }

  async function terminal(filter: { job: string } | { code: string }, timeoutMs?: number) {
    return until("Job did not terminate: " + JSON.stringify(filter), async () => {
      const query = db.from("automation_jobs").select("id,status,result_code,portal_started_at,effect_started_at,effect_confirmed_at,error_message")
        .in("status", ["COMPLETED", "FAILED", "CONFIRM_REQUIRED"]);
      const condition = "job" in filter ? query.eq("id", filter.job) : query.eq("request_payload->>code", filter.code);
      return assertDb(await condition.maybeSingle());
    }, timeoutMs);
  }

  function kstDay(offset: number) {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul", dateStyle: "short" })
      .format(new Date(Date.now() + offset * 86_400_000));
  }

  async function verifyNewBusinessRegistrations(administratorCookie: string, ordinaryCookie: string) {
    mode = "apply";
    const firstDate = kstDay(3);
    const d2Slot = new Date(kstDay(1) + "T17:00:00+09:00").toISOString();
    const nextDay = kstDay(1);
    const cases = [
      { index: 0, type: "first_measurement", date: firstDate, cookie: administratorCookie },
      { index: 1, type: "external_new", date: null, cookie: ordinaryCookie },
    ] as const;
    const worker = newWorker();

    async function jobsFor(code: string) {
      return assertDb(await db.from("automation_jobs")
        .select("id,status,available_at,portal_started_at,request_payload")
        .eq("job_type", "NATIONAL_SUPPORT").eq("request_payload->>code", code));
    }

    for (const scenario of cases) {
      const code = targets[scenario.index];
      // The registration form selects a master business. The target and its
      // reservation are created solely through the normal registration endpoint.
      assertDb(await db.from("business_info").insert({
        code, business_name: "합성 " + scenario.type, representative_name: "합성대표",
      }));
      const fields = {
        code, year, period, business_name: "합성 " + scenario.type, business_type: scenario.type,
        measurement_date: scenario.date, industrial_accident_number: "1000000000" + (scenario.index + 1),
        commencement_number: "00000000000", representative_name: "합성대표",
        manager_name: "합성담당", manager_mobile: "01098765432", total_employees: 21,
      };
      const registered = await request("/api/businesses", fields, scenario.cookie);
      assert.equal(registered.status, 200, JSON.stringify(registered.result));
      assert.equal(registered.result.data.business_type, scenario.type);
      assert.equal(registered.result.data.measurement_date, scenario.date);
      assert.equal(registered.result.data.national_support_status, null);
      const id = registered.result.data.id;
      const originalJobs = await jobsFor(code);
      if (scenario.date) {
        assert.equal(originalJobs.length, 1);
        assert.equal(originalJobs[0].status, "PENDING");
        assert.equal(originalJobs[0].portal_started_at, null);
        assert.equal(new Date(originalJobs[0].available_at).toISOString(), d2Slot);
      } else {
        assert.equal(originalJobs.length, 0, "An unscheduled registration has no reservation");
      }
      assert.equal(navigations, scenario.index, "The registration alone cannot access the portal");
      assert.equal((await request("/api/businesses", fields, scenario.cookie)).status, 409);

      const edited = await request("/api/businesses", { id, code, year, period,
        updates: { measurement_date: nextDay, measurement_end_date: nextDay },
      }, scenario.cookie, "PATCH");
      assert.equal(edited.status, 200, JSON.stringify(edited.result));
      const dueJobs = await jobsFor(code);
      assert.equal(dueJobs.length, 1);
      assert.equal(dueJobs[0].request_payload.schedule, "d2");
      assert.equal(dueJobs[0].request_payload.measurement_day, nextDay);
      assert.ok(Date.parse(dueJobs[0].available_at) <= Date.now() + 1_000, "D-1 save must be immediately available");
      if (originalJobs.length) assert.equal(dueJobs[0].id, originalJobs[0].id);

      const result = await terminal({ job: dueJobs[0].id }, 180_000);
      assert.equal(result.status, "COMPLETED", result.error_message || "");
      assert.equal(result.result_code, "APPLIED_WAITING_RESULT");
      assert.ok(result.portal_started_at && result.effect_started_at && result.effect_confirmed_at);
      assert.equal(assertDb(await db.from("measurement_journal").select("id")
        .eq("code", code).eq("measurement_year", year).eq("measurement_period", period)).length, 0);
      const state = assertDb(await db.from("measurement_target_business")
        .select("business_type,measurement_date,sync_status,national_support_status").eq("id", id).single());
      assert.deepEqual(state, {
        business_type: scenario.type, measurement_date: nextDay,
        sync_status: "신청완료대기", national_support_status: null,
      });
      assert.equal((await jobsFor(code)).length, 1, "D-2 must not produce a final lookup");
      for (const count of [navigations, submittedLookups, applications, submittedApplications]) {
        assert.equal(count, scenario.index + 1, "Each type needs exactly one lookup and one application");
      }
      console.log("D2 신규 등록 PASS", {
        type: scenario.type, initialReservation: scenario.date ? d2Slot : null,
        savedDate: nextDay, d1AvailableAt: dueJobs[0].available_at,
        lookupNavigations: 1, submittedLookups: 1, applicationNavigations: 1, submittedApplications: 1,
        resultCode: result.result_code, status: state.sync_status, effectRecorded: true, followupJobs: 0,
      });
    }
    stop(worker);
  }

  async function verifyManualClear(administratorCookie: string, ordinaryCookie: string) {
    const route = "/api/businesses/national-support";
    const row = await target(0, null, true, true);
    const official = await target(1, null, true, true);
    const missingContact = await target(2, null);
    for (const cookie of [ordinaryCookie, administratorCookie]) {
      const blocked = await request(route + "/apply", { ...row, mode: "apply_if_missing" }, cookie);
      assert.equal(blocked.result.resultCode, "CONFIRMED_SKIP");
      assert.equal(blocked.result.jobId, undefined);
      const bulk = await request(route + "/status-summary?year=" + year + "&period=" + encodeURIComponent(period), undefined, cookie);
      assert.equal(bulk.status, 200);
      assert.ok(!bulk.result.queue.some((item: { id: number }) => item.id === row.id || item.id === official.id));
    }
    assert.equal(navigations, 0);
    assert.equal(assertDb(await db.from("automation_jobs").select("id").eq("request_payload->>code", row.code)).length, 0);

    const reset = await request(route + "/manual-status", { ...official, national_support_status: "대상" }, administratorCookie, "PATCH");
    assert.equal(reset.result.data.national_support_status, "대상");
    assertDb(await db.from("national_support_application").update({
      status_source: "confirmed_result", national_support_status: "대상", result: "지원", application_status: "○",
    }).eq("code", official.code).eq("year", year).eq("period", period));
    const adminClear = await request(route + "/manual-status", { ...official, national_support_status: "RESET" }, administratorCookie, "PATCH");
    assert.equal(adminClear.result.data.national_support_status, null);
    const officialMode = await request(route + "/apply", { ...official, mode: "apply_if_missing" }, ordinaryCookie);
    assert.equal(officialMode.result.mode, "lookup_only");
    assert.match(officialMode.result.lookupOnlyMessage, /기존 신청 또는 처리 이력/);
    const missingMode = await request(route + "/apply", { ...missingContact, mode: "apply_if_missing" }, ordinaryCookie);
    assert.equal(missingMode.result.mode, "lookup_only");
    assert.match(missingMode.result.lookupOnlyMessage, /담당자명/);
    assertDb(await db.from("automation_jobs").update({ status: "CANCELLED" })
      .in("id", [officialMode.result.jobId, missingMode.result.jobId]));

    await new Promise<void>((resolve, reject) => {
      const browser = spawn("python", ["-B", "scripts/local-national-support-manual-clear-browser.py"], {
        env: { ...localEnv, PYTHONUTF8: "1" }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
        detached: process.platform !== "win32",
      });
      children.add(browser);
      browser.stdout?.on("data", (chunk: Buffer) => process.stdout.write(chunk.toString()));
      browser.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk.toString()));
      browser.stdin?.end(JSON.stringify({ cookie: ordinaryCookie, code: row.code, year, period }));
      browser.on("error", reject);
      browser.on("exit", code => code === 0 ? resolve() : reject(new Error("Manual clear browser failed")));
    });

    const current = assertDb(await db.from("measurement_target_business")
      .select("national_support_status, national_support_manual_reset_at").eq("id", row.id).single());
    assert.equal(current.national_support_status, null);
    assert.ok(current.national_support_manual_reset_at);
    const application = assertDb(await db.from("national_support_application")
      .select("national_support_status,status_source,result,application_status").eq("code", row.code).eq("year", year).eq("period", period).single());
    assert.deepEqual(application, { national_support_status: null, status_source: null, result: null, application_status: null });
    const job = assertDb(await db.from("automation_jobs").select("id,request_payload,portal_started_at")
      .eq("request_payload->>code", row.code).single());
    assert.equal(job.request_payload.intent, "direct");
    assert.equal(job.request_payload.mode, "apply_if_missing");
    assert.equal(job.request_payload.schedule, undefined);
    assert.equal(job.request_payload.year, year);
    assert.equal(job.request_payload.period, period);
    assert.equal(job.portal_started_at, null);
    assert.equal(navigations, 0);

    mode = "apply";
    const worker = newWorker();
    const applied = await terminal({ job: job.id });
    assert.equal(applied.result_code, "APPLIED_WAITING_RESULT", applied.error_message || "");
    assert.ok(applied.portal_started_at && applied.effect_started_at && applied.effect_confirmed_at);
    const appliedTarget = assertDb(await db.from("measurement_target_business")
      .select("sync_status,national_support_status").eq("id", row.id).single());
    assert.deepEqual(appliedTarget, { sync_status: "신청완료대기", national_support_status: null });
    assert.equal(navigations, 1);
    assert.equal(submittedLookups, 1);
    assert.equal(applications, 1);
    assert.equal(submittedApplications, 1);
    const followup = assertDb(await db.from("automation_jobs").select("id,status,request_payload")
      .eq("request_payload->>code", row.code).eq("request_payload->>mode", "final_lookup").single());
    assert.equal(followup.request_payload.effect_started, true);
    assert.equal(followup.status, "PENDING");
    const whilePending = await request(route + "/apply", { ...row, mode: "apply_if_missing" }, administratorCookie);
    assert.equal(whilePending.result.errorCode, "NATIONAL_SUPPORT_ALREADY_RUNNING");
    // Cancel only the fixture's pending follow-up to exercise the completed-effect guard.
    assertDb(await db.from("automation_jobs").update({ status: "CANCELLED" }).eq("id", followup.id));
    const duplicate = await request(route + "/apply", { ...row, mode: "apply_if_missing" }, administratorCookie);
    assert.equal(duplicate.result.mode, "lookup_only");
    assert.match(duplicate.result.lookupOnlyMessage, /기존 신청 또는 처리 이력/);
    assertDb(await db.from("automation_jobs").update({ status: "CANCELLED" }).eq("id", duplicate.result.jobId));
    stop(worker);
    console.log("수동 해제 브라우저 → API → Supabase → Windows Worker → 모의 신청 1회 PASS");
  }

  const day = kstDay(1);
  try {
    await until("Next test server did not start", async () => {
      try { return (await fetch(app + "/api/test-env")).ok ? true : null; }
      catch { return null; }
    });
    const administratorCookie = await login(admin.name);
    const ordinaryCookie = await login(ordinary.name);
    if (process.argv.includes("--manual-clear")) {
      await verifyManualClear(administratorCookie, ordinaryCookie);
      return;
    }
    if (process.argv.includes("--new-business")) {
      await verifyNewBusinessRegistrations(administratorCookie, ordinaryCookie);
      return;
    }
    const route = "/api/businesses/national-support";
    if (process.argv.includes("--application-only")) {
      mode = "apply";
      assertDb(await db.from("national_support_portal_gate")
        .update({ paused_reason: null, resume_after: null, next_start_at: null }).eq("singleton", true));
      const applicationTarget = await target(4, day, false, true);
      newWorker();
      const outcome = await terminal({ code: applicationTarget.code });
      assert.equal(outcome.result_code, "APPLIED_WAITING_RESULT",
        JSON.stringify({ outcome, navigations, submittedLookups, applications, submittedApplications }));
      assert.equal(submittedApplications, 1);
      console.log("D2 E2E application PASS", { navigations, submittedLookups, applications, submittedApplications });
      return;
    }
    const a = await target(0, day);
    const b = await target(1, null);
    const c = await target(2, null);
    const d = await target(3, null);
    const listed = await request("/api/businesses?year=" + year + "&period=" + encodeURIComponent(period),
      undefined, administratorCookie);
    assert.equal(listed.status, 200, JSON.stringify(listed.result));
    const businessRows = listed.result.businesses;
    assert.ok(businessRows?.find((row: { code: string }) => row.code === a.code)?.national_support_automatic_lookup_at);
    assert.equal((await request(route + "/apply", { ...a, intent: "automatic" }, ordinaryCookie)).status, 409);
    assert.equal((await request(route + "/portal", { confirm: true }, ordinaryCookie)).status, 403);

    let worker = newWorker();
    const auto = await terminal({ code: a.code });
    assert.equal(auto.result_code, "SUPPORT", auto.error_message || "");
    assert.ok(auto.portal_started_at);
    assert.equal(navigations, 1);
    assert.equal(submittedLookups, 1);
    assertDb(await db.from("measurement_target_business").update({ measurement_date: null }).eq("id", a.id));
    assertDb(await db.from("measurement_target_business").update({ measurement_date: day }).eq("id", a.id));
    assert.equal(assertDb(await db.from("automation_jobs").select("id").eq("request_payload->>code", a.code)).length, 1);

    const gate = assertDb(await db.from("national_support_portal_gate").select("next_start_at").single());
    assert.ok(Date.parse(gate.next_start_at) - Date.now() > 45_000);
    mode = "restricted";
    const excluded = await request(route + "/apply", a, ordinaryCookie);
    assert.equal(excluded.result.resultCode, "CONFIRMED_SKIP");
    const first = await request(route + "/apply", b, ordinaryCookie);
    const second = await request(route + "/apply", c, administratorCookie);
    assert.equal(first.status, 200, JSON.stringify(first.result));
    assert.equal(second.status, 200, JSON.stringify(second.result));
    await wait(400);
    assert.equal(navigations, 1, "The common cooldown must defer later jobs");
    stop(worker);
    assertDb(await db.from("national_support_portal_gate").update({ next_start_at: null }).eq("singleton", true));
    worker = newWorker();
    const blocked = await terminal({ job: first.result.jobId });
    assert.equal(blocked.status, "FAILED");
    assert.match(blocked.error_message || "", /429/);
    assert.equal(navigations, 2);
    assert.equal(submittedLookups, 1, "HTTP access rejection precedes any form request");
    assert.equal((await request(route + "/portal", undefined, administratorCookie)).result.paused, true);
    assert.equal((await request(route + "/apply", d, ordinaryCookie)).status, 503);
    assert.equal((await request(route + "/portal", { confirm: true }, administratorCookie)).status, 409);
    await verifyPausedAdminScreen(administratorCookie, localEnv);
    stop(worker);
    worker = newWorker();
    await wait(1000);
    assert.equal(navigations, 2, "Restart after restriction must not start queued external requests");
    assert.equal(assertDb(await db.from("automation_jobs").select("status").eq("id", second.result.jobId).single()).status, "PENDING");

    mode = "none";
    // Expire the fixture clock and the common gap without adding production polling.
    assertDb(await db.from("national_support_portal_gate").update({ resume_after: null, next_start_at: null }).eq("singleton", true));
    assert.equal((await request(route + "/portal", { confirm: true }, administratorCookie)).status, 200);
    assert.equal((await terminal({ job: second.result.jobId })).result_code, "LOOKUP_NO_RESULT");
    assert.equal(navigations, 3);
    assert.equal(submittedLookups, 2);
    assert.equal(applications, 0, "Direct lookup must not open the application form");
    mode = "apply";
    assertDb(await db.from("national_support_portal_gate").update({ next_start_at: null }).eq("singleton", true));
    const e = await target(4, day, false, true);
    const applicationJob = await terminal({ code: e.code });
    assert.equal(applicationJob.result_code, "APPLIED_WAITING_RESULT", applicationJob.error_message || "");
    assert.equal(navigations, 4);
    assert.equal(submittedLookups, 3);
    assert.equal(applications, 1);
    assert.equal(submittedApplications, 1);
    assert.equal(assertDb(await db.from("automation_jobs").select("id").eq("request_payload->>code", e.code)).length, 1);
    console.log("D2 E2E PASS", { navigations, submittedLookups, applications, submittedApplications });
  } finally {
    for (const child of children) stop(child);
    server.closeAllConnections();
    server.close();
  }
}

if (process.argv[2] === "--worker") {
  checkIsolatedEnvironment();
  assert.equal(process.env.NATIONAL_SUPPORT_MOCK_ORIGIN, mock);
  import("../lib/automation/local-automation-worker").then(({ LocalAutomationWorker }) => {
    LocalAutomationWorker.getInstance().start();
  }).catch(error => { console.error(error); process.exitCode = 1; });
} else {
  run().catch(error => { console.error(error); process.exitCode = 1; });
}
