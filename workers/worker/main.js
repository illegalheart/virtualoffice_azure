// ドットオフィス チーム試用版 — Cloudflare Workers 移植
// 元: virtualoffice/team/server.cjs (Node.js + node:sqlite)
// 移植先: Worker (静的配信 + KV画像) + Durable Object (SQLite) 1個に全状態を集約
//
// 元との違い:
// - office.sqlite は移行せず新規開始。最初のマスター登録はセットアップコード必須
//   (公開URLを先に開いた第三者がマスターになるのを防ぐ)。コードのハッシュのみ埋め込み。
// - パスワードは scrypt -> PBKDF2-SHA256 100,000回 (WebCrypto)。新規DBなので互換問題なし。
// - セッション/招待コード/OAuth state は DO の SQLite に保存し、再起動・evict で消えない。
//   (元はメモリ保持で再起動失効。招待は24時間・単回という仕様は維持)
// - 在席同期トークン (sources/chatTokens) と seen/レート制限はメモリ保持のまま
//   (元READMEの「再起動で同期終了」と同じ性格)。定期refreshはAPIアクセス時に間引き実行。
// - OAuth設定は config.json の代わりに Worker secret:
//   OAUTH_GOOGLE_ID / OAUTH_GOOGLE_SECRET, OAUTH_MICROSOFT_*, OAUTH_PERSONAL_*,
//   OAUTH_GMAIL_*, OAUTH_WORKS_*, OAUTH_LINE_* (gmail→google, personal→microsoft の
//   フォールバックは元と同じ)。未設定のサービスは無効 (enabled に出ない)。
// - origin はリクエストURLから動的に取得 (workers.dev / 独自ドメインどちらでも動く)。

const ASSETS = /*__ASSETS__*/{};
const SETUP_HASH = "__SETUP_HASH__";

const enc = new TextEncoder();
const b64url = (buf) => {
  let s = "";
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};
const token = () => b64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
const sha256hex = async (s) => {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
};
const digest = async (s) => b64url(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function hashPw(pw, salt) {
  const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: enc.encode(salt), iterations: 100000, hash: "SHA-256" }, key, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function timeoutFetch(url, opts = {}, ms = 9000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try { return await fetch(url, { ...opts, signal: c.signal }); }
  finally { clearTimeout(t); }
}

const fail = (s = "入力内容を確認してください") => { throw new Error(s); };
const check = (v, s) => { if (!v) fail(s); };
const str = (v, n) => { check(typeof v === "string" && v.length <= n); return v.trim(); };
const num = (v, n) => { check(Number.isInteger(v) && v >= 0 && v < n); return v; };
const day = () => new Date(Date.now() + 32400000).toISOString().slice(0, 10);
const cookie = (name, v, seconds) =>
  name + "=" + v + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + seconds + "; Secure";

const providers = {
  google: ["https://accounts.google.com/o/oauth2/v2/auth", "https://oauth2.googleapis.com/token", "https://openidconnect.googleapis.com/v1/userinfo", "https://www.googleapis.com/auth/chat.users.availability.readonly", "https://chat.googleapis.com/v1/users/me/availability"],
  microsoft: ["https://login.microsoftonline.com/common/oauth2/v2.0/authorize", "https://login.microsoftonline.com/common/oauth2/v2.0/token", "https://graph.microsoft.com/oidc/userinfo", "https://graph.microsoft.com/Presence.Read", "https://graph.microsoft.com/v1.0/me/presence"],
};
providers.personal = providers.microsoft.map((v) => v.replace("/common/", "/consumers/"));
providers.gmail = providers.google;
providers.works = ["https://auth.worksmobile.com/oauth2/v2.0/authorize", "https://auth.worksmobile.com/oauth2/v2.0/token", "https://www.worksapis.com/v1.0/users/me", "user.read", "https://www.worksapis.com/v1.0/users/me/user-profile-statuses"];
providers.line = ["https://access.line.me/oauth2/v2.1/authorize", "https://api.line.me/oauth2/v2.1/token", "https://api.line.me/v2/profile", "", ""];

const platforms = { microsoft: "Teams 法人", personal: "Teams 個人", gmail: "Google 個人", google: "Google Workspace", works: "LINE WORKS", line: "LINE 個人" };
const endpoints = { microsoft: ["teams.microsoft.com", "teams.cloud.microsoft"], personal: ["teams.live.com", "teams.microsoft.com", "teams.microsoft.us"], google: ["chat.google.com", "mail.google.com"], gmail: ["chat.google.com", "mail.google.com"], works: ["works.do", "talk.worksmobile.com", "line-works.com", "talk.line-works.com"], line: ["line.me", "lin.ee"] };
function contactType(p, val) {
  if (!Object.hasOwn(platforms, p) || typeof val !== "string" || val.length > 512) return "";
  if (!["works", "line"].includes(p) && /^[^\s@:/?#]+@[^\s@/:?#]+\.[^\s@/:?#]+$/.test(val)) return "email";
  try {
    const u = new URL(val);
    if (u.protocol === "https:" && !u.username && !u.password && !u.port && endpoints[p].includes(u.hostname) && u.pathname.length > 1) return "link";
  } catch {}
  return "";
}
const googleChatScope = "https://www.googleapis.com/auth/chat.spaces.create";
const isG = (p) => p === "google" || p === "gmail";
function worksState(v) {
  const current = (v.userProfileStatuses || []).find((o) =>
    (!o.startTime || Date.parse(o.startTime) <= Date.now()) && (!o.endTime || Date.parse(o.endTime) > Date.now()));
  return current ? ({ BUSY: 5, AWAY: 7, LEAVE_OFFICE: 4, ABSENCE: 7 })[current.profileStatusId] ?? 9 : 9;
}

export class Office {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.seen = new Map();
    this.rates = new Map();
    this.sources = new Map();
    this.chatTokens = new Map();
    this.lastCleanup = 0;
    // OAuth設定 (Worker secret から。元 config.json 相当)
    const cfg = {};
    for (const p of Object.keys(providers)) {
      const id = env["OAUTH_" + p.toUpperCase() + "_ID"];
      const secret = env["OAUTH_" + p.toUpperCase() + "_SECRET"];
      if (id && secret) cfg[p] = { id, secret };
    }
    cfg.gmail ??= cfg.google;
    cfg.personal ??= cfg.microsoft;
    this.cfg = cfg;
    this.enabled = Object.keys(providers).filter((p) => cfg[p]?.id && cfg[p]?.secret);
    ctx.blockConcurrencyWhile(async () => this.init());
  }

  one(q, ...a) { return this.sql.exec(q, ...a).toArray()[0]; }
  all(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
  run(q, ...a) { this.sql.exec(q, ...a); }

  init() {
    // DO SQLite の exec は1文ずつ実行する
    for (const q of [
      `CREATE TABLE IF NOT EXISTS group_chat(id INTEGER PRIMARY KEY,g INTEGER,src INTEGER,body TEXT,t INTEGER,edited INTEGER DEFAULT 0,deleted INTEGER DEFAULT 0);`,
      `CREATE INDEX IF NOT EXISTS group_idx ON group_chat(g,id);`,
      `CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY,body TEXT);`,
      `CREATE TABLE IF NOT EXISTS auth(id INTEGER PRIMARY KEY,email TEXT UNIQUE,salt TEXT,hash TEXT);`,
      `CREATE TABLE IF NOT EXISTS links(id INTEGER,provider TEXT,sub TEXT,UNIQUE(provider,sub),UNIQUE(id,provider));`,
      `CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY,src INTEGER,dst INTEGER,kind TEXT,body TEXT,t INTEGER,edited INTEGER DEFAULT 0,deleted INTEGER DEFAULT 0);`,
      `CREATE INDEX IF NOT EXISTS inbox ON messages(dst,id);`,
      `CREATE TABLE IF NOT EXISTS office_roles(
     uid INTEGER PRIMARY KEY REFERENCES auth(id), role TEXT NOT NULL CHECK(role IN ('master','admin'))
    );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS one_office_master ON office_roles(role) WHERE role='master';`,
      `CREATE TABLE IF NOT EXISTS role_changes(
     id INTEGER PRIMARY KEY,actor INTEGER NOT NULL,target INTEGER NOT NULL,role TEXT NOT NULL,at INTEGER NOT NULL
    );`,
      `CREATE TABLE IF NOT EXISTS sessions(sid TEXT PRIMARY KEY,uid INTEGER,exp INTEGER);`,
      `CREATE TABLE IF NOT EXISTS invites(code TEXT PRIMARY KEY,issuer INTEGER,g INTEGER,exp INTEGER);`,
      `CREATE TABLE IF NOT EXISTS oauth_states(state TEXT PRIMARY KEY,body TEXT,exp INTEGER);`,
    ]) this.sql.exec(q);
    // 編集・削除列を既存DBにも追加 (編集済み/削除済みを表示するため)
    for (const table of ["messages", "group_chat"]) {
      const cols = this.all(`PRAGMA table_info(${table})`).map((r) => r.name);
      for (const col of ["edited", "deleted"])
        if (!cols.includes(col))
          this.run(`ALTER TABLE ${table} ADD COLUMN ${col} INTEGER DEFAULT 0`);
    }
    this.seedMaster();
    this.data = JSON.parse(this.one("SELECT body FROM state WHERE id=1")?.body || "null") ||
      { names: ["営業チーム", "開発チーム"], themes: [0, 1], sizes: [1, 1], posts: [], people: [] };
    if (!Array.isArray(this.data.sizes))
      this.data.sizes = this.data.names.map(() => 1);
  }
  seedMaster() {
    this.run("INSERT OR IGNORE INTO office_roles(uid,role) SELECT id,'master' FROM auth WHERE id=0 AND NOT EXISTS(SELECT 1 FROM office_roles WHERE role='master')");
  }
  persist() { this.run("INSERT OR REPLACE INTO state VALUES(1,?)", JSON.stringify(this.data)); }
  roleOf(id) { return this.one("SELECT role FROM office_roles WHERE uid=?", id)?.role || "member"; }
  capacity(g) { return this.data.sizes?.[g] === 4 ? 40 : 10; }

  changeRole(actor, b) {
    check(this.roleOf(actor) === "master", "マスターのみ変更できます");
    const id = num(b.target, this.data.people.length), old = this.roleOf(id);
    check(id !== actor && old !== "master" && this.one("SELECT id FROM auth WHERE id=?", id), "マスターの権限は変更できません");
    check(["admin", "member"].includes(b.role) && old !== b.role && old === b.previous, "権限が変更されています。最新の一覧で確認してください");
    this.ctx.storage.transactionSync(() => {
      if (b.role === "admin") this.run("INSERT INTO office_roles VALUES(?,'admin')", id);
      else this.run("DELETE FROM office_roles WHERE uid=? AND role='admin'", id);
      this.run("INSERT INTO role_changes(actor,target,role,at) VALUES(?,?,?,?)", actor, id, b.role, Date.now());
    });
    if (b.role === "member") this.run("DELETE FROM invites WHERE issuer=?", id);
  }

  throttle(k, limit, ms) {
    let r = this.rates.get(k);
    if (!r || r.exp < Date.now()) this.rates.set(k, (r = { exp: Date.now() + ms, n: 0 }));
    check(++r.n <= limit, "しばらく待って再試行してください");
  }

  async getJSON(url, t) {
    const r = await timeoutFetch(url, { headers: { Authorization: "Bearer " + t } }, 9000);
    if (!r.ok) fail("連携先の権限を確認してください");
    return r.json();
  }
  async refresh(s) {
    if (s.busy || s.exp < Date.now()) return;
    s.busy = true;
    try {
      const v = await this.getJSON(providers[s.p][4], s.token);
      if (s.p === "works") { s.auto = worksState(v); return; }
      s.auto = ({ ACTIVE: 0, IDLE: 7, AWAY: 7, DO_NOT_DISTURB: 5, Available: 0, Busy: 5, DoNotDisturb: 5, Away: 7, BeRightBack: 7, Offline: 8, InAMeeting: 2, InACall: 6, InAConferenceCall: 6, Presenting: 5 })[v.state || (["InAMeeting", "InACall", "InAConferenceCall", "Presenting"].includes(v.activity) ? v.activity : v.availability)] ?? 9;
    } catch { s.auto = 9; } finally { s.busy = false; }
  }
  async googleDM(id, email) {
    const a = this.chatTokens.get(id);
    if (!a || a.exp <= Date.now()) return "";
    const resp = await timeoutFetch("https://chat.googleapis.com/v1/spaces:setup", {
      method: "POST",
      headers: { Authorization: "Bearer " + a.token, "Content-Type": "application/json" },
      body: JSON.stringify({ space: { spaceType: "DIRECT_MESSAGE" }, memberships: [{ member: { name: "users/" + email, type: "HUMAN" } }] }),
    }, 8500);
    if (!resp.ok) return "";
    const v = await resp.json();
    return contactType("google", v.spaceUri) === "link" ? v.spaceUri : "";
  }

  cleanup(now) {
    if (now - this.lastCleanup < 60000) return;
    this.lastCleanup = now;
    this.run("DELETE FROM sessions WHERE exp<?", now);
    this.run("DELETE FROM invites WHERE exp<?", now);
    this.run("DELETE FROM oauth_states WHERE exp<?", now);
    for (const m of [this.rates, this.sources, this.chatTokens])
      for (const [k, v] of m) if (v.exp < now) m.delete(k);
    // 在席同期の定期refresh (元は60秒interval。ここではアクセス時に間引いて実行)
    for (const s of this.sources.values())
      if (s.exp > now && now - (s.last || 0) > 55000) {
        s.last = now;
        this.ctx.waitUntil(this.refresh(s).catch(() => {}));
      }
  }

  // 1人分の状態表示データ (ポーリング応答とWebSocketプッシュで共用)
  stateFor(uid) {
    const now = Date.now(), cur = this.data, me = cur.people[uid];
    const role = this.roleOf(uid), manager = role === "master" || role === "admin";
    const roles = new Map(this.all("SELECT * FROM office_roles").map((r) => [r.uid, r.role]));
    const onlineUids = new Set(
      this.ctx.getWebSockets().map((ws) => ws.deserializeAttachment()?.uid));
    const people = cur.people.map((y) => {
      const source = this.sources.get(y.id);
      const online = onlineUids.has(y.id) || now - this.seen.get(y.id) < 15000;
      return {
        ...y, role: roles.get(y.id) || "member", suggest: undefined,
        contacts: y.id === uid ? y.contacts : undefined,
        mode: y.day === day() ? y.mode : -1,
        auto: !online ? 8 : source?.auto ?? 0,
        fav: y.id === uid ? y.fav : [],
        ...(y.until && y.until <= now
          ? { note: "", until: 0, place: ["出張中", "外出中"].includes(y.place) ? "未設定" : y.place }
          : {}),
      };
    });
    const messages = this.all("SELECT * FROM messages WHERE src=? OR dst=? ORDER BY id DESC LIMIT 100", uid, uid).reverse();
    const groupMessages = this.all("SELECT id,src,body,t,edited,deleted FROM group_chat WHERE g=? ORDER BY id DESC LIMIT 100", me.g).reverse();
    return {
      uid, people, dmReady: this.chatTokens.get(uid)?.exp > now, suggest: me.suggest,
      groupMessages, names: cur.names, themes: cur.themes, sizes: cur.sizes || cur.names.map(() => 1),
      posts: cur.posts.filter((pp) => manager || pp.g < 0 || pp.g === me.g),
      rev: cur.rev || 0, messages,
      links: this.all("SELECT provider FROM links WHERE id=?", uid).map((y) => y.provider),
      source: this.sources.get(uid)?.p || "",
    };
  }

  // 接続中の全員へ最新状態をプッシュ (受信者ごとに内容が違うので個別生成)
  broadcast() {
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment(), uid = att?.uid;
      if (uid === undefined || !this.data.people[uid]) continue;
      if (att.exp && att.exp < Date.now()) { try { ws.close(1000, "session expired"); } catch {} continue; }
      try { ws.send(JSON.stringify({ type: "state", state: this.stateFor(uid) })); }
      catch { try { ws.close(); } catch {} }
    }
  }

  // 1分ごとの定期処理: 在席同期refresh・期限切れ掃除・時刻経過による表示変化の反映
  async alarm() {
    this.cleanup(Date.now());
    this.broadcast();
    if (this.ctx.getWebSockets().length)
      await this.ctx.storage.setAlarm(Date.now() + 60000);
  }
  async ensureAlarm() {
    if (!(await this.ctx.storage.getAlarm()))
      await this.ctx.storage.setAlarm(Date.now() + 60000);
  }
  webSocketMessage(ws, message) {
    const uid = ws.deserializeAttachment()?.uid;
    if (uid !== undefined) this.seen.set(uid, Date.now());
    if (message === "ping") { try { ws.send(JSON.stringify({ type: "pong" })); } catch {} }
  }
  webSocketClose(ws) {
    const uid = ws.deserializeAttachment()?.uid;
    if (uid !== undefined) this.seen.set(uid, Date.now());
    // 15秒の猶予後にオフライン表示へ切り替える (再接続のちらつき防止)
    this.ctx.storage.setAlarm(Date.now() + 16000).catch(() => {});
  }
  webSocketError(ws) { this.webSocketClose(ws); }

  async fetch(request) {
    const url = new URL(request.url);
    const origin = url.origin, path = url.pathname, now = Date.now();
    const headers = new Headers({
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    });
    const json = (obj, status = 200) => {
      headers.set("Content-Type", "application/json; charset=utf-8");
      return new Response(JSON.stringify(obj), { status, headers });
    };
    const redirect = (to) => { headers.set("Location", to); return new Response(null, { status: 303, headers }); };
    const cookies = {};
    for (const part of (request.headers.get("cookie") || "").split("; ")) {
      const i = part.indexOf("=");
      if (i > 0) cookies[part.slice(0, i)] = part.slice(i + 1);
    }
    const sid = cookies.dotSession;
    const sess = sid ? this.one("SELECT uid,exp FROM sessions WHERE sid=?", sid) : null;
    const uid = sess && sess.exp > now ? sess.uid : null;
    const x = uid === null ? undefined : this.data.people[uid];
    const login = (id) => {
      const k = token();
      if (sid) this.run("DELETE FROM sessions WHERE sid=?", sid);
      this.run("INSERT INTO sessions VALUES(?,?,?)", k, id, Date.now() + 86400000);
      headers.append("Set-Cookie", cookie("dotSession", k, 86400));
      this.seen.set(id, Date.now());
    };
    this.cleanup(now);

    try {
      if (path === "/ws") {
        if (request.headers.get("upgrade") !== "websocket")
          return new Response("expected websocket", { status: 426, headers });
        if (!x) return json({ error: "ログインしてください" }, 401);
        if (this.ctx.upgrade) return this.ctx.upgrade(uid, sess.exp);
        const pair = new WebSocketPair();
        this.ctx.acceptWebSocket(pair[1]);
        pair[1].serializeAttachment({ uid, exp: sess.exp });
        this.seen.set(uid, now);
        await this.ensureAlarm();
        this.broadcast(); // 本人の初期状態 + 他の人へのオンライン通知を兼ねる
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      if (path.startsWith("/callback/")) {
        const state = url.searchParams.get("state");
        const row = state ? this.one("SELECT body,exp FROM oauth_states WHERE state=?", state) : null;
        if (state) this.run("DELETE FROM oauth_states WHERE state=?", state);
        const a = row && row.exp > now ? JSON.parse(row.body) : null;
        check(a && cookies.dotFlow === state && path === "/callback/" + a.p && a.uid === uid, "認証期限切れ");
        const p = a.p, [, endpoint, info] = providers[p];
        const r = await timeoutFetch(endpoint, {
          method: "POST",
          body: new URLSearchParams({
            client_id: this.cfg[p].id, client_secret: this.cfg[p].secret,
            code: url.searchParams.get("code") || "", grant_type: "authorization_code",
            redirect_uri: origin + path, ...(p === "works" ? {} : { code_verifier: a.verifier }),
          }),
        }, 12000);
        check(r.ok, "認証できませんでした");
        const t = await r.json(), user = await this.getJSON(info, t.access_token);
        user.sub = user.sub || user.userId;
        check(typeof user.sub === "string" && user.sub.length);
        let id = this.one("SELECT id FROM links WHERE provider=? AND sub=?", p, user.sub)?.id;
        if (x) {
          if (a.dm || a.sync) {
            const previous = this.one("SELECT sub FROM links WHERE id=? AND provider=?", uid, p);
            check(!previous || previous.sub === user.sub, "先に連携済みの本人アカウントを選択してください");
          }
          check(id === undefined || id === uid, "別の社員に登録済みです");
          this.run("INSERT OR REPLACE INTO links VALUES(?,?,?)", uid, p, user.sub);
          id = uid;
        }
        check(id !== undefined, "未登録です。先に招待で参加し、本人設定から連携してください。");
        const owner = this.data.people[id];
        if (this.sources.get(id)?.p === p && (!a.dm || id !== uid)) this.sources.delete(id);
        if (this.chatTokens.get(id)?.p === p && (!a.sync || id !== uid)) this.chatTokens.delete(id);
        if (x) {
          let hint = user.email || "";
          if (p === "works") {
            const link = await this.getJSON("https://www.worksapis.com/v1.0/users/me/link-url", t.access_token).catch(() => null);
            hint = link?.linkUrl || "";
          }
          owner.suggest ??= {};
          owner.suggest[p] = contactType(p, hint) ? hint : "";
          this.persist();
        }
        login(id);
        if (a.dm) this.chatTokens.set(id, { p, token: t.access_token, exp: Date.now() + Number(t.expires_in || 3600) * 1000 });
        if (a.sync) {
          owner.mode = -1; this.persist();
          const s = { p, token: t.access_token, auto: 9, exp: Date.now() + Number(t.expires_in || 3600) * 1000, last: Date.now() };
          this.sources.set(id, s);
          await this.refresh(s);
        }
        this.broadcast();
        return redirect("/");
      }

      if (path !== "/api") return new Response(null, { status: 404, headers });
      check(request.method === "POST" && request.headers.get("origin") === origin &&
        (request.headers.get("content-type") || "").startsWith("application/json"));
      const text = await request.text();
      check(text.length < 100000);
      const b = JSON.parse(text), op = b.op;
      const data = this.data;

      if (op === "init")
        return json({ first: !data.people.length, local: false, enabled: this.enabled, uid, role: this.roleOf(uid) });

      if (op === "oauth") {
        const p = b.provider;
        check(this.enabled.includes(p));
        const state = token(), verifier = token();
        const sync = !!(x && b.sync && p !== "personal" && providers[p][4]);
        const dm = !!(x && b.dm && isG(p));
        this.run("INSERT INTO oauth_states VALUES(?,?,?)", state,
          JSON.stringify({ uid, p, verifier, sync, dm }), now + 300000);
        headers.append("Set-Cookie", cookie("dotFlow", state, 300));
        return json({ url: providers[p][0] + "?" + new URLSearchParams({
          client_id: this.cfg[p].id, redirect_uri: origin + "/callback/" + p,
          response_type: "code",
          scope: p === "works" ? "user.read" : p === "line" ? "profile"
            : "openid profile email" + (sync ? " " + providers[p][3] : "") + (dm ? " " + googleChatScope : ""),
          state,
          ...(p === "works" ? {} : { code_challenge: await digest(verifier), code_challenge_method: "S256" }),
          ...(["line", "works"].includes(p) ? {} : { prompt: "select_account" }),
        }) });
      }

      if (op === "login" || op === "register") {
        this.throttle(request.headers.get("cf-connecting-ip") || "unknown", 20, 60000);
        const email = str(b.email, 160).toLowerCase(), pw = str(b.password, 150);
        const u = this.one("SELECT * FROM auth WHERE email=?", email);
        if (op === "login") {
          const h = await hashPw(pw, u?.salt || "none");
          check(u && timingSafeEqual(h, u.hash), "メールアドレスまたはパスワードが違います");
          login(u.id);
        } else {
          const name = str(b.name, 120);
          check(name && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && pw.length >= 10 && !u,
            "氏名、メールの形式・重複、パスワード（10文字以上）を確認してください");
          const code = typeof b.code === "string" ? b.code.trim() : "";
          const codeOk = timingSafeEqual(await sha256hex(code), SETUP_HASH);
          if (!data.people.length)
            check(codeOk, "セットアップコードを確認してください");
          const salt = token(), hash = await hashPw(pw, salt);
          // await の間に状態が変わりうるので、ここから先は同期的に確定させる
          const id = data.people.length;
          let invite = null;
          if (id === 0) {
            check(codeOk, "セットアップコードを確認してください");
          } else {
            invite = code ? this.one("SELECT * FROM invites WHERE code=?", code) : null;
            check(invite && invite.exp > Date.now(), "有効な招待コードが必要です");
          }
          check(!this.one("SELECT id FROM auth WHERE email=?", email),
            "氏名、メールの形式・重複、パスワード（10文字以上）を確認してください");
          const g = invite?.g || 0;
          let seat = 0;
          while (data.people.some((y) => y.g === g && y.seat === seat)) seat++;
          check(seat < this.capacity(g), "満席です");
          this.run("INSERT INTO auth VALUES(?,?,?,?)", id, email, salt, hash);
          data.people.push({ id, g, seat, name, hair: id % 3, tint: id % 6, shirt: id % 6, glasses: false, mode: -1, place: "未設定", pref: "通常", note: "", fav: [] });
          this.persist();
          if (id === 0) this.seedMaster();
          if (invite) this.run("DELETE FROM invites WHERE code=?", code);
          login(id);
        }
        this.broadcast();
        return json({ ok: true });
      }

      if (!x) return json({ error: "ログインしてください" }, 401);
      this.seen.set(uid, now);
      const role = this.roleOf(uid), manager = role === "master" || role === "admin";

      if (op === "roleDirectory") {
        check(role === "master", "マスターのみアクセスできます");
        const users = this.all(`SELECT a.id,a.email,coalesce(r.role,'member') AS role FROM auth a
          LEFT JOIN office_roles r ON a.id=r.uid
          ORDER BY CASE r.role WHEN 'master' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,a.id`)
          .map((u) => ({ ...u, name: data.people[u.id].name, g: data.people[u.id].g }));
        return json({ users, history: this.all("SELECT * FROM role_changes ORDER BY id DESC LIMIT 50") });
      }
      if (op === "roleChange") { this.changeRole(uid, b); this.broadcast(); return json({ ok: true }); }
      if (op === "deleteUser") {
        check(manager, "管理者のみ操作できます");
        const target = num(b.target, data.people.length);
        check(target !== uid && this.roleOf(target) !== "master" && !data.people[target].deleted,
          "マスターと自分は削除できません");
        // ログイン情報・権限・連携・セッション・発行した招待を消す
        this.run("DELETE FROM auth WHERE id=?", target);
        this.run("DELETE FROM office_roles WHERE uid=?", target);
        this.run("DELETE FROM links WHERE id=?", target);
        this.run("DELETE FROM sessions WHERE uid=?", target);
        this.run("DELETE FROM invites WHERE issuer=?", target);
        this.sources.delete(target); this.seen.delete(target); this.chatTokens.delete(target);
        for (const ws of this.ctx.getWebSockets())
          if (ws.deserializeAttachment()?.uid === target) { try { ws.close(1000, "deleted"); } catch {} }
        // 過去メッセージの参照を壊さないため、プロフィールは匿名の跡だけ残して席を空ける
        Object.assign(data.people[target], {
          deleted: true, name: "（削除済み）", nick: "", note: "", contacts: {},
          fav: [], spot: "", mode: 4, place: "未設定", pref: "通常",
          suggest: undefined, seat: -1 - target,
        });
        data.rev = (data.rev || 0) + 1;
        this.persist();
        this.broadcast();
        return json({ ok: true });
      }
      if (op === "logout") {
        this.chatTokens.delete(uid);
        if (sid) this.run("DELETE FROM sessions WHERE sid=?", sid);
        this.sources.delete(uid);
        this.seen.delete(uid);
        headers.append("Set-Cookie", cookie("dotSession", "", 0));
        for (const ws of this.ctx.getWebSockets())
          if (ws.deserializeAttachment()?.uid === uid) { try { ws.close(1000, "logout"); } catch {} }
        this.broadcast();
        return json({});
      }
      if (op === "unlink") {
        check(this.enabled.includes(b.provider));
        this.run("DELETE FROM links WHERE id=? AND provider=?", uid, b.provider);
        if (this.sources.get(uid)?.p === b.provider) this.sources.delete(uid);
        if (this.chatTokens.get(uid)?.p === b.provider) this.chatTokens.delete(uid);
        if (x.suggest) { delete x.suggest[b.provider]; this.persist(); }
      }
      if (op === "contacts") {
        const p = b.channel;
        check(!p || Object.hasOwn(platforms, p));
        const contacts = {};
        for (const k of Object.keys(platforms)) {
          const value = str(b.values[k] || "", 512);
          if (value) { check(contactType(k, value), "連絡先の形式を確認してください"); contacts[k] = value; }
        }
        check(!p || contacts[p], "優先チャットの連絡先が必要です");
        x.contacts = contacts; x.channel = p; this.persist();
      }
      if (op === "route") {
        const y = data.people[num(b.to, data.people.length)], p = y.channel;
        const value = y.contacts?.[p], type = contactType(p, value);
        check(y !== x && p === b.channel && type, "連絡先が変更されました。プロフィールを開き直してください");
        if (type === "link") return json({ url: value });
        if (p === "microsoft") return json({ url: "https://teams.microsoft.com/l/chat/0/0?users=" + encodeURIComponent(value) });
        if (isG(p) && b.create) {
          this.throttle("dm" + uid, 15, 60000);
          const url2 = await this.googleDM(uid, value).catch(() => "");
          if (url2) return json({ url: url2 });
        }
        return json({ email: value, url: isG(p) ? "https://chat.google.com/" : "https://teams.live.com/" });
      }
      if (op === "stop") this.sources.delete(uid);
      if (op === "invite") {
        check(manager, "管理者のみ招待できます");
        const code = token().slice(0, 16);
        this.run("INSERT INTO invites VALUES(?,?,?,?)", code, uid, num(b.g, data.names.length), now + 86400000);
        return json({ code });
      }
      if (op === "seat") {
        const seat = num(b.seat, this.capacity(x.g));
        check(x.g === b.group && !data.people.some((y) => y.g === x.g && y.seat === seat),
          "選択した席は使用中です。別の席を選んでください");
        x.seat = seat; data.rev = (data.rev || 0) + 1; this.persist();
      }
      if (op === "profile") {
        const z = b.value;
        check([-1, 0, 1, 2, 3, 4, 5, 6, 7].includes(z.mode) && Array.isArray(z.fav) && z.fav.every((i) => data.people[i]));
        const until = Number(z.until || 0);
        check(!until || (until > now && until <= now + 365 * 86400000));
        Object.assign(x, {
          allowWatch: z.allowWatch === true, hair: num(z.hair, 24), tint: num(z.tint, 26),
          shirt: num(z.shirt, 26), glasses: num(+z.glasses, 23), beard: num(z.beard ?? 0, 22),
          head: num(z.head ?? 0, 22), face: num(z.face ?? 0, 22), skin: num(z.skin ?? 0, 21),
          nick: str(z.nick ?? "", 32), place: str(z.place, 15), pref: str(z.pref, 12),
          mode: z.mode, day: day(), note: str(z.note, 60), until, fav: [...new Set(z.fav)],
          spot: /^((g[0-9]+:)?(m[0-9]|r[0-3])|s:(cafeteria|rooftop|server))$/.test(z.spot || "") ? z.spot : "",
        });
        this.persist();
      }
      if (op === "manage") {
        check(manager, "管理者のみ操作できます");
        let { names, themes, sizes, posts, people } = b.value;
        check(b.rev === (data.rev || 0) && people.length === data.people.length,
          "他の変更があります。再読み込みしてください");
        check(names.length >= data.names.length && names.length <= 100 &&
          names.length === themes.length && posts.length <= 60);
        if (!Array.isArray(sizes)) sizes = names.map((_, i) => data.sizes?.[i] || 1);
        check(sizes.length === names.length && sizes.every((v) => v === 1 || v === 4));
        names = names.map((n) => { const s = str(n, 20); check(s && !/[<>&"']/.test(s)); return s; });
        const used = new Set();
        const users = data.people.map((u, i) => {
          const v = people[i];
          if (u.deleted) return u;
          const g = num(v.g, names.length), seat = num(v.seat, sizes[g] === 4 ? 40 : 10), n = str(v.name, 120);
          check(role === "master" || u.name === n || this.roleOf(i) !== "master",
            "マスターの氏名は本人だけが変更できます");
          check(n && !used.has(g * 100 + seat));
          used.add(g * 100 + seat);
          return { ...u, name: n, g, seat };
        });
        this.data = {
          names, themes: themes.map((t) => num(t, 2)), sizes,
          posts: posts.map((v) => ({ title: str(v.title, 60), body: str(v.body, 350), g: v.g === -1 ? -1 : num(v.g, names.length) })),
          people: users, rev: b.rev + 1,
        };
        this.persist();
      }
      if (op === "focus") {
        const n = num(b.minutes, 181);
        x.focusEnd = n ? now + 60000 * n : 0;
        this.persist();
      }
      if (op === "group") {
        check(b.group === x.g, "所属グループが変わりました。開き直してください");
        const text2 = str(b.text, 500);
        check(text2);
        this.throttle("group" + uid, 40, 60000);
        this.run("INSERT INTO group_chat(g,src,body,t) VALUES(?,?,?,?)", x.g, uid, text2, now);
        this.run("DELETE FROM group_chat WHERE g=? AND id NOT IN (SELECT id FROM group_chat WHERE g=? ORDER BY id DESC LIMIT 100)", x.g, x.g);
      }
      if (op === "send") {
        const y = data.people[b.to], msg = str(b.text, 500);
        check(y && y !== x && msg && ["chat", "note", "poke", "wave", "reply"].includes(b.kind));
        this.throttle("msg" + uid, 40, 60000);
        if (["poke", "wave"].includes(b.kind)) {
          check(!(y.focusEnd > now) && now - this.seen.get(y.id) < 15000 && y.pref !== "集中中" &&
            y.place !== "休暇" && ![2, 4, 6, 8, 9].includes(y.mode < 0 ? this.sources.get(y.id)?.auto : y.mode),
            "現在は声かけできません");
          if (b.kind === "poke") this.throttle("poke" + uid + ":" + y.id, 1, 300000);
        }
        this.run("INSERT INTO messages(src,dst,kind,body,t) VALUES(?,?,?,?,?)", uid, y.id, b.kind, msg, now);
      }

      if (["editMessage", "deleteMessage", "editGroup", "deleteGroup"].includes(op)) {
        const table = op.endsWith("Group") ? "group_chat" : "messages";
        check(Number.isInteger(b.id) && b.id > 0);
        const m = this.one(`SELECT src,deleted FROM ${table} WHERE id=?`, b.id);
        check(m && m.src === uid && !m.deleted, "自分のメッセージだけ編集・削除できます");
        this.throttle("edit" + uid, 40, 60000);
        if (op.startsWith("edit")) {
          const text2 = str(b.text, 500);
          check(text2);
          this.run(`UPDATE ${table} SET body=?,edited=? WHERE id=?`, text2, now, b.id);
        } else {
          // 本文は消し、削除された跡だけ残す
          this.run(`UPDATE ${table} SET body='',deleted=1 WHERE id=?`, b.id);
        }
      }
      if (op !== "state") this.broadcast();
      return json(this.stateFor(uid));
    } catch (e) {
      return json({ error: /^[ぁ-龥]/.test(e.message || "") ? e.message : "処理できませんでした。設定と入力を確認してください" }, 400);
    }
  }
}


// ---- 共有パスワードゲート (全ページ・API・画像の前段) ----
// パスワード自体は埋め込まず SHA-256 ハッシュのみ。クッキーは
// GATE_HASH を鍵にした HMAC 署名付き有効期限 (30日) で、改ざん・偽造不可。
const GATE_HASH = "__GATE_HASH__";
const gateAttempts = new Map(); // isolate内のみの簡易レート制限 (本命はパスワードの強さ)
async function gateSign(exp) {
  const key = await crypto.subtle.importKey("raw", enc.encode(GATE_HASH),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode("dot-office-gate:" + exp)));
}
async function gateOk(request) {
  const m = (request.headers.get("cookie") || "").match(/(?:^|; )dotGate=([^;]+)/);
  if (!m) return false;
  const [exp, sig] = m[1].split(".");
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  return timingSafeEqual(sig, await gateSign(exp));
}
function gatePage(error, base) {
  const html = `<!doctype html><html lang=ja><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1">
<title>ドットオフィス</title>
<style>body{margin:0;background:#f3f7fd;color:#142344;font:15px "Yu Gothic UI",Meiryo,sans-serif;
display:grid;place-items:center;min-height:100vh}
.card{background:white;border-radius:26px;box-shadow:0 18px 55px #27477b25;
padding:36px 40px;width:min(380px,90vw);box-sizing:border-box}
h1{font-size:22px;margin:0 0 8px}p{color:#5a6b8c;margin:0 0 20px}
label{display:block;margin-bottom:14px}input{width:100%;box-sizing:border-box;
padding:11px 13px;border:1px solid #c9d6ee;border-radius:12px;font-size:16px;margin-top:6px}
button{width:100%;padding:12px;border:0;border-radius:12px;background:#2787ff;color:white;
font-size:16px;cursor:pointer}.err{color:#d33;margin:0 0 14px}</style>
<body><form class=card method=post action=/gate>
<h1>🏙️ ドットオフィス</h1>
<p>このオフィスは招待制です。共有パスワードを入力してください。</p>
${error ? '<p class=err>パスワードが違います。</p>' : ""}
<label>共有パスワード<input type=password name=password required autofocus
autocomplete=current-password></label>
<button>入室する</button></form></body></html>`;
  return new Response(html, {
    status: 401,
    headers: { ...base, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}
async function handleGate(request, base) {
  if (request.method !== "POST") return gatePage(false, base);
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const now = Date.now();
  let r = gateAttempts.get(ip);
  if (!r || r.exp < now) gateAttempts.set(ip, (r = { exp: now + 60000, n: 0 }));
  if (++r.n > 10) return gatePage(true, base);
  const form = await request.formData().catch(() => null);
  const pw = String(form?.get("password") || "").trim();
  if (!timingSafeEqual(await sha256hex(pw), GATE_HASH)) return gatePage(true, base);
  const exp = now + 30 * 86400000;
  return new Response(null, {
    status: 303,
    headers: {
      ...base, Location: "/",
      "Set-Cookie": cookie("dotGate", exp + "." + (await gateSign(exp)), 30 * 86400),
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const base = { "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" };
    if (path === "/gate") return handleGate(request, base);
    if (!(await gateOk(request))) {
      if (path === "/api")
        return new Response(JSON.stringify({ error: "共有パスワードが必要です" }), {
          status: 401,
          headers: { ...base, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
        });
      return gatePage(false, base);
    }
    if (path === "/" || path === "/index.html")
      return new Response(ASSETS["index.html"], {
        headers: { ...base, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    if (path === "/app.js" || path === "/style.css")
      return new Response(ASSETS[path.slice(1)], {
        headers: {
          ...base,
          "Content-Type": path.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8",
          "Cache-Control": "no-cache",
        },
      });
    if (path === "/0.png" || path === "/1.png" || path === "/2.png" ||
        /^\/shared-(cafeteria|rooftop|server)\.png$/.test(path)) {
      const img = await env.IMAGES.get("virtualoffice-" + path.slice(1), "arrayBuffer");
      if (!img) return new Response("not found", { status: 404, headers: base });
      return new Response(img, {
        headers: { ...base, "Content-Type": "image/png", "Cache-Control": "public, max-age=300" },
      });
    }
    if (path === "/api" || path === "/ws" || path.startsWith("/callback/")) {
      const stub = env.OFFICE.get(env.OFFICE.idFromName("office"));
      return stub.fetch(request);
    }
    return new Response("not found", { status: 404, headers: base });
  },
};
