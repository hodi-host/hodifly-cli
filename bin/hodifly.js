#!/usr/bin/env node
/*
 * hodifly - deploy from git on cPanel, from your own machine.
 *
 * ONE FILE, ZERO DEPENDENCIES. Node 18+ (for global fetch). Install it with
 *   pnpm add -g hodifly     (or npm i -g hodifly)
 * or just download this file and run `node hodifly.js`.
 *
 * Every command is a call to the Hodifly UAPI module on your cPanel server
 * (https://HOST:2083/execute/Hodifly/...), authenticated with a cPanel API token that carries your
 * own privileges and nothing more. The command names follow the Vercel CLI, so what you already know
 * transfers: projects hold configuration, deployments are the immutable builds under them.
 *
 * Several servers at once is the normal case here, not an edge case: a hosting account lives on one
 * machine, and somebody with sites on three of them should not have to remember which. So `login`
 * stores a named PROFILE per account and records which domains and projects that account serves;
 * every later command finds the right server and credentials from the name you typed. See resolve().
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');

const VERSION = '1.5.0';
const PROG = 'hodifly';

// ---------------------------------------------------------------------------------------------
// configuration
//
// ~/.hodifly/config.json, mode 0600, one entry per cPanel account:
//
//   { "version": 1, "current": "main",
//     "profiles": { "main": { host, user, token, domains: [...], projects: [...], updated } } }
//
// `sites` is a CACHE of this account's projects and the domain each one publishes to, refreshed on
// login and by `hodifly refresh`. It is what lets a bare name resolve to the right server without a
// round trip to every account you own - and it means a DOMAIN works wherever a project name does,
// which is usually what someone reaches for first.
// ---------------------------------------------------------------------------------------------

const CONFIG_DIR = process.env.HODIFLY_CONFIG_DIR || path.join(os.homedir(), '.hodifly');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

function readConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
    const c = JSON.parse(raw);
    if (!c || typeof c !== 'object' || !c.profiles) return { version: 1, current: null, profiles: {} };
    return c;
  } catch {
    return { version: 1, current: null, profiles: {} };
  }
}

function writeConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  // Written 0600 and replaced atomically: the file holds API tokens, and a half-written one would
  // lock you out of every account at once.
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch { /* best effort on Windows */ }
}

// The environment always wins, so a one-off against another account needs no config at all.
function envProfile() {
  const { HODIFLY_HOST: host, HODIFLY_USER: user, HODIFLY_TOKEN: token } = process.env;
  return host && user && token ? { name: '(environment)', host, user, token } : null;
}

// ---------------------------------------------------------------------------------------------
// transport
// ---------------------------------------------------------------------------------------------

class ApiError extends Error {}

// `module` is Hodifly for everything but `db`, which drives cPanel's own Mysql / Postgresql modules
// with the same token.
async function call(profile, fn, args = {}, module = 'Hodifly') {
  const url = `https://${profile.host}:2083/execute/${module}/${fn}`;
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(args)) {
    // An EMPTY string is sent, not dropped: on `projects set` it is how a field is cleared
    // (--build-command "" means "no build"), which the server reads differently from an absent key.
    if (v !== undefined && v !== null) body.append(k, String(v));
  }

  // cPanel hosts usually carry a valid certificate for their hostname. When one does not, this is
  // the escape hatch - narrow and explicit, rather than silently trusting anything.
  if (process.env.HODIFLY_INSECURE === '1') process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `cpanel ${profile.user}:${profile.token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': `hodifly-cli/${VERSION}`,
      },
      body,
      signal: AbortSignal.timeout(180000),
    });
  } catch (e) {
    if (e && e.name === 'TimeoutError') throw new ApiError(`${profile.host} did not answer within 3 minutes.`);
    const hint = /certificate|self-signed|altname/i.test(String(e && e.message))
      ? ` The server's TLS certificate was rejected; if that is expected, re-run with HODIFLY_INSECURE=1.`
      : ` Check the host name, and that you can reach port 2083 from here.`;
    throw new ApiError(`could not reach https://${profile.host}:2083 -${hint}`);
  }

  // An unusable token gets an HTTP error and an HTML page; without this it would surface as a JSON
  // parse failure and send people looking in entirely the wrong place.
  if (res.status === 401 || res.status === 403) {
    throw new ApiError(`the server rejected your credentials for "${profile.user}" on ${profile.host}.\n` +
      `  The token may have been revoked. Create a new one in cPanel > Manage API Tokens, then run: ${PROG} login`);
  }
  if (res.status === 404) {
    throw new ApiError(module === 'Hodifly'
      ? `${profile.host} has no Hodifly API. Is Hodifly installed on that server?`
      : `${profile.host} does not offer ${module} on this account.`);
  }

  const text = await res.text();
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new ApiError(`${profile.host} did not return JSON (HTTP ${res.status}).`);
  }
  // /execute/ answers flat; the uapi CLI wraps the same thing in "result". Accept either.
  const r = doc.result || doc;
  if (!r.status) throw new ApiError((r.errors && r.errors[0]) || 'the request failed');
  return r.data;
}

// ---------------------------------------------------------------------------------------------
// profiles: which server and which credentials
// ---------------------------------------------------------------------------------------------

function profileList(cfg) {
  return Object.entries(cfg.profiles).map(([name, p]) => ({ name, ...p }));
}

// Work out which account a command is about, and what to call the project on it.
//
//   --profile / HODIFLY_PROFILE   an explicit choice always wins
//   HODIFLY_HOST/USER/TOKEN       an ad-hoc account, no config needed
//   the name you typed            matched against every account's cached projects AND domains
//   the current profile           when the name is not in any cache yet (a project created
//                                 elsewhere a minute ago is the common case)
//
// A name that matches two accounts is refused rather than guessed at: picking one at random would
// deploy to the wrong site, and that is not a mistake anybody catches quickly.
//
// Returns { profile, subject } - `subject` is the project name to send, which is NOT always what
// was typed: a domain is the thing people reach for first, so a domain carrying exactly one project
// is rewritten to that project's name before the call goes out.
function pick(cfg, opts, typed, { asProject = true } = {}) {
  const explicit = opts.profile || process.env.HODIFLY_PROFILE;
  if (explicit) {
    const p = cfg.profiles[explicit];
    if (!p) throw new ApiError(`no profile called "${explicit}". Run: ${PROG} profiles`);
    const prof = { name: explicit, ...p };
    return { profile: prof, subject: asProject ? rewrite(prof, typed) : typed };
  }

  const env = envProfile();
  if (env) return { profile: env, subject: typed };

  const all = profileList(cfg);
  if (all.length === 0) throw new ApiError(`not signed in yet. Run: ${PROG} login`);
  if (all.length === 1) return { profile: all[0], subject: asProject ? rewrite(all[0], typed) : typed };

  if (typed) {
    const needle = String(typed).toLowerCase();
    const hits = all.filter((p) => (p.sites || []).some(
      (s) => s.name.toLowerCase() === needle || (s.domain || '').toLowerCase() === needle));
    if (hits.length === 1) return { profile: hits[0], subject: asProject ? rewrite(hits[0], typed) : typed };
    if (hits.length > 1) {
      throw new ApiError(
        `"${typed}" exists on more than one of your accounts (${hits.map((h) => h.name).join(', ')}).\n` +
        `  Say which: ${PROG} <command> ${typed} --profile ${hits[0].name}`);
    }
  }

  const cur = cfg.current && cfg.profiles[cfg.current];
  if (cur) {
    const p = { name: cfg.current, ...cur };
    return { profile: p, subject: asProject ? rewrite(p, typed) : typed };
  }

  throw new ApiError(
    `you have several accounts and I cannot tell which this is for.\n` +
    `  Add --profile <name>, or set a default with: ${PROG} use <name>`);
}

// A domain instead of a project name: fine when that domain carries exactly one project. When it
// carries several, say so and name them rather than picking one.
function rewrite(profile, typed) {
  if (!typed) return typed;
  const needle = String(typed).toLowerCase();
  const sites = profile.sites || [];
  if (sites.some((s) => s.name.toLowerCase() === needle)) return typed;   // already a project name

  const onDomain = sites.filter((s) => (s.domain || '').toLowerCase() === needle);
  if (onDomain.length === 1) return onDomain[0].name;
  if (onDomain.length > 1) {
    const names = onDomain.map((s) => s.name);
    const shown = names.slice(0, 8).join(', ') + (names.length > 8 ? `, and ${names.length - 8} more` : '');
    throw new ApiError(
      `${typed} has ${names.length} projects on it: ${shown}.\n` +
      `  Name the one you mean, or run: ${PROG} projects`);
  }
  return typed;                       // an id, or something only the server can judge
}

// Refresh a profile's domain/project index. Best effort: a server that is down must not stop a
// login from being saved, it just leaves that account out of name resolution until the next run.
async function reindex(profile) {
  try {
    const projects = await call(profile, 'list_projects');
    profile.sites = projects
      .filter((p) => p.name)
      .map((p) => ({ name: p.name, domain: p.domain || '' }));
    delete profile.projects;                 // shape used before sites existed
    delete profile.domains;
    profile.updated = new Date().toISOString();
    return profile.sites.length;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// output
// ---------------------------------------------------------------------------------------------

const wantJson = () => process.argv.includes('--json');

function table(rows, headers) {
  if (!rows.length) return console.log('(none)');
  const all = [headers, ...rows];
  const w = headers.map((_, i) => Math.max(...all.map((r) => String(r[i] ?? '').length)));
  const line = (r) => r.map((c, i) => String(c ?? '').padEnd(w[i])).join('  ').trimEnd();
  console.log(line(headers));
  console.log(w.map((n) => '-'.repeat(n)).join('  '));
  for (const r of rows) console.log(line(r));
}

const when = (epoch) => (epoch ? new Date(epoch * 1000).toLocaleString() : '');

function show(view, data) {
  if (wantJson()) return console.log(JSON.stringify(data, null, 2));
  if (view === 'projects') {
    table((data || []).map((p) => [p.name, p.domain, p.branch, p.last_status, p.id]),
      ['NAME', 'DOMAIN', 'BRANCH', 'STATUS', 'ID']);
  } else if (view === 'deployments') {
    table((data || []).map((d) => [
      d.id, (d.sha || '').slice(0, 8), d.status, d.action || 'deploy', when(d.started),
      (d.message || '').split('\n')[0].slice(0, 48),
    ]), ['ID', 'COMMIT', 'STATUS', 'ACTION', 'STARTED', 'MESSAGE']);
  } else if (view === 'log') {
    process.stdout.write((data && data.log) || '(no output kept for this build)\n');
  } else {
    console.log(JSON.stringify(data, null, 2));
  }
}

// ---------------------------------------------------------------------------------------------
// prompts
// ---------------------------------------------------------------------------------------------

function ask(question, { silent = false } = {}) {
  return new Promise((resolve_) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (!silent) return rl.question(question, (a) => { rl.close(); resolve_(a.trim()); });

    // Keep the token off the screen. It is also never passed as an argument by default, so it does
    // not end up in shell history or in the process list.
    process.stdout.write(question);
    const onData = (ch) => {
      if (['\n', '\r', ''].includes(String(ch))) process.stdin.removeListener('data', onData);
    };
    process.stdin.on('data', onData);
    rl.output.write = () => {};
    rl.question('', (a) => {
      rl.close();
      process.stdout.write('\n');
      resolve_(a.trim());
    });
  });
}

// ---------------------------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------------------------

async function cmdLogin(args, opts) {
  const cfg = readConfig();

  const host = opts.host || await ask('cPanel server (e.g. server.example.com): ');
  const user = opts.user || await ask('cPanel username: ');
  // --token is accepted so the cPanel page can hand over a complete command, but the prompt is the
  // default on purpose: an argument is visible in `ps` and lands in shell history.
  const token = opts.token || await ask('API token (cPanel > Manage API Tokens): ', { silent: true });

  if (!host || !user || !token) throw new ApiError('nothing saved - server, username and token are all needed.');

  const name = opts.profile || user;
  const profile = { host, user, token };

  const n = await reindex(profile);
  if (n === null) {
    throw new ApiError(`saved nothing: could not use those credentials against ${host}.\n` +
      `  Check the username and token, then try again.`);
  }

  cfg.profiles[name] = profile;
  if (!cfg.current) cfg.current = name;
  writeConfig(cfg);

  console.log(`Signed in as ${user} on ${host}, saved as profile "${name}".`);
  console.log(`${n} project${n === 1 ? '' : 's'} found. Credentials are in ${CONFIG_FILE} (owner-only).`);
  if (Object.keys(cfg.profiles).length > 1) {
    console.log(`You now have ${Object.keys(cfg.profiles).length} accounts; project and domain names pick the right one automatically.`);
  }
}

function cmdLogout(args, opts) {
  const cfg = readConfig();
  const name = opts.profile || args[0] || cfg.current;
  if (!name || !cfg.profiles[name]) throw new ApiError(`no profile called "${name}". Run: ${PROG} profiles`);
  delete cfg.profiles[name];
  if (cfg.current === name) cfg.current = Object.keys(cfg.profiles)[0] || null;
  writeConfig(cfg);
  console.log(`Removed profile "${name}". The token still exists on the server: revoke it in cPanel > Manage API Tokens.`);
}

function cmdProfiles() {
  const cfg = readConfig();
  const all = profileList(cfg);
  if (!all.length) return console.log(`No accounts yet. Run: ${PROG} login`);
  table(all.map((p) => [
    p.name === cfg.current ? `* ${p.name}` : `  ${p.name}`,
    p.user, p.host, (p.sites || []).length, new Set((p.sites || []).map((s) => s.domain).filter(Boolean)).size,
  ]), ['PROFILE', 'USER', 'SERVER', 'PROJECTS', 'DOMAINS']);
}

function cmdUse(args) {
  const cfg = readConfig();
  const name = args[0];
  if (!name || !cfg.profiles[name]) throw new ApiError(`no profile called "${name}". Run: ${PROG} profiles`);
  cfg.current = name;
  writeConfig(cfg);
  console.log(`Default account is now "${name}".`);
}

async function cmdRefresh() {
  const cfg = readConfig();
  const all = profileList(cfg);
  if (!all.length) throw new ApiError(`no accounts yet. Run: ${PROG} login`);
  for (const p of all) {
    const n = await reindex(cfg.profiles[p.name]);
    console.log(n === null ? `${p.name}: unreachable, left as it was` : `${p.name}: ${n} project(s)`);
  }
  writeConfig(cfg);
}

async function cmdProjects(args, opts) {
  const cfg = readConfig();
  if (args[0] === 'add' || args[0] === 'create') return cmdCreate(args.slice(1), opts);
  if (args[0] === 'set' || args[0] === 'update' || args[0] === 'edit') return cmdSet(args.slice(1), opts);
  const { profile } = pick(cfg, opts, null);
  show('projects', await call(profile, 'list_projects'));
}

// The build settings, shared by `projects add` and `projects set`. Vercel's names where Vercel has
// one; the domain, the folder on the account and every secret are deliberately absent from `set`,
// because those belong to the installation rather than to the project's configuration.
const SETTINGS = ['branch', 'root_directory', 'build_command', 'output_directory', 'framework',
                  'runtime', 'mode', 'docroot', 'startup', 'previews', 'rebuild_every'];
const SET_ONLY = ['autodeploy', 'notify_success', 'notify_failed', 'notify_email', 'persist'];

async function cmdCreate(args, opts) {
  const cfg = readConfig();
  // A create says which domain it is for, and a domain belongs to exactly one account, so that is
  // the strongest hint available for picking the profile.
  if (!opts.domain || (!opts.repo && !opts.push)) {
    throw new ApiError(`--domain is required, with --repo O/R or --push.\n` +
      `  e.g. ${PROG} projects add --repo my-org/site --domain example.com\n` +
      `       ${PROG} projects add --push --domain example.com`);
  }
  const { profile } = pick(cfg, opts, opts.domain, { asProject: false });
  const send = {};
  for (const key of ['repo', 'domain', 'directory', 'name', ...SETTINGS]) {
    if (opts[key] !== undefined) send[key] = opts[key];
  }
  // --push: no repository. Hodifly creates an empty one on git.hodifly.app and the answer carries
  // its address and a push token, shown once.
  if (opts.push) { send.source = 'push'; delete send.repo; }
  const out = await call(profile, 'create_project', send);
  if (opts.push && !wantJson()) showPushHandover(out); else show('json', out);
  // The new project is not in the cached index yet, and the very next command is usually about it.
  await reindex(cfg.profiles[profile.name]);
  if (cfg.profiles[profile.name]) writeConfig(cfg);
}

// The one moment a push token is readable: print it with the two commands that use it.
function showPushHandover(out, project) {
  const name = project || out.name || out.id;
  console.log(`Project ${name} created. Nothing is built until you push.\n`);
  console.log(`  git remote add hodifly ${out.remote_url}`);
  console.log(`  git push hodifly ${out.branch || 'main'}\n`);
  console.log(`git asks for credentials: any username, and this push token as the password. It is`);
  console.log(`shown ONCE. Keep it in your credential helper, or make another one later with:`);
  console.log(`  ${PROG} token ${name}\n`);
  console.log(`  ${out.push_token}`);
}

// hodifly remote <project>: the address to push to, and the push tokens (never their values).
async function cmdRemote(args, opts) {
  const typed = need(args[0], `which project? ${PROG} remote <project>`);
  const cfg = readConfig();
  const { profile, subject: project } = pick(cfg, opts, typed);
  const out = await call(profile, 'list_push_tokens', { project });
  if (wantJson()) return show('json', out);
  console.log(`${out.remote_url}   (branch ${out.branch || 'main'})\n`);
  const live = (out.tokens || []).filter((t) => !t.revoked);
  if (!live.length) return console.log(`No push token yet: ${PROG} token ${typed}`);
  table(live.map((t) => [t.id, t.label || '', when(t.created), when(t.last_used)]), ['ID', 'LABEL', 'CREATED', 'LAST USED']);
}

// hodifly token <project> [--label L] | --revoke ID
async function cmdToken(args, opts) {
  const typed = need(args[0], `which project? ${PROG} token <project> [--label laptop] [--revoke ID]`);
  const cfg = readConfig();
  const { profile, subject: project } = pick(cfg, opts, typed);
  if (opts.revoke) {
    return show('json', await call(profile, 'revoke_push_token', { project, token_id: String(opts.revoke) }));
  }
  const out = await call(profile, 'create_push_token', { project, label: typeof opts.label === 'string' ? opts.label : '' });
  if (wantJson()) return show('json', out);
  warnSecretsOnTty();
  console.log(`New push token for ${typed} (shown once):\n\n  ${out.push_token}\n`);
  console.log(`  git remote add hodifly ${out.remote_url}`);
  console.log(`  git push hodifly ${out.branch || 'main'}`);
}

// Change settings on a project that already exists. A PATCH: only what you name is sent, and
// anything you leave out stays as it is. Nothing is built here - the new settings apply to the next
// deploy, so `hodifly deploy <project>` is the usual follow-up.
async function cmdSet(args, opts) {
  const typed = need(args[0],
    `which project? ${PROG} projects set <project> --startup dist/main.js`);
  const cfg = readConfig();
  const { profile, subject: project } = pick(cfg, opts, typed);

  const send = { project };
  for (const key of [...SETTINGS, ...SET_ONLY]) {
    if (opts[key] !== undefined) send[key] = opts[key];
  }
  if (Object.keys(send).length === 1) {
    throw new ApiError(`nothing to change. Name a setting, for example:\n` +
      `  ${PROG} projects set ${typed} --startup dist/main.js`);
  }

  const out = await call(profile, 'update_project', send);
  show('json', out);
  if (!wantJson()) console.log(`Saved. It applies to the next build: ${PROG} deploy ${typed}`);
}

async function cmdDeploy(args, opts) {
  const typed = need(args[0], `which project? ${PROG} deploy <project>`);
  const cfg = readConfig();
  const { profile, subject: project } = pick(cfg, opts, typed);
  await startDeployment(profile, project);
}

// One place that starts a build, so `env ... --deploy` behaves exactly like `hodifly deploy`.
async function startDeployment(profile, project) {
  show('json', await call(profile, 'create_deployment', { project }));
}

async function cmdLs(args, opts) {
  const typed = need(args[0], `which project? ${PROG} ls <project>`);
  const cfg = readConfig();
  const target = (opts.prod || opts.production) ? 'production' : undefined;
  const { profile, subject: project } = pick(cfg, opts, typed);
  show('deployments', await call(profile, 'list_deployments', { project, target }));
}

async function cmdRollback(args, opts) {
  const typed = need(args[0], `which project? ${PROG} rollback <project> <deployment>`);
  const deployment = need(args[1], `which deployment? run: ${PROG} ls ${typed} --prod`);
  const cfg = readConfig();
  const { profile, subject: project } = pick(cfg, opts, typed);
  show('json', await call(profile, 'rollback_deployment', { project, deployment }));
}

async function cmdLogs(args, opts) {
  const typed = need(args[0], `which project? ${PROG} logs <project> [deployment]`);
  const cfg = readConfig();
  const { profile, subject: project } = pick(cfg, opts, typed);
  show('log', await call(profile, 'get_deployment_logs', { project, deployment: args[1] }));
}

async function cmdRemove(args, opts) {
  const typed = need(args[0], `which project? ${PROG} remove <project>`);
  const cfg = readConfig();
  const { profile, subject: project } = pick(cfg, opts, typed);
  show('json', await call(profile, 'delete_project', { project }));
  await reindex(cfg.profiles[profile.name]);
  if (cfg.profiles[profile.name]) writeConfig(cfg);
}

// ---------------------------------------------------------------------------------------------
// env: the project's environment variables
//
// They live on the server, encrypted, and the engine writes them into shared/.env on EVERY deploy.
// So editing them here means editing the stored set and redeploying: shared/.env itself is never
// touched, because whatever is written there by hand is gone at the next build.
//
// Values travel in the POST body only (call() never builds a query string), so they stay out of
// the server's access logs. Error messages name keys and line numbers, never values.
// ---------------------------------------------------------------------------------------------

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BUILD_ONLY_MARK = '# build-only';

// Parse dotenv text into ordered maps. The rules match the server's import_env, so whatever `edit`
// accepts the server accepts too:
//   blank lines and # comments skipped, optional `export ` prefix, KEY=value;
//   'single quotes' are literal; "double quotes" understand \n, \" and \\ and may span lines;
//   unquoted values are trimmed, and a ` #` starts an inline comment.
// A `# build-only` comment line directly above a variable marks it build-only (used by `edit` and
// written by `export`; the server's import ignores it like any other comment).
// The last definition of a key wins. Throws on malformed input, naming the line, never a value.
function parseDotenv(text) {
  const vars = new Map();
  const buildOnly = new Set();
  const src = String(text).replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const lines = src.split('\n');
  let marked = false;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const raw = lines[i];
    const t = raw.trim();
    if (t === '') { marked = false; continue; }
    if (t.startsWith('#')) {
      marked = t.toLowerCase() === BUILD_ONLY_MARK;
      continue;
    }

    let rest = raw.replace(/^[ \t]+/, '');
    rest = rest.replace(/^export[ \t]+/, '');
    const m = /^([A-Za-z_][A-Za-z0-9_]*)[ \t]*=/.exec(rest);
    if (!m) throw new ApiError(`line ${lineNo}: expected KEY=value with a name made of letters, digits and _`);
    const key = m[1];
    rest = rest.slice(m[0].length).replace(/^[ \t]+/, '');

    let value;
    if (rest.startsWith('"')) {
      // Double quotes: walk character by character, possibly over several lines.
      let out = '';
      let j = 1;
      let buf = rest;
      let closed = false;
      for (;;) {
        if (j >= buf.length) {
          if (i + 1 >= lines.length) break;
          out += '\n';
          i++;
          buf = lines[i];
          j = 0;
          continue;
        }
        const c = buf[j];
        if (c === '\\' && j + 1 < buf.length) {
          const n = buf[j + 1];
          if (n === 'n') out += '\n';
          else if (n === '"') out += '"';
          else if (n === '\\') out += '\\';
          else out += '\\' + n;          // unknown escapes are kept as written
          j += 2;
          continue;
        }
        if (c === '"') { closed = true; j++; break; }
        out += c;
        j++;
      }
      if (!closed) throw new ApiError(`${key} (line ${lineNo}): the double quote is never closed`);
      const tail = buf.slice(j);
      if (tail.trim() !== '' && !tail.trim().startsWith('#')) {
        throw new ApiError(`${key} (line ${i + 1}): unexpected text after the closing quote`);
      }
      value = out;
    } else if (rest.startsWith("'")) {
      const end = rest.indexOf("'", 1);
      if (end < 0) throw new ApiError(`${key} (line ${lineNo}): the single quote is never closed on this line`);
      const tail = rest.slice(end + 1);
      if (tail.trim() !== '' && !tail.trim().startsWith('#')) {
        throw new ApiError(`${key} (line ${lineNo}): unexpected text after the closing quote`);
      }
      value = rest.slice(1, end);
    } else {
      const hash = rest.search(/[ \t]#/);
      value = (hash >= 0 ? rest.slice(0, hash) : rest).trim();
    }

    vars.set(key, value);
    if (marked) buildOnly.add(key); else buildOnly.delete(key);
    marked = false;
  }
  return { vars, buildOnly };
}

// Always double-quoted, escaping exactly what parseDotenv (and the server) unescape, so the output
// of `export` imports back unchanged.
function quoteDotenv(value) {
  return '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + '"';
}

function serializeDotenv(vars, buildOnly) {
  let out = '';
  for (const [k, v] of vars) {
    if (buildOnly.has(k)) out += BUILD_ONLY_MARK + '\n';
    out += `${k}=${quoteDotenv(v)}\n`;
  }
  return out;
}

// list_env answers an array; turn it into the same shape parseDotenv returns.
function envFromList(data) {
  const vars = new Map();
  const buildOnly = new Set();
  for (const v of (data && data.vars) || []) {
    vars.set(v.name, v.value === undefined || v.value === null ? '' : String(v.value));
    if (Number(v.build_only)) buildOnly.add(v.name);
  }
  return { vars, buildOnly };
}

// Which project an env command is about. Positionals mix keys, files and the project, so:
//   --project NAME   always wins
//   otherwise the positional the subcommand leaves over (see cmdEnv), and
//   with none, the account's only project, when it has exactly one.
function envTarget(cfg, opts, typed, example) {
  const name = typeof opts.project === 'string' ? opts.project : typed;
  if (name) {
    const { profile, subject } = pick(cfg, opts, name);
    return { profile, project: subject, typed: name };
  }
  const { profile } = pick(cfg, opts, null);
  const sites = profile.sites || [];
  if (sites.length === 1) return { profile, project: sites[0].name, typed: sites[0].name };
  throw new ApiError(`which project? ${example}`);
}

// A positional that is not a shell-valid name, or that is exactly a known project or domain, is the
// project; anything else is a key. --project removes any doubt.
function looksLikeProject(cfg, a) {
  if (!ENV_NAME.test(a)) return true;
  return profileList(cfg).some((p) => (p.sites || []).some((s) => s.name === a || s.domain === a));
}

function warnSecretsOnTty() {
  if (process.stdout.isTTY) {
    console.error(`${PROG}: warning: printing secret values to the terminal. Redirect to a file instead, e.g. > .env.prod`);
  }
}

async function confirm(question) {
  if (!process.stdin.isTTY) return false;
  const a = await ask(question);
  return /^y(es)?$/i.test(a);
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch (e) {
    throw new ApiError('could not read from standard input.');
  }
}

// What a write changed, by name only, then either the deploy or the hint to run one.
async function afterEnvWrite(out, profile, project, typed, opts) {
  if (wantJson()) console.log(JSON.stringify(out, null, 2));
  else {
    const o = out || {};
    const lines = [];
    for (const [label, list] of [['added', o.added], ['changed', o.changed], ['removed', o.removed]]) {
      if (list && list.length) lines.push(`  ${label.padEnd(8)} ${list.join(', ')}`);
    }
    if (lines.length) console.log(`${project}:\n${lines.join('\n')}`);
    else console.log(`${project}: nothing changed.`);
  }
  if (opts.deploy) {
    await startDeployment(profile, project);
  } else if (!wantJson()) {
    console.log(`Applied at the next deploy. Run: ${PROG} deploy ${typed}`);
  }
}

async function cmdEnv(args, opts) {
  const cfg = readConfig();
  const SUBS = ['list', 'ls', 'get', 'set', 'add', 'unset', 'rm', 'remove', 'import', 'export', 'edit', 'help'];
  const sub = SUBS.includes(args[0]) ? args.shift() : 'list';

  if (sub === 'help') return envUsage();

  if (sub === 'list' || sub === 'ls') {
    const { profile, project } = envTarget(cfg, opts, args[0], `${PROG} env <project>`);
    const reveal = !!opts.show;
    if (reveal) warnSecretsOnTty();
    const data = await call(profile, 'list_env', { project, reveal: reveal ? 1 : 0 });
    if (wantJson()) return console.log(JSON.stringify(data, null, 2));
    const vars = (data && data.vars) || [];
    const shown = (v) => {
      const s = v === undefined || v === null ? '' : String(v);
      return /[\x00-\x1f"]/.test(s) ? quoteDotenv(s).replace(/\r/g, '\\r').replace(/\t/g, '\\t') : s;
    };
    table(vars.map((v) => {
      const row = [v.name, Number(v.set) ? 'set' : 'empty', Number(v.build_only) ? 'build-only' : 'build + app'];
      if (reveal) row.push(shown(v.value));
      return row;
    }), reveal ? ['NAME', 'STATUS', 'SCOPE', 'VALUE'] : ['NAME', 'STATUS', 'SCOPE']);
    return;
  }

  if (sub === 'get') {
    const key = need(args[0], `which variable? ${PROG} env get KEY [project]`);
    if (!ENV_NAME.test(key)) throw new ApiError(`"${key}" is not a valid variable name.`);
    const { profile, project } = envTarget(cfg, opts, args[1], `${PROG} env get ${key} <project>`);
    const data = await call(profile, 'list_env', { project, reveal: 1 });
    const hit = ((data && data.vars) || []).find((v) => v.name === key);
    if (!hit) throw new ApiError(`${key} is not defined on ${project}.`);
    const value = hit.value === undefined || hit.value === null ? '' : String(hit.value);
    // Raw bytes when piped or captured; a newline only to keep an interactive prompt tidy.
    process.stdout.write(process.stdout.isTTY ? value + '\n' : value);
    return;
  }

  if (sub === 'set' || sub === 'add') {
    const pairs = [];
    let typed;
    for (const a of args) {
      const eq = a.indexOf('=');
      if (eq > 0) pairs.push([a.slice(0, eq), a.slice(eq + 1)]);
      else if (typed === undefined && typeof opts.project !== 'string') typed = a;
      else throw new ApiError(`unexpected argument "${a}". Variables are given as KEY=VALUE.`);
    }
    if (!pairs.length) throw new ApiError(`nothing to set. ${PROG} env set KEY=VALUE [KEY=VALUE...] [project]`);
    for (const [k] of pairs) {
      if (!ENV_NAME.test(k)) throw new ApiError(`"${k}" is not a valid variable name (letters, digits and _, not starting with a digit).`);
    }

    // KEY=- keeps a secret out of shell history: from a pipe, or typed without echo on a terminal.
    const fromStdin = pairs.filter(([, v]) => v === '-');
    if (fromStdin.length > 1 && !process.stdin.isTTY) {
      throw new ApiError('only one KEY=- can read from a pipe. Set the others separately.');
    }
    const { profile, project, typed: label } = envTarget(cfg, opts, typed, `${PROG} env set KEY=VALUE <project>`);
    const vars = Object.create(null);   // __proto__ is a valid variable name
    for (const [k, v] of pairs) {
      if (v !== '-') { vars[k] = v; continue; }
      if (process.stdin.isTTY) vars[k] = await ask(`Value for ${k}: `, { silent: true });
      else vars[k] = readStdin().replace(/\r?\n$/, '');
    }
    const send = { project, vars: JSON.stringify(vars) };
    if (opts.build_only) {
      const flags = Object.create(null);
      for (const [k] of pairs) flags[k] = true;
      send.build_only = JSON.stringify(flags);
    }
    return afterEnvWrite(await call(profile, 'set_env', send), profile, project, label, opts);
  }

  if (sub === 'unset' || sub === 'rm' || sub === 'remove') {
    const names = [];
    let typed;
    for (const a of args) {
      if (typed === undefined && typeof opts.project !== 'string' && looksLikeProject(cfg, a)) typed = a;
      else if (ENV_NAME.test(a)) names.push(a);
      else throw new ApiError(`"${a}" is not a valid variable name.`);
    }
    if (!names.length) throw new ApiError(`which variable? ${PROG} env unset KEY [KEY...] [project]`);
    const { profile, project, typed: label } = envTarget(cfg, opts, typed, `${PROG} env unset ${names.join(' ')} --project <project>`);
    const out = await call(profile, 'set_env', { project, unset: JSON.stringify(names) });
    return afterEnvWrite(out, profile, project, label, opts);
  }

  if (sub === 'import') {
    const file = need(args[0], `which file? ${PROG} env import .env [project] [--replace]`);
    const { profile, project, typed: label } = envTarget(cfg, opts, args[1], `${PROG} env import ${file} <project>`);
    let text;
    if (file === '-') text = readStdin();
    else {
      try { text = fs.readFileSync(file, 'utf8'); } catch { throw new ApiError(`cannot read ${file}.`); }
    }
    // Parsed here too, so a malformed file is refused before anything is sent, and so a replace can
    // say how many variables are about to become the whole set.
    const parsed = parseDotenv(text);
    if (opts.replace && !opts.yes) {
      if (!process.stdin.isTTY) throw new ApiError('--replace removes every variable not in the file. Add --yes to confirm when not on a terminal.');
      const ok = await confirm(`Replace ALL variables of ${project} with the ${parsed.vars.size} in ${file}? Any other is removed. [y/N] `);
      if (!ok) return console.log('Nothing sent.');
    }
    const out = await call(profile, 'import_env', { project, text, mode: opts.replace ? 'replace' : 'merge' });
    return afterEnvWrite(out, profile, project, label, opts);
  }

  if (sub === 'export') {
    const { profile, project } = envTarget(cfg, opts, args[0], `${PROG} env export <project> > .env`);
    warnSecretsOnTty();
    const data = await call(profile, 'list_env', { project, reveal: 1 });
    const { vars, buildOnly } = envFromList(data);
    process.stdout.write(serializeDotenv(vars, buildOnly));
    return;
  }

  if (sub === 'edit') return envEdit(cfg, args, opts);
}

function editorCommand() {
  return process.env.VISUAL || process.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi');
}

function runEditor(file) {
  const quoted = process.platform === 'win32' ? `"${file}"` : `'${file.replace(/'/g, `'\\''`)}'`;
  // Through the shell, because $EDITOR is often a command line of its own ("code --wait").
  const r = spawnSync(`${editorCommand()} ${quoted}`, { stdio: 'inherit', shell: true });
  if (r.error) throw new ApiError(`could not start the editor (${editorCommand()}). Set $EDITOR.`);
  if (r.status !== 0) throw new ApiError(`the editor exited with status ${r.status}; nothing sent.`);
}

// Compare two sets, by name. Values never appear in the result.
function envDiff(before, after) {
  const added = [];
  const changed = [];
  const removed = [];
  const flagged = [];
  for (const [k, v] of after.vars) {
    if (!before.vars.has(k)) added.push(k);
    else if (before.vars.get(k) !== v) changed.push(k);
    const was = before.vars.has(k) && before.buildOnly.has(k);
    const now = after.buildOnly.has(k);
    if (before.vars.has(k) && was !== now) flagged.push([k, now]);
  }
  for (const k of before.vars.keys()) if (!after.vars.has(k)) removed.push(k);
  return { added, changed, removed, flagged };
}

async function envEdit(cfg, args, opts) {
  const { profile, project, typed } = envTarget(cfg, opts, args[0], `${PROG} env edit <project>`);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new ApiError(`env edit needs a terminal. In a script, use: ${PROG} env set / env import`);
  }
  const before = envFromList(await call(profile, 'list_env', { project, reveal: 1 }));

  // A private directory (mkdtemp is 0700) holding a 0600 file: the values are in clear while the
  // editor is open, so nobody else on the machine may read them, and the finally removes both.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hodifly-env-'));
  const file = path.join(dir, `${String(project).replace(/[^A-Za-z0-9._-]/g, '_')}.env`);
  // A finally does not run when the process is killed, so a Ctrl-C or a closed terminal removes the
  // file too. While the editor runs these fire once it exits, which is when cleaning up is safe.
  const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } };
  const onSignal = (sig) => { cleanup(); process.exit(sig === 'SIGINT' ? 130 : 143); };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const sig of signals) process.once(sig, onSignal);
  try {
    const header =
      `# Environment variables of ${project}. Save and close the editor to review the changes.\n` +
      `# Delete a line to remove that variable. A "${BUILD_ONLY_MARK}" line directly above a\n` +
      `# variable keeps it out of the running app (visible to the build only).\n` +
      `# Values in double quotes understand \\n, \\" and \\\\. Changes apply at the next deploy.\n\n`;
    fs.writeFileSync(file, header + serializeDotenv(before.vars, before.buildOnly), { mode: 0o600, flag: 'wx' });
    try { fs.chmodSync(file, 0o600); } catch { /* best effort on Windows */ }

    let after;
    for (;;) {
      runEditor(file);
      try {
        after = parseDotenv(fs.readFileSync(file, 'utf8'));
        const bad = [...after.vars.keys()].find((k) => !ENV_NAME.test(k));
        if (bad) throw new ApiError(`"${bad}" is not a valid variable name.`);
        break;
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        console.error(`${PROG}: ${e.message}`);
        if (!(await confirm('Open the editor again? [y/N] '))) return console.log('Nothing sent.');
      }
    }

    const d = envDiff(before, after);
    if (!d.added.length && !d.changed.length && !d.removed.length && !d.flagged.length) {
      return console.log(`No change to ${project}. Nothing sent.`);
    }

    console.log(`Changes to ${project} (values not shown):`);
    for (const k of d.added) console.log(`  + ${k}${after.buildOnly.has(k) ? '  (build-only)' : ''}`);
    for (const k of d.changed) console.log(`  ~ ${k}  (value changed)`);
    for (const [k, now] of d.flagged) console.log(`  ~ ${k}  (${now ? 'now build-only' : 'no longer build-only'})`);
    for (const k of d.removed) console.log(`  - ${k}`);
    if (!opts.yes && !(await confirm('Apply? [y/N] '))) return console.log('Nothing sent.');

    const send = { project };
    const vars = Object.create(null);   // __proto__ is a valid variable name
    for (const k of [...d.added, ...d.changed]) vars[k] = after.vars.get(k);
    if (Object.keys(vars).length) send.vars = JSON.stringify(vars);
    if (d.removed.length) send.unset = JSON.stringify(d.removed);
    const flags = Object.create(null);
    for (const k of d.added) if (after.buildOnly.has(k)) flags[k] = true;
    for (const [k, now] of d.flagged) flags[k] = now;
    if (Object.keys(flags).length) send.build_only = JSON.stringify(flags);

    await afterEnvWrite(await call(profile, 'set_env', send), profile, project, typed, opts);
  } finally {
    cleanup();
    for (const sig of signals) process.removeListener(sig, onSignal);
  }
}

function envUsage() {
  console.log(`${PROG} env - the environment variables of a project

  ${PROG} env [project]                           names, set or empty, build-only marked (no values)
  ${PROG} env --show [project]                    the same, with the values
  ${PROG} env get KEY [project]                   the raw value only, for scripts
  ${PROG} env set KEY=VALUE [KEY=VALUE...] [project] [--build-only] [--deploy]
                                                  add or change; KEY=- reads that value from
                                                  standard input (keeps it out of shell history)
  ${PROG} env unset KEY [KEY...] [project] [--deploy]
  ${PROG} env import FILE [project] [--replace] [--deploy]
                                                  load a .env file (FILE - reads standard input);
                                                  merges, or --replace removes everything else
  ${PROG} env export [project] > .env.prod        dotenv on standard output, values double-quoted
  ${PROG} env edit [project] [--deploy]           open the variables in $VISUAL / $EDITOR, review
                                                  the changes, then apply them in one call

The variables are stored on the server, encrypted, and written into the app's .env on every
deploy, so a change applies at the next deploy (or right away with --deploy). Editing the .env
on the server by hand does not last: the next deploy rewrites it.

The project is the positional left over once keys and files are taken, or --project NAME. With a
single project on the account it can be omitted. A build-only variable is visible to the build
and kept out of the running app; in "edit" and "export" it carries a "${BUILD_ONLY_MARK}" line
directly above it.

--show, get and export print secret values: redirect them rather than leave them on screen.

Options:
  --project NAME   the project, when a positional could be read as a key
  --show           list values too
  --build-only     with set: mark these variables build-only
  --replace        with import: the file becomes the whole set
  --deploy         start a deployment once the change is saved
  --yes            skip the confirmation (edit, import --replace)
  --json           print the raw API response`);
}

// ---------------------------------------------------------------------------------------------
// databases
//
// `db create` does what anyone setting up an app needs in one go - database, user with a generated
// password, all privileges - through cPanel's own Mysql / Postgresql modules, with the same token.
// The rules match the Hodi MCP's create_database, so both name things the same way:
//   - the cPanel prefix (user_) is added when missing;
//   - with --project, the connection settings go straight into that project's environment
//     variables (DATABASE_URL and DB_*) and are never printed;
//   - without it, the .env lines go to stdout (so `>> .env` works) and the rest to stderr.
// Nothing here deletes: a database is removed in cPanel, where the consequences are visible.
// ---------------------------------------------------------------------------------------------

const DB_ENGINES = {
  mysql:      { module: 'Mysql',      port: 3306, scheme: 'mysql',      connection: 'mysql' },
  postgresql: { module: 'Postgresql', port: 5432, scheme: 'postgresql', connection: 'pgsql' },
};

function dbEngine(v) {
  const e = String(v || 'mysql').toLowerCase();
  const name = { mysql: 'mysql', mariadb: 'mysql', postgresql: 'postgresql', postgres: 'postgresql', pg: 'postgresql', pgsql: 'postgresql' }[e];
  if (!name) throw new ApiError(`--engine is mysql or postgresql, not "${v}".`);
  return name;
}

// 24 characters from an alphabet that needs no escaping in a URL, a shell or a .env file.
function dbPassword() {
  const { randomInt } = require('crypto');
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < 24; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}

function dbPrefixed(name, prefix) {
  const n = String(name || '').trim().toLowerCase();
  return !n || n.startsWith(prefix) ? n : prefix + n;
}

// The project, looked up BEFORE anything is created: a typo there must not leave an orphan
// database behind. Names are not unique on an account (several projects can deploy one repo), so a
// name carried by two projects is refused and the ids are shown.
async function dbProject(profile, subject) {
  const list = (await call(profile, 'list_projects')) || [];
  const hits = list.filter((p) => p.id === subject || p.name === subject);
  if (hits.length === 1) return hits[0];
  if (!hits.length) throw new ApiError(`no project "${subject}" on ${profile.name}. Run: ${PROG} projects`);
  throw new ApiError(`${hits.length} projects are called "${subject}". Give the id instead:\n` +
    hits.map((p) => `  ${p.id}  ${p.domain || ''}${p.base_dir && p.base_dir !== '.' ? ' (' + p.base_dir + ')' : ''}`).join('\n'));
}

async function cmdDb(args, opts) {
  const cfg = readConfig();
  const SUBS = ['list', 'ls', 'create', 'add', 'new', 'help'];
  const sub = SUBS.includes(args[0]) ? args.shift() : 'list';
  if (sub === 'help') return dbUsage();

  if (sub === 'list' || sub === 'ls') {
    const { profile } = pick(cfg, opts, null, { asProject: false });
    const out = {};
    const rows = [];
    for (const [engine, e] of Object.entries(DB_ENGINES)) {
      try {
        out[engine] = (await call(profile, 'list_databases', {}, e.module)) || [];
      } catch {
        out[engine] = null;               // engine not offered on this account
        continue;
      }
      for (const d of out[engine]) rows.push([d.database, engine, (d.users || []).join(', ') || '-']);
    }
    if (wantJson()) return console.log(JSON.stringify(out, null, 2));
    if (!rows.length) return console.log('No databases on this account.');
    return table(rows, ['DATABASE', 'ENGINE', 'USERS']);
  }

  // create
  const name = need(args[0], `which name? ${PROG} db create NAME [--engine postgresql] [--project P]`);
  const engine = dbEngine(opts.engine);
  const projectArg = typeof opts.project === 'string' ? opts.project : args[1];
  let profile;
  let project = null;
  if (projectArg) {
    const r = pick(cfg, opts, projectArg);
    profile = r.profile;
    project = await dbProject(profile, r.subject);
  } else {
    profile = pick(cfg, opts, null, { asProject: false }).profile;
  }

  const { db, user, password, env } = await createDatabase(profile, name, engine, opts.user);
  const e = DB_ENGINES[engine];

  if (project) {
    console.error(`Created ${engine} database ${db}, user ${user}, all privileges.`);
    const out = await call(profile, 'set_env', { project: project.id, vars: JSON.stringify(env) });
    return afterEnvWrite(out, profile, project.id, projectArg, opts);
  }

  if (wantJson()) {
    return console.log(JSON.stringify({ engine, host: 'localhost', port: e.port, database: db, user, password, env }, null, 2));
  }
  console.error(`Created ${engine} database ${db}, user ${user}, all privileges.`);
  console.error('The password is shown once, below. Keep it in your .env, not in your shell history.');
  process.stdout.write(Object.entries(env).map(([k, v]) => `${k}=${quoteDotenv(v)}`).join('\n') + '\n');
}

// Database + user with a generated password + all privileges. Shared by `db create` and `import`.
// Returns the names, the password and the env block (DATABASE_URL and DB_*); prints nothing.
async function createDatabase(profile, name, engine, userName) {
  const e = DB_ENGINES[engine];
  let restr = {};
  try { restr = (await call(profile, 'get_restrictions', {}, e.module)) || {}; } catch (err) {
    throw new ApiError(`${engine} is not available on ${profile.name}: ${err.message}`);
  }
  const prefix = restr.prefix || `${profile.user}_`;
  const db = dbPrefixed(name, prefix);
  const user = dbPrefixed(typeof userName === 'string' ? userName : name, prefix);
  const maxDb = Number(restr.max_database_name_length) || 64;
  const maxUser = Number(restr.max_username_length) || (engine === 'mysql' ? 47 : 63);
  if (!/^[a-z0-9_]+$/.test(db) || db.length > maxDb) {
    throw new ApiError(`"${db}" is not a valid database name: lower-case letters, digits and _, ${maxDb} characters at most with the prefix.`);
  }
  if (!/^[a-z0-9_]+$/.test(user) || user.length > maxUser) {
    throw new ApiError(`"${user}" is not a valid user name: lower-case letters, digits and _, ${maxUser} characters at most with the prefix.`);
  }

  const password = dbPassword();
  await call(profile, 'create_database', { name: db }, e.module);
  const done = ['database'];
  try {
    await call(profile, 'create_user', { name: user, password }, e.module);
    done.push('user');
    if (engine === 'mysql') {
      await call(profile, 'set_privileges_on_database', { user, database: db, privileges: 'ALL PRIVILEGES' }, e.module);
    } else {
      await call(profile, 'grant_all_privileges', { user, database: db }, e.module);
    }
    done.push('privileges');
  } catch (err) {
    // Say what exists rather than deleting it: the next step can be finished in cPanel.
    throw new ApiError(`stopped after creating: ${done.join(', ')} (${db}). Finish in cPanel. ${err.message}`);
  }

  const url = `${e.scheme}://${encodeURIComponent(user)}:${encodeURIComponent(password)}@localhost:${e.port}/${encodeURIComponent(db)}`;
  // Both forms, always: DATABASE_URL for the frameworks that read a URL (Rails, Django, Symfony,
  // Prisma...), DB_* for those that read separate variables (Laravel, CodeIgniter, CakePHP...).
  // An app ignores what it does not read.
  const env = {
    DATABASE_URL: url,
    DB_CONNECTION: e.connection, DB_HOST: 'localhost', DB_PORT: String(e.port),
    DB_DATABASE: db, DB_USERNAME: user, DB_PASSWORD: password,
  };
  return { db, user, password, env };
}

function dbUsage() {
  console.log(`${PROG} db - MySQL and PostgreSQL databases of the account

  ${PROG} db                                       list them, with their users
  ${PROG} db create NAME [--engine postgresql]      database + user + all privileges
  ${PROG} db create NAME --project P [--deploy]     ...and put the settings into project P

The cPanel prefix (user_) is added when missing. The password is generated (24 characters).
With --project, DATABASE_URL and DB_* go straight into the project's environment
variables and is never printed. Without it, the .env lines are printed on stdout, so
  ${PROG} db create shop >> .env
keeps them in a file. Nothing here deletes: remove a database in cPanel.

Options:
  --engine E      mysql (default) or postgresql
  --user U        the user name, when it should differ from the database name
  --project P     the Hodifly project to receive the settings
  --deploy        with --project: deploy once the settings are saved
  --json          print everything as JSON (the password included)`);
}

// ---------------------------------------------------------------------------------------------
// import: a Docker project (Dockerfile, docker-compose.yml) turned into a Hodifly project
//
// Nothing here runs Docker or builds an image. The files are READ for what Hodifly needs to know
// (mode, runtime, build command, entry file, folders that must survive a deploy, environment
// variables, databases), and everything a container brings with it that Hodifly does itself (the
// web server, TLS, installing dependencies) is left behind on purpose. What cannot be carried over
// (system packages, other services, a language Hodifly does not run) is said, never guessed.
//
// Read-only by default: with no --domain it prints the plan and writes hodifly.json. With
// --domain and --repo or --push it also creates the project, its variables and its databases.
// ---------------------------------------------------------------------------------------------

// A small YAML reader: block maps and lists, scalars, quotes, flow [a, b] / {a: b}, | and >
// blocks, anchors and << merges. Enough for docker-compose files, which is all it is for; when the
// docker CLI is installed, `docker compose config` is asked first and this is only the fallback.
function parseYaml(text) {
  const lines = [];
  String(text).replace(/^﻿/, '').replace(/\r\n/g, '\n').split('\n').forEach((raw, i) => {
    const s = yamlStripComment(raw);
    const t = s.trim();
    if (t === '' || t === '---' || t === '...' || t.startsWith('%')) return;
    lines.push({ indent: s.match(/^ */)[0].length, text: t, raw, n: i + 1 });
  });
  const anchors = Object.create(null);
  let pos = 0;

  const isSeqItem = (t) => t === '-' || t.startsWith('- ');
  const keyRe = /^("(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'#][^:]*?)\s*:(?:\s+(.*)|$)/;

  function anchored(rest) {
    const m = /^&(\S+)\s*(.*)$/.exec(rest);
    return m ? { name: m[1], rest: m[2] } : { name: null, rest };
  }

  function block(indent) {
    const l = lines[pos];
    if (!l || l.indent < indent) return null;
    return isSeqItem(l.text) ? seq(l.indent) : map(l.indent);
  }

  function value(rest, ind) {
    const a = anchored(rest);
    // A flow collection may span several lines: gather them until the brackets close.
    if (/^[[{]/.test(a.rest)) {
      while (!flowClosed(a.rest) && pos < lines.length) a.rest += ' ' + lines[pos++].text;
    }
    let v;
    if (a.rest === '') {
      const next = lines[pos];
      v = next && (next.indent > ind || (next.indent === ind && isSeqItem(next.text))) ? block(next.indent) : null;
    } else if (/^[|>][-+0-9]*$/.test(a.rest)) {
      const fold = a.rest[0] === '>';
      const got = [];
      let base = null;
      while (pos < lines.length && lines[pos].indent > ind) {
        if (base === null) base = lines[pos].indent;
        got.push(lines[pos].raw.slice(base));
        pos++;
      }
      v = got.join(fold ? ' ' : '\n');
    } else {
      v = scalar(a.rest);
    }
    if (a.name) anchors[a.name] = v;
    return v;
  }

  function seq(ind) {
    const out = [];
    while (pos < lines.length && lines[pos].indent === ind && isSeqItem(lines[pos].text)) {
      const l = lines[pos];
      const rest = l.text.slice(1).trim();
      const km = rest && !/^["'[{]/.test(rest) ? keyRe.exec(rest) : null;
      if ((km && /^[A-Za-z0-9_.\/-]+$/.test(km[1])) || /^["'][^"']*["']\s*:(\s|$)/.test(rest)) {
        // "- key: value" opens a map whose keys sit two columns in.
        l.indent = ind + 2;
        l.text = rest;
        out.push(map(ind + 2));
        continue;
      }
      pos++;
      out.push(value(rest, ind));
    }
    return out;
  }

  function map(ind) {
    const out = {};
    while (pos < lines.length && lines[pos].indent === ind && !isSeqItem(lines[pos].text)) {
      const l = lines[pos];
      const m = keyRe.exec(l.text);
      if (!m) throw new ApiError(`YAML line ${l.n}: expected "key: value"`);
      pos++;
      const key = unquote(m[1]);
      const rest = (m[2] || '').trim();
      if (key === '<<') {
        const v = value(rest, ind);
        for (const src of Array.isArray(v) ? v : [v]) if (src && typeof src === 'object') {
          for (const [k, x] of Object.entries(src)) if (!(k in out)) out[k] = x;
        }
        continue;
      }
      out[key] = value(rest, ind);
    }
    return out;
  }

  function flowClosed(s) {
    let depth = 0;
    let q = null;
    for (const c of s) {
      if (q) { if (c === q) q = null; continue; }
      if (c === '"' || c === "'") q = c;
      else if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') depth--;
    }
    return depth <= 0;
  }

  function unquote(s) {
    if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
      return s.slice(1, -1).replace(/\\(["\\\/nt])/g, (_, c) => ({ n: '\n', t: '\t' }[c] || c));
    }
    if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") return s.slice(1, -1).replace(/''/g, "'");
    return s;
  }

  function splitFlow(s) {
    const parts = [];
    let depth = 0;
    let q = null;
    let cur = '';
    for (const c of s) {
      if (q) { cur += c; if (c === q) q = null; continue; }
      if (c === '"' || c === "'") { q = c; cur += c; continue; }
      if (c === '[' || c === '{') depth++;
      if (c === ']' || c === '}') depth--;
      if (c === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; continue; }
      cur += c;
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
  }

  function scalar(s) {
    if (s.startsWith('*')) return anchors[s.slice(1)] ?? null;
    if (s.startsWith('[') && s.endsWith(']')) return splitFlow(s.slice(1, -1)).map(scalar);
    if (s.startsWith('{') && s.endsWith('}')) {
      const o = {};
      for (const p of splitFlow(s.slice(1, -1))) {
        const m = /^("[^"]*"|'[^']*'|[^:]+?)\s*:\s*(.*)$/.exec(p);
        if (m) o[unquote(m[1])] = scalar(m[2]);
      }
      return o;
    }
    if (s === '~' || s === 'null') return null;
    if (s === 'true' || s === 'false') return s === 'true';
    return unquote(s);
  }

  const doc = lines.length ? block(0) : null;
  if (pos < lines.length) throw new ApiError(`YAML line ${lines[pos].n}: unexpected indentation`);
  return doc;
}

// Remove a # comment that is not inside quotes and follows a space (YAML's own rule).
function yamlStripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

// A Dockerfile, read into stages. Only the instructions that tell us something are kept.
function parseDockerfile(text) {
  const logical = [];
  const raws = String(text).replace(/\r\n/g, '\n').split('\n');
  let cur = '';
  for (let i = 0; i < raws.length; i++) {
    const raw = raws[i];
    const t = raw.trim();
    // Comments and blank lines are skipped, also in the middle of a \ continuation (Docker does).
    if (t === '' || t.startsWith('#')) continue;
    if (/\\$/.test(raw.trimEnd())) { cur += raw.trimEnd().slice(0, -1) + ' '; continue; }
    const line = (cur + raw).trim();
    cur = '';
    // Heredocs (RUN <<EOF, COPY <<EOF file): their bodies are data, never instructions.
    const bodies = [];
    for (const h of line.matchAll(/<<(-?)(["']?)([A-Za-z_][A-Za-z0-9_]*)\2/g)) {
      const body = [];
      while (++i < raws.length) {
        if ((h[1] ? raws[i].replace(/^\t+/, '') : raws[i]).trim() === h[3]) break;
        body.push(raws[i]);
      }
      bodies.push(body.join('\n'));
    }
    logical.push({ line, bodies });
  }
  if (cur.trim()) logical.push({ line: cur.trim(), bodies: [] });

  const globalArgs = {};
  const stages = [];
  let st = null;
  const words = (s) => {
    const j = jsonArray(s);
    if (j) return j;
    return (s.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((w) => w.replace(/^(["'])(.*)\1$/, '$2'));
  };
  const subst = (s, vars) => String(s).replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}?/g,
    (all, k, d) => (vars[k] !== undefined ? vars[k] : d !== undefined ? d : all));

  for (const { line, bodies } of logical) {
    const m = /^([A-Za-z]+)\s+([\s\S]*)$/.exec(line);
    if (!m) continue;
    const ins = m[1].toUpperCase();
    let rest = m[2].trim();

    if (ins === 'ARG') {
      for (const w of words(rest)) {
        const eq = w.indexOf('=');
        const k = eq > 0 ? w.slice(0, eq) : w;
        const v = eq > 0 ? w.slice(eq + 1) : undefined;
        if (st) st.args[k] = v !== undefined ? v : (globalArgs[k] ?? null);
        else globalArgs[k] = v ?? null;
      }
      continue;
    }
    if (ins === 'FROM') {
      const w = words(rest).filter((x) => !x.startsWith('--'));
      const prev = w[0] && stages.find((s) => s.name && s.name.toLowerCase() === w[0].toLowerCase());
      st = {
        image: subst(w[0] || '', globalArgs),
        name: (w[1] || '').toLowerCase() === 'as' ? w[2] : null,
        parent: prev || null,
        workdir: prev ? prev.workdir : '/',
        env: prev ? { ...prev.env } : {},
        args: {},
        runs: [], copies: [], volumes: [], cmd: null, entrypoint: null,
      };
      stages.push(st);
      continue;
    }
    if (!st) continue;
    const vars = { ...globalArgs, ...st.args, ...st.env };
    if (ins === 'ENV') {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest)) {
        const re = /([A-Za-z_][A-Za-z0-9_]*)=("(?:[^"\\]|\\.)*"|'[^']*'|\S*)/g;
        let e;
        while ((e = re.exec(rest))) st.env[e[1]] = subst(e[2].replace(/^(["'])([\s\S]*)\1$/, '$2'), vars);
      } else {
        const sp = rest.search(/\s/);
        if (sp > 0) st.env[rest.slice(0, sp)] = subst(rest.slice(sp).trim(), vars);
      }
    } else if (ins === 'WORKDIR') {
      const d = subst(rest.replace(/^(["'])(.*)\1$/, '$2'), vars);
      st.workdir = d.startsWith('/') ? d : path.posix.join(st.workdir, d);
    } else if (ins === 'RUN') {
      const j = jsonArray(rest);
      const cmdText = j ? j.join(' ') : rest.replace(/^(--\S+\s+)+/, '');
      // RUN <<EOF: the script is the body; anything else on the line (bash <<EOF) is the shell.
      st.runs.push(bodies.length ? bodies.join('\n') : cmdText);
    } else if (ins === 'COPY' || ins === 'ADD') {
      const w = words(rest);
      const from = (w.find((x) => x.startsWith('--from=')) || '').slice(7) || null;
      const plain = w.filter((x) => !x.startsWith('--') && !x.startsWith('<<'));
      if (bodies.length) continue;   // COPY <<EOF file: an inline file, nothing to learn
      if (plain.length >= 2) st.copies.push({ from, srcs: plain.slice(0, -1).map((x) => subst(x, vars)), dest: subst(plain[plain.length - 1], vars) });
    } else if (ins === 'CMD') {
      st.cmd = words(rest).map((x) => subst(x, vars));
    } else if (ins === 'ENTRYPOINT') {
      st.entrypoint = words(rest).map((x) => subst(x, vars));
    } else if (ins === 'VOLUME') {
      st.volumes.push(...words(rest));
    }
  }
  return { stages, globalArgs };
}

function jsonArray(s) {
  if (!/^\s*\[/.test(s)) return null;
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.map(String) : null;
  } catch {
    return null;
  }
}

// What a base image is, and the Hodifly runtime it maps to.
function classifyImage(ref) {
  let s = String(ref || '').split('@')[0].toLowerCase();
  const slash = s.lastIndexOf('/');
  const colon = s.lastIndexOf(':');
  const name = colon > slash ? s.slice(0, colon) : s;
  const tag = colon > slash ? s.slice(colon + 1) : 'latest';
  const short = name.split('/').pop();
  const ver = (/^(\d+(?:\.\d+)?)/.exec(tag) || [])[1] || null;
  const major = ver ? ver.split('.')[0] : null;
  const k = (kind, runtime) => ({ ref, name, short, tag, kind, runtime });

  if (/^(node|bitnami\/node)$/.test(name) || short === 'node') return k('node', major ? `node:${major}` : null);
  if (short === 'php' || /\/php$/.test(name) || /^serversideup\/php/.test(name)) {
    return k('php', ver && ver.includes('.') ? `php:${ver}` : null);
  }
  if (short === 'python' || short === 'pypy') return k('python', ver && ver.includes('.') ? `python:${ver}` : null);
  if (short === 'ruby') return k('ruby', ver && ver.includes('.') ? `ruby:${ver}` : null);
  if (/^(nginx|nginxinc\/.*|httpd|caddy|lighttpd|apache)$/.test(name) || ['nginx', 'httpd', 'caddy', 'lighttpd', 'nginx-unprivileged'].includes(short)) return k('static');
  if (/^(mysql|mariadb|percona)(-server)?$/.test(short) || /^percona-server/.test(short)) return k('mysql');
  if (/^(postgres|postgresql|postgis|timescaledb.*)$/.test(short)) return k('postgresql');
  if (/^(redis|valkey|keydb)$/.test(short)) return k('redis');
  if (/^(golang|go)$/.test(short)) return k('unsupported:Go');
  if (/^(openjdk|eclipse-temurin|amazoncorretto|maven|gradle|tomcat|jetty)$/.test(short)) return k('unsupported:Java');
  if (/^(rust)$/.test(short)) return k('unsupported:Rust');
  if (/dotnet|aspnet/.test(name)) return k('unsupported:.NET');
  if (/^(elixir|erlang)$/.test(short)) return k('unsupported:Elixir');
  if (/^(deno|denoland\/deno)$/.test(short) || name.endsWith('/deno')) return k('unsupported:Deno');
  if (/^(oven\/bun|bun)$/.test(name) || short === 'bun') return k('unsupported:Bun');
  if (/^(mongo|elasticsearch|opensearch|rabbitmq|kafka|minio|memcached|clickhouse.*|meilisearch|typesense|neo4j|influxdb|cassandra)$/.test(short)) return k('service');
  if (/^(mailhog|mailpit|adminer|phpmyadmin|pgadmin4|traefik|certbot|portainer|watchtower|ofelia|mailcatcher|maildev|buggregator)$/.test(short)) return k('devtool');
  if (/^(alpine|debian|ubuntu|scratch|busybox|centos|fedora|rockylinux|almalinux|distroless|static|base)$/.test(short) || name.startsWith('gcr.io/distroless')) return k('os');
  return k('unknown');
}

const IMPORT_SKIP_ENV = new Set(['PATH', 'HOME', 'HOSTNAME', 'PORT', 'HOST', 'LANG', 'LC_ALL', 'LANGUAGE', 'TERM',
  'PYTHONUNBUFFERED', 'PYTHONDONTWRITEBYTECODE', 'PIP_NO_CACHE_DIR', 'PIP_DISABLE_PIP_VERSION_CHECK',
  'COMPOSER_ALLOW_SUPERUSER', 'DEBIAN_FRONTEND', 'NPM_CONFIG_LOGLEVEL', 'YARN_VERSION', 'NODE_VERSION',
  'PHP_VERSION', 'PYTHON_VERSION', 'RUBY_VERSION', 'GEM_HOME', 'BUNDLE_PATH', 'BUNDLE_APP_CONFIG',
  'APACHE_DOCUMENT_ROOT', 'NGINX_VERSION', 'GPG_KEY', 'PHPIZE_DEPS', 'PHP_INI_DIR', 'PHP_CFLAGS',
  'PHP_CPPFLAGS', 'PHP_LDFLAGS', 'PHP_SHA256', 'PHP_URL', 'PHP_ASC_URL', 'GOSU_VERSION']);

// The web roots a static server image serves from.
const STATIC_ROOTS = ['/usr/share/nginx/html', '/usr/local/apache2/htdocs', '/var/www/html', '/srv', '/usr/share/caddy', '/var/www/localhost/htdocs'];

function relTo(base, p) {
  const b = String(base || '/').replace(/\/+$/, '');
  let r = String(p || '');
  if (b && r === b) return '.';
  if (b && r.startsWith(b + '/')) r = r.slice(b.length + 1);
  return r.replace(/^\.\//, '').replace(/\/+$/, '');
}

// Split one RUN line into the commands chained in it.
const runSteps = (run) => String(run).split(/\s*(?:&&|;|\|\||\n)\s*/).map((x) => x.trim()).filter(Boolean);

const INSTALL_STEP = /^(npm\s+(ci|install|i)\b|yarn(\s+install)?(\s+--\S+)*$|pnpm\s+(install|i)\b|bun\s+install|composer\s+install|pip3?\s+install|python3?\s+-m\s+pip\s+install|poetry\s+install|pipenv\s+install|uv\s+(sync|pip)|bundle(\s+install)?\b|gem\s+install\s+bundler|corepack\s+enable|npm\s+i(nstall)?\s+-g\s+(npm|pnpm|yarn))/;
const SYSTEM_STEP = /^(apt-get|apt|apk|yum|dnf|microdnf)\s/;
const BUILD_STEP = /\b((npm|pnpm|yarn|bun)\s+(run\s+)?(build|generate|export)\b|npx\s+\S+\s+build\b|(next|nuxt|vite|ng|astro|gatsby|remix|tsc)\s+build\b|\btsc\b|hugo\b|jekyll\s+build|eleventy\b|bundle\s+exec\s+(rails|rake)\s+assets:precompile|(bin\/)?rails\s+assets:precompile|python3?\s+manage\.py\s+collectstatic)/;
const NOISE_STEP = /^(cd|mkdir|chmod|chown|rm|cp|mv|ln|echo|true|set|export|addgroup|adduser|useradd|groupadd|touch|git\s+config|npm\s+cache|npm\s+prune|yarn\s+cache|pip3?\s+cache|find|sed)\b/;

// Is `p` inside `dir`? Symlinks are followed when the path exists, so a link cannot lead out.
function inside(dir, p) {
  const real = (x) => { try { return fs.realpathSync(x); } catch { return path.resolve(x); } };
  const r = path.relative(real(dir), real(p));
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
}

// Mask what looks like a secret in a command before it is shown: --token=..., PASSWORD=..., keys.
function redact(cmd) {
  return String(cmd)
    .replace(/(\b[\w-]*(?:token|secret|passw(?:or)?d|pwd|api[_-]?key|auth|credential)[\w-]*\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1***')
    .replace(/\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]+/g, '***')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '***');
}

// The file Passenger should run, from `node [flags] file`: flags that take a value are skipped
// with their value (node -r dotenv/config dist/index.js starts dist/index.js).
function nodeEntry(words) {
  const valued = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions',
    '--env-file', '--title', '--inspect-port', '--input-type', '-p', '--print', '-e', '--eval']);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === '-e' || w === '--eval' || w === '-p' || w === '--print') return null;   // inline code
    if (valued.has(w)) { i++; continue; }
    if (w.startsWith('-')) continue;
    return w;
  }
  return null;
}

const UNSET = '\u0000unset\u0000';

// ${VAR} on the PARSED compose file, so a .env value is data and never YAML: a multi-line key or a
// value starting with # stays what it is. Unknown variables become UNSET and are reported.
function interpolate(node, lookup, unresolved) {
  if (typeof node === 'string') {
    return node.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, k1, op, arg, k2) => {
      if (all === '$$') return '$';
      const k = k1 || k2;
      const v = lookup(k);
      const set = v !== undefined;
      const full = set && v !== '';
      if (op === ':-') return full ? v : arg;
      if (op === '-') return set ? v : arg;
      if (op === ':+') return full ? arg : '';
      if (op === '+') return set ? arg : '';
      if (op === ':?' ? full : set) return v;
      unresolved.add(k);
      return UNSET;
    });
  }
  if (Array.isArray(node)) return node.map((x) => interpolate(x, lookup, unresolved));
  if (node && typeof node === 'object') {
    const o = {};
    for (const [k, v] of Object.entries(node)) o[k] = interpolate(v, lookup, unresolved);
    return o;
  }
  return node;
}

// Read the project in `dir` and say what Hodifly would do with it. Pure: no network, no writes.
function importPlan(dir, opts) {
  const plan = {
    dir, appDir: dir, compose: null, service: null, dockerfile: null, image: null,
    settings: {}, persist: [], env: new Map(), buildOnly: new Set(), required: new Set(),
    databases: [], dbVars: new Set(), warnings: [], notes: [], blockers: [],
  };
  const warn = (s) => plan.warnings.push(s);
  const note = (s) => plan.notes.push(s);

  // 1. The compose file, when there is one, picks the app service and its Dockerfile.
  const composeName = typeof opts.file === 'string' ? opts.file
    : ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'].find((f) => fs.existsSync(path.join(dir, f)));
  let compose = null;
  if (composeName) {
    plan.compose = composeName;
    compose = readCompose(dir, composeName, plan);
  }

  const services = (compose && compose.services) || {};
  const buildOf = (s) => (s && s.build ? (typeof s.build === 'string' ? { context: s.build } : s.build) : null);
  let svcName = typeof opts.service === 'string' ? opts.service : null;
  if (svcName && !services[svcName]) throw new ApiError(`no service "${svcName}" in ${composeName}. Services: ${Object.keys(services).join(', ')}`);
  if (!svcName && compose) {
    const built = Object.entries(services).filter(([, s]) => buildOf(s));
    const ownCtx = built.filter(([, s]) => ['.', './', ''].includes(String(buildOf(s).context || '.')));
    const pickFrom = ownCtx.length ? ownCtx : built;
    // Several services built here: the one with ports is the web app, the others its workers.
    const web = pickFrom.filter(([, s]) => s.ports || s.expose);
    const chosen = web.length === 1 ? web[0] : pickFrom.length === 1 ? pickFrom[0] : null;
    if (!chosen && pickFrom.length > 1) {
      throw new ApiError(`${composeName} builds several services (${pickFrom.map(([n]) => n).join(', ')}). Say which one is the web app: --service NAME`);
    }
    if (chosen) svcName = chosen[0];
  }
  const svc = svcName ? services[svcName] : null;
  const build = buildOf(svc);
  plan.service = svcName;

  // 2. The app's folder (a compose build context may be a sub-folder) and its Dockerfile.
  if (build) {
    const ctx = path.resolve(dir, String(build.context || '.'));
    if (!inside(dir, ctx)) throw new ApiError(`service ${svcName} is built from ${build.context}, outside ${dir}. Run the import from that folder.`);
    plan.appDir = ctx;
  }
  const appRel = path.relative(dir, plan.appDir);
  let dfPath = null;
  if (typeof opts.dockerfile === 'string') dfPath = path.resolve(dir, opts.dockerfile);
  else if (build) {
    dfPath = path.resolve(plan.appDir, String(build.dockerfile || 'Dockerfile'));
    if (!inside(dir, dfPath)) throw new ApiError(`the Dockerfile of ${svcName} (${build.dockerfile}) is outside ${dir}.`);
  } else if (fs.existsSync(path.join(dir, 'Dockerfile'))) dfPath = path.join(dir, 'Dockerfile');

  let df = null;
  if (dfPath) {
    try { df = parseDockerfile(fs.readFileSync(dfPath, 'utf8')); } catch { throw new ApiError(`cannot read ${dfPath}.`); }
    plan.dockerfile = path.relative(dir, dfPath) || 'Dockerfile';
  } else if (svc && svc.image) {
    plan.image = svc.image;
  } else if (!compose) {
    throw new ApiError(`no Dockerfile or docker-compose file in ${dir}.`);
  } else {
    throw new ApiError(`no service in ${composeName} is built from this folder. Say which one is the app: --service NAME`);
  }
  if (appRel) note(`the app is built from ${appRel}/: hodifly.json goes there, and it is the project's root directory.`);

  const stages = df ? df.stages : [];
  const stageByName = (n) => stages.find((s) => s.name && s.name.toLowerCase() === String(n).toLowerCase()) || (/^\d+$/.test(String(n)) ? stages[Number(n)] : null);
  // build.target picks the stage Docker builds; otherwise the last one.
  const target = typeof opts.target === 'string' ? opts.target : build && build.target;
  let final = stages[stages.length - 1] || null;
  if (target) {
    final = stageByName(target);
    if (!final) throw new ApiError(`the Dockerfile has no stage "${target}".`);
  }
  const finalImg = classifyImage(final ? final.image : plan.image);
  // A stage built FROM an earlier stage inherits its base image.
  const baseOf = (s) => { let x = s; while (x && x.parent) x = x.parent; return x ? classifyImage(x.image) : finalImg; };
  // Stages the final one depends on (FROM parents, COPY --from): the rest of the file is ignored.
  const used = new Set();
  const walk = (s) => {
    if (!s || used.has(s)) return;
    used.add(s);
    walk(s.parent);
    for (const c of s.copies) if (c.from) walk(stageByName(c.from));
  };
  walk(final);
  const usedStages = stages.filter((s) => used.has(s));
  const finalBase = final ? baseOf(final) : finalImg;
  const workdir = final ? final.workdir : '/';

  // 3. The mode.
  let mode = null;
  let runtimeImg = finalBase;
  let buildStages = final ? [final] : [];
  const cmd = svc && svc.command ? toWords(svc.command) : (final && (final.cmd || final.entrypoint)) ? [...(final.entrypoint || []), ...(final.cmd || [])] : [];
  const cmdLine = cmd.join(' ');
  const serveAt = cmd.findIndex((w, i) => /^(serve|http-server)$/.test(w) &&
    (i === 0 || ['npx', 'exec', 'dlx'].includes(cmd[i - 1]) || /node_modules\/\.bin\/?$/.test(cmd[i - 1])));

  if (!final && finalBase.kind !== 'unknown' && !finalBase.kind.startsWith('unsupported:')) {
    plan.blockers.push(`service ${svcName} runs the image ${plan.image} as it is, with no Dockerfile here: nothing to deploy from this folder.`);
  } else if (finalBase.kind === 'static' || (finalBase.kind === 'node' && serveAt >= 0)) {
    mode = 'static';
    // The built site is whatever the final stage copies out of a builder into its web root.
    const fromCopy = final.copies.find((c) => c.from && (STATIC_ROOTS.some((r) => c.dest.replace(/\/$/, '') === r || c.dest.startsWith(r + '/')) || finalBase.kind === 'node'));
    const builder = fromCopy ? stageByName(fromCopy.from) : null;
    let out = null;
    if (builder) {
      runtimeImg = baseOf(builder);
      buildStages = usedStages.filter((s) => s !== final);
      out = relTo(builder.workdir, fromCopy.srcs[0]);
    } else if (finalBase.kind === 'node') {
      buildStages = usedStages;
      const after = cmd.slice(serveAt + 1);
      for (let i = 0; i < after.length; i++) {
        if (['-l', '--listen', '-p', '--port', '-c', '--config'].includes(after[i])) { i++; continue; }
        if (!after[i].startsWith('-')) { out = relTo(workdir, after[i]); break; }
      }
    } else {
      // Plain files copied into the web root: the repository is the site, nothing to build.
      runtimeImg = { kind: 'none', runtime: 'none' };
      const local = final.copies.find((c) => !c.from && STATIC_ROOTS.some((r) => c.dest.replace(/\/$/, '').startsWith(r)));
      if (local && local.srcs[0] && !['.', './'].includes(local.srcs[0])) out = relTo('/', local.srcs[0]);
    }
    if (out && out.startsWith('/')) warn(`the built site comes from ${out}, outside the build folder: set the output folder with --output-directory.`);
    else if (out && out !== '.') plan.settings.output_directory = out;
  } else if (['node', 'php', 'python', 'ruby'].includes(finalBase.kind)) {
    mode = finalBase.kind;
    buildStages = usedStages;
  } else if (finalBase.kind.startsWith('unsupported:')) {
    plan.blockers.push(`${finalBase.ref}: ${finalBase.kind.slice(12)} does not run on Hodifly (static sites, PHP, Node, Python and Ruby do). Keep Docker on a Hodi virtual server, managed or not.`);
  } else if (usedStages.some((s) => baseOf(s).kind.startsWith('unsupported:'))) {
    // A compiled language shipped on a bare image (Go on distroless, Rust on scratch...).
    const lang = usedStages.map((s) => baseOf(s).kind).find((x) => x.startsWith('unsupported:')).slice(12);
    plan.blockers.push(`this image is a ${lang} build: ${lang} does not run on Hodifly (static sites, PHP, Node, Python and Ruby do). Keep Docker on a Hodi virtual server, managed or not.`);
  } else {
    // An OS image with a language installed by hand: look at what the RUN steps install.
    const all = usedStages.flatMap((s) => s.runs).join(' ');
    const guess = /\bnodejs\b|\bnpm\b/.test(all) ? 'node' : /\bphp\d*\b/.test(all) ? 'php' : /\bpython3?\b/.test(all) ? 'python' : /\bruby\b/.test(all) ? 'ruby' : null;
    if (guess && !opts.mode) {
      mode = guess;
      buildStages = usedStages;
      warn(`the base image ${finalBase.ref} is not a language image: guessed ${guess} from what it installs. Check it, or pass --mode.`);
    } else if (!opts.mode) {
      plan.blockers.push(`cannot tell what ${final ? final.image : plan.image} runs. Pass --mode static|node|php|python|ruby if Hodifly should run it.`);
    }
  }
  if (opts.mode) mode = opts.mode;
  if (mode) plan.settings.mode = mode;
  if (mode && runtimeImg && runtimeImg.runtime) plan.settings.runtime = runtimeImg.runtime;

  // 4. Build command, and what the RUN steps did that Hodifly does not.
  const builds = [];
  const systemPkgs = new Set();
  const phpExt = new Set();
  const skipped = [];
  const inlineVars = new Map();
  for (const s of buildStages) {
    for (const run of s.runs) {
      for (let step of runSteps(run)) {
        // FOO=bar npm run build: the assignment becomes a build-only variable, so a token never
        // lands in hodifly.json, which is committed.
        let a;
        while ((a = /^([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S*)\s+/.exec(step))) {
          inlineVars.set(a[1], a[2].replace(/^(["'])([\s\S]*)\1$/, '$2'));
          step = step.slice(a[0].length);
        }
        if (SYSTEM_STEP.test(step)) {
          for (const p of step.split(/\s+/).slice(1)) if (/^[a-z0-9][a-z0-9+._-]+$/.test(p) && !/^(install|add|update|upgrade|clean|autoremove|purge|remove|del|-y|--no-cache|--no-install-recommends|apt-get|rm|lists|var|lib|apt)$/.test(p)) systemPkgs.add(p);
          continue;
        }
        const ext = /docker-php-ext-(?:install|enable)\s+(.+)/.exec(step) || /install-php-extensions\s+(.+)/.exec(step) || /pecl\s+install\s+(.+)/.exec(step);
        if (ext) { ext[1].split(/\s+/).filter((x) => /^[a-z][a-z0-9_-]*$/.test(x)).forEach((x) => phpExt.add(x.replace(/-\d.*$/, ''))); continue; }
        if (INSTALL_STEP.test(step)) continue;
        if (BUILD_STEP.test(step) && !/\binstall\b/.test(step)) { if (!builds.includes(step)) builds.push(step); continue; }
        if (NOISE_STEP.test(step) || /^docker-php-|^pecl\b|^curl\b|^wget\b|^tar\b|^gpg\b/.test(step)) continue;
        skipped.push(step);
      }
    }
  }
  if (builds.length) {
    const b = builds.join(' && ');
    if (redact(b) !== b) {
      warn(`the build command seems to carry a secret (${redact(b)}). It is left out: hodifly.json is committed. Put the secret in a build-only variable, then set the command with --build-command.`);
    } else {
      plan.settings.build_command = b;
    }
  }
  // PHP builds its own assets when package.json has a build script, and installs Composer itself.
  if (mode === 'php' && plan.settings.build_command && /^(npm|pnpm|yarn)\s+(run\s+)?build$/.test(plan.settings.build_command)) delete plan.settings.build_command;
  if (systemPkgs.size) {
    warn(`system packages are installed in the image (${[...systemPkgs].slice(0, 12).join(', ')}${systemPkgs.size > 12 ? ', ...' : ''}). ` +
      `On Hodi web hosting the system is managed for you: most of these are build tools you no longer need. If the app calls a program (ffmpeg, imagemagick...), ask support whether it is available.`);
  }
  if (phpExt.size) warn(`PHP extensions installed in the image: ${[...phpExt].join(', ')}. Check they are enabled in cPanel > Select PHP Version.`);
  if (skipped.length) note(`not carried over, check whether the app needs them: ${skipped.slice(0, 6).map((x) => '`' + redact(x) + '`').join(', ')}${skipped.length > 6 ? ' ...' : ''}`);

  // 5. Entry file and web root.
  const nextStandalone = final && final.copies.some((c) => c.srcs.some((x) => /\.next\/standalone/.test(x)));
  if (mode === 'node' && !opts.startup) {
    let entry = null;
    const nodeAt = cmd.findIndex((w) => /(^|\/)(node|nodejs|pm2-runtime|pm2)$/.test(w));
    if (nextStandalone) {
      note('a Next.js standalone build: Hodifly builds and starts Next.js itself, no startup file needed.');
    } else if (nodeAt >= 0) {
      entry = nodeEntry(cmd.slice(nodeAt + 1).filter((w) => w !== 'start'));
    } else if (/^(npm|yarn|pnpm)(\s+run)?\s+start\b/.test(cmdLine)) {
      const start = packageScript(plan.appDir, 'start');
      const m = start && /^node\s+(.*)$/.exec(start);
      if (m) entry = nodeEntry(toWords(m[1]));
      else if (start && /\b(next|nuxt|remix-serve|astro|react-router-serve)\b/.test(start)) entry = null;
      else if (start) warn(`the app starts with \`${redact(start)}\`: Passenger runs one file, set it with --startup if detection does not find it.`);
    } else if (/\b(ts-node|tsx)\b/.test(cmdLine)) {
      warn('the container runs TypeScript directly (ts-node / tsx): build it to JavaScript and point --startup at the compiled file.');
    }
    if (entry) plan.settings.startup = relTo(workdir, entry);
  }
  if (mode === 'php' && final) {
    const root = final.env.APACHE_DOCUMENT_ROOT || final.env.DOCUMENT_ROOT || final.env.WEB_DOCUMENT_ROOT || null;
    if (root) {
      const r = relTo(workdir, root);
      if (r && r !== '.' && !r.startsWith('/')) plan.settings.docroot = r;
    }
  }
  if (mode === 'python' && /\b(uvicorn|hypercorn|daphne)\b/.test(cmdLine)) {
    warn('the container serves the app with an ASGI server. Hodifly runs Python apps under Passenger (WSGI): check the app answers through its WSGI entry.');
  }
  if (/\b(octane|reverb|soketi|socket\.io)\b/i.test(cmdLine)) {
    warn('the container runs a long-lived socket server (Octane, Reverb, WebSockets): not available on web hosting. Use polling, or keep Docker on a virtual server.');
  }
  for (const k of ['startup', 'docroot', 'build_command', 'output_directory', 'runtime']) {
    if (opts[k] !== undefined) plan.settings[k] = opts[k];
  }

  // 6. Variables: Dockerfile ENV and ARG first, then compose (which wins, as it does in Docker).
  const containerPaths = [];
  const addVar = (k, v, buildOnly) => {
    if (IMPORT_SKIP_ENV.has(k) || !ENV_NAME.test(k)) return;
    const s = v === null || v === undefined ? '' : String(v);
    // A path inside the container (PYTHONPATH=/app, NODE_PATH=/app/node_modules) means nothing
    // on the hosting account.
    if (s.startsWith('/') && (/(PATH|HOME|DIR|ROOT|ENV|PREFIX|CACHE)$/.test(k) || s === workdir || s.startsWith(workdir.replace(/\/$/, '') + '/'))) {
      if (!containerPaths.includes(k)) containerPaths.push(k);
      plan.env.delete(k);
      return;
    }
    plan.env.set(k, s);
    if (buildOnly) plan.buildOnly.add(k); else plan.buildOnly.delete(k);
  };
  for (const [k, v] of inlineVars) addVar(k, v, true);
  if (final) {
    for (const s of mode === 'static' ? buildStages : [final]) {
      for (const [k, v] of Object.entries(s.args)) if (v !== null) addVar(k, v, true);
      for (const [k, v] of Object.entries(s.env)) addVar(k, v, mode === 'static');
    }
  }
  if (svc) {
    for (const [k, v] of Object.entries(kv(build && build.args))) if (v !== null) addVar(k, v, true);
    for (const f of [].concat(svc.env_file || [])) {
      const file = typeof f === 'string' ? f : f && f.path;
      if (!file) continue;
      const full = path.resolve(dir, file);
      if (!inside(dir, full)) { warn(`env_file ${file} is outside ${dir}: not read.`); continue; }
      try {
        for (const [k, v] of parseDotenv(fs.readFileSync(full, 'utf8')).vars) addVar(k, v, mode === 'static');
      } catch (e) {
        if (!(f && f.required === false)) warn(`env_file ${file} could not be read${e instanceof ApiError ? ': ' + e.message : ''}.`);
      }
    }
    for (const [k, v] of Object.entries(kv(svc.environment))) {
      if (v === null) { plan.required.add(k); plan.env.delete(k); continue; }   // "- KEY" alone: taken from the shell in Docker
      addVar(k, v, mode === 'static');
    }
  }
  for (const [k, v] of [...plan.env]) {
    if (v.includes(UNSET)) { plan.env.delete(k); plan.required.add(k); }
  }
  if (containerPaths.length) note(`container paths not carried over: ${containerPaths.join(', ')}.`);

  // 7. The other services.
  const myBuild = build ? JSON.stringify(build) : null;
  for (const [name, s] of Object.entries(services)) {
    if (!s || name === svcName) continue;
    if (buildOf(s) && JSON.stringify(buildOf(s)) === myBuild) {
      const words = toWords(s.command || '');
      const c = words.join(' ');
      // Only the program and its subcommand are shown: the rest of a command line may hold a secret.
      const what = redact(words.slice(0, 3).join(' ')) || 'default command';
      if (/artisan\s+(queue:work|horizon)|messenger:consume/.test(c)) note(`${name} (${what}): Hodifly starts Laravel queues, Horizon and Symfony Messenger by itself.`);
      else if (/artisan\s+schedule:(work|run)/.test(c)) note(`${name}: the Laravel scheduler runs from cron on Hodifly, nothing to do.`);
      else warn(`${name} runs the app with another command (${what}). Background workers go in cPanel > Workers; scheduled calls go in "crons" in hodifly.json.`);
      continue;
    }
    const img = classifyImage(s.image || '');
    const envOf = kv(s.environment);
    if (img.kind === 'mysql' || img.kind === 'postgresql') {
      const dbName = envOf.MYSQL_DATABASE || envOf.MARIADB_DATABASE || envOf.POSTGRES_DB || name;
      plan.databases.push({ service: name, engine: img.kind, name: String(dbName).toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 32) });
    } else if (img.kind === 'redis') {
      warn(`${name} (${s.image}): Redis is included from the SITE PRO plan. Point the app at it in the variables listed as to set.`);
    } else if (img.kind === 'devtool') {
      note(`${name} (${s.image}): a development tool, not needed in production.`);
    } else if (img.kind === 'static' && !buildOf(s)) {
      note(`${name} (${s.image}): a web server in front of the app. Hodifly serves the app itself.`);
    } else if (s.image || buildOf(s)) {
      warn(`${name} (${s.image || 'built from ' + (buildOf(s).context || '.')}): no equivalent on web hosting. Keep it elsewhere (a Hodi virtual server, a managed service) and set its address in the variables.`);
    }
  }

  // 8. Variables that point at another container. A value is an address only in an address-like
  // place (a URL, host=, or a *_HOST variable): QUEUE_CONNECTION=database or CACHE_DRIVER=redis
  // name a driver, not the service that happens to share the word.
  const otherNames = Object.keys(services).filter((n) => n !== svcName);
  const esc = (n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const HOSTISH = /(HOST|HOSTNAME|SERVER|ADDR|ADDRESS|ENDPOINT)$/;
  const pointsAt = (k, v) => otherNames.find((n) => {
    const e = esc(n);
    if (new RegExp(`(@|://)${e}(?=[:/?]|$)|\\bhost=${e}\\b`).test(String(v))) return true;
    return HOSTISH.test(k) && new RegExp(`^${e}(:\\d+)?$`).test(String(v));
  });
  const dbSvcs = new Set(plan.databases.map((d) => d.service));
  if (plan.databases.length === 1) {
    // Database settings travel in groups (DB_HOST, DB_USER, DB_PASSWORD...). A group belongs to the
    // compose database when one of its addresses points at it, or when it has the usual name and
    // no address pointing anywhere else. ANALYTICS_DB_HOST=stats.example.com stays as it is.
    const SUFFIX = /_?(HOST|HOSTNAME|PORT|NAME|DATABASE|DB|USER|USERNAME|PASSWORD|PASS|URL|URI|DSN|CONNECTION)$/;
    const STANDARD = new Set(['DB', 'DATABASE', 'MYSQL', 'MARIADB', 'POSTGRES', 'POSTGRESQL', 'PG', 'SQL']);
    const groups = new Map();
    for (const k of plan.env.keys()) {
      if (!SUFFIX.test(k)) continue;
      const prefix = k.replace(SUFFIX, '');
      if (!groups.has(prefix)) groups.set(prefix, []);
      groups.get(prefix).push(k);
    }
    for (const [prefix, keys] of groups) {
      const addr = keys.filter((k) => /(HOST|HOSTNAME|URL|URI|DSN)$/.test(k));
      const targets = addr.map((k) => pointsAt(k, plan.env.get(k)));
      const local = (v) => /^(|localhost|127\.0\.0\.1)(:\d+)?$/.test(String(v));
      const isDb = targets.some((t) => dbSvcs.has(t)) ||
        (STANDARD.has(prefix) && addr.every((k, i) => (targets[i] ? dbSvcs.has(targets[i]) : local(plan.env.get(k)))));
      if (!isDb) continue;
      for (const k of keys) { plan.env.delete(k); plan.dbVars.add(k); }
    }
  } else if (plan.databases.length > 1) {
    warn(`${plan.databases.length} databases: the variables pointing at them are left for you to set.`);
  }
  for (const [k, v] of [...plan.env]) {
    if (pointsAt(k, v)) { plan.env.delete(k); plan.required.add(k); }
  }

  // 9. Folders that must survive a deploy: the app's named volumes and VOLUMEs inside its folder.
  // A bind mount shares a folder of YOUR machine (often the source itself): never persisted, or
  // the code would be frozen on the first release.
  const vols = [];
  for (const v of [].concat(svc && svc.volumes || [])) {
    if (typeof v === 'string') {
      const parts = v.split(':');
      if (parts.length === 1) vols.push({ target: parts[0], kind: 'volume' });
      else vols.push({ source: parts[0], target: parts[1], kind: /^[./~]/.test(parts[0]) ? 'bind' : 'volume' });
    } else if (v && v.target) vols.push({ source: v.source, target: v.target, kind: v.type || 'volume' });
  }
  for (const v of final ? final.volumes : []) vols.push({ target: v, kind: 'volume' });
  const binds = [];
  for (const v of vols) {
    if (v.kind === 'tmpfs' || v.kind === 'npipe') continue;
    const rel = relTo(workdir, v.target);
    if (v.kind === 'bind') {
      if (rel === '.' || rel === '') note('the source folder is mounted into the container for development: not needed, Hodifly deploys from git.');
      else binds.push(rel);
      continue;
    }
    if (rel === '.' || rel === '') continue;
    if (rel.startsWith('/')) { note(`volume ${v.target} is outside the app folder: not carried over.`); continue; }
    if (/^(node_modules|vendor|\.venv|venv)(\/|$)/.test(rel)) continue;
    if (/^storage(\/|$)/.test(rel) && mode === 'php') { note('storage/ is kept across deploys by Hodifly already.'); continue; }
    const p = rel + '/';
    if (!plan.persist.includes(p)) plan.persist.push(p);
  }
  const bindsLeft = binds.filter((b) => !plan.persist.includes(b + '/') && !(mode === 'php' && /^storage(\/|$)/.test(b)));
  if (bindsLeft.length) {
    note(`bind mounts not carried over: ${bindsLeft.join(', ')}. They share a folder of your machine; if the app writes data there, add the path to "persist" in hodifly.json (a trailing / for a folder).`);
  }

  // 10. Values that are fine on a laptop and wrong in production.
  const devish = [['NODE_ENV', /^(development|dev)$/i], ['APP_ENV', /^(local|dev|development)$/i], ['APP_DEBUG', /^(true|1)$/i],
    ['DEBUG', /^(true|1)$/i], ['DJANGO_DEBUG', /^(true|1)$/i], ['FLASK_DEBUG', /^(true|1)$/i], ['RAILS_ENV', /^development$/i]];
  for (const [k, re] of devish) if (plan.env.has(k) && re.test(plan.env.get(k))) warn(`${k}=${plan.env.get(k)} is a development value: change it before you go live.`);

  return plan;
}

function toWords(v) {
  if (Array.isArray(v)) return v.map(String);
  return (String(v || '').match(/"[^"]*"|'[^']*'|\S+/g) || []).map((w) => w.replace(/^(["'])(.*)\1$/, '$2'));
}

// compose `environment` and `args` come as a map or as a list of KEY=VALUE / KEY.
function kv(v) {
  const out = {};
  if (Array.isArray(v)) {
    for (const item of v) {
      if (item === null || typeof item === 'object') continue;
      const s = String(item);
      const eq = s.indexOf('=');
      if (eq > 0) out[s.slice(0, eq)] = s.slice(eq + 1); else out[s] = null;
    }
  } else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) out[k] = x === null || x === undefined ? null : String(x);
  }
  return out;
}

function packageScript(dir, name) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return pkg.scripts && pkg.scripts[name] ? String(pkg.scripts[name]) : null;
  } catch {
    return null;
  }
}

// The compose file, read here with ${VAR} filled from the .env next to it, never from your shell.
// `docker compose config` is asked only for what this reader cannot follow (extends, include),
// in the same bare environment.
function readCompose(dir, file, plan) {
  let text;
  try { text = fs.readFileSync(path.join(dir, file), 'utf8'); } catch { throw new ApiError(`cannot read ${file}.`); }
  let dotenv = new Map();
  try { dotenv = parseDotenv(fs.readFileSync(path.join(dir, '.env'), 'utf8')).vars; } catch { /* no .env */ }
  const unresolved = new Set();

  if (/^\s*(extends|include)\s*:/m.test(text)) {
    const env = {};
    for (const k of ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY']) {
      if (process.env[k] !== undefined) env[k] = process.env[k];
    }
    const r = process.env.HODIFLY_NO_DOCKER ? { status: 1 } : spawnSync('docker', ['compose', '-f', file, 'config', '--format', 'json', '--no-interpolate'], { cwd: dir, encoding: 'utf8', timeout: 20000, env });
    if (r.status === 0 && r.stdout) {
      let c = null;
      try { c = JSON.parse(r.stdout); } catch { /* below */ }
      if (c) {
        // config gives absolute build contexts and merges env_file into environment.
        for (const s of Object.values(c.services || {})) {
          if (s && s.build && s.build.context) s.build.context = path.relative(dir, s.build.context) || '.';
          if (s && s.env_file) delete s.env_file;
        }
        c = interpolate(c, (k) => dotenv.get(k), unresolved);
        if (unresolved.size) plan.notes.push(`${file} uses ${[...unresolved].join(', ')}, not defined in .env: the variables that need them are listed as to set.`);
        return c;
      }
    }
    plan.warnings.push(`${file} uses extends or include, which this reader does not follow and \`docker compose config\` could not resolve: check the plan.`);
  }

  const c = interpolate(parseYaml(text) || {}, (k) => dotenv.get(k), unresolved);
  if (unresolved.size) plan.notes.push(`${file} uses ${[...unresolved].join(', ')}, not defined in .env: the variables that need them are listed as to set.`);
  return c;
}

// The hodifly.json the plan describes: settings the repository should carry with it.
function importHodiflyJson(plan) {
  const s = plan.settings;
  const j = {};
  if (s.mode) j.mode = s.mode;
  if (s.runtime) j.runtime = s.runtime;
  if (s.build_command !== undefined) j.build = s.build_command;
  if (s.output_directory) j.output = s.output_directory;
  if (s.docroot) j.docroot = s.docroot;
  if (s.startup) j.startup = s.startup;
  if (plan.persist.length) j.persist = plan.persist;
  // Only what the app cannot start without and that nothing sets by itself: the variables left to
  // you and the database settings. A missing required name stops the deploy, so incidental
  // variables (APP_DEBUG, MOTD...) are not listed.
  const req = [...plan.required, ...plan.dbVars].filter((k) => ENV_NAME.test(k) && !plan.buildOnly.has(k));
  if (req.length) j.env = { required: [...new Set(req)].sort() };
  return j;
}

function showPlan(plan, json) {
  const s = plan.settings;
  const src = [plan.compose && `${plan.compose}${plan.service ? ' (service ' + plan.service + ')' : ''}`, plan.dockerfile].filter(Boolean).join(', ');
  console.log(`Read: ${src || plan.image}\n`);
  if (plan.blockers.length) {
    for (const b of plan.blockers) console.log(`  x ${b}`);
    console.log('');
    return;
  }
  const rows = [['mode', s.mode], ['runtime', s.runtime], ['build command', s.build_command], ['output directory', s.output_directory],
    ['web root (php)', s.docroot], ['startup file', s.startup], ['persist', plan.persist.join(', ')]].filter(([, v]) => v);
  for (const [k, v] of rows) console.log(`  ${k.padEnd(18)} ${v}`);
  if (!s.build_command && s.mode !== 'static') console.log(`  ${'build command'.padEnd(18)} (none: Hodifly installs dependencies itself)`);

  const runtimeVars = [...plan.env.keys()].filter((k) => !plan.buildOnly.has(k));
  const buildVars = [...plan.env.keys()].filter((k) => plan.buildOnly.has(k));
  console.log('');
  if (runtimeVars.length) console.log(`  variables          ${runtimeVars.join(', ')}`);
  if (buildVars.length) console.log(`  build-only         ${buildVars.join(', ')}`);
  for (const d of plan.databases) console.log(`  database           ${d.engine} "${d.name}" (replaces service ${d.service}; DATABASE_URL and DB_* set for you)`);
  if (plan.dbVars.size) console.log(`  from the database  ${[...plan.dbVars].join(', ')}`);
  if (plan.required.size) console.log(`  to set yourself    ${[...plan.required].join(', ')}`);
  for (const w of plan.warnings) console.log(`\n  ! ${w}`);
  for (const n of plan.notes) console.log(`\n  - ${n}`);
  console.log('');
  console.log('hodifly.json:');
  console.log(JSON.stringify(json, null, 2).replace(/^/gm, '  '));
  console.log('');
}

// Values for the app's own database variables, once the database exists. By suffix, so MYSQL_HOST,
// PGPASSWORD or DATABASE_URL end up with the matching piece.
function dbVarValue(k, created, engine) {
  const e = DB_ENGINES[engine];
  if (/(URL|URI|DSN)$/.test(k)) return created.env.DATABASE_URL;
  if (/HOST(NAME)?$/.test(k)) return 'localhost';
  if (/PORT$/.test(k)) return String(e.port);
  if (/(USER|USERNAME)$/.test(k)) return created.user;
  if (/(PASSWORD|PASS)$/.test(k)) return created.password;
  if (/CONNECTION$/.test(k)) return e.connection;
  if (/(NAME|DATABASE|DB)$/.test(k)) return created.db;
  return null;
}

async function cmdImport(args, opts) {
  const dir = path.resolve(args[0] || '.');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new ApiError(`${dir} is not a folder.`);
  const creating = !!opts.domain;
  if (creating && wantJson()) throw new ApiError('--json only prints the plan: drop --domain to get it as JSON, or drop --json to create the project.');
  if (creating && !opts.repo && !opts.push) throw new ApiError('with --domain, say where the code comes from: --repo O/R or --push.');

  const plan = importPlan(dir, opts);
  const json = importHodiflyJson(plan);

  if (wantJson()) {
    console.log(JSON.stringify({
      dir: plan.dir, app_dir: plan.appDir, compose: plan.compose, service: plan.service, dockerfile: plan.dockerfile,
      settings: plan.settings, persist: plan.persist,
      env: Object.fromEntries([...plan.env.keys()].map((k) => [k, plan.buildOnly.has(k) ? 'build-only' : 'build + app'])),
      required: [...plan.required], from_database: [...plan.dbVars], databases: plan.databases,
      warnings: plan.warnings, notes: plan.notes, blockers: plan.blockers, hodifly_json: json,
    }, null, 2));
    if (plan.blockers.length) process.exitCode = 1;
    return;
  }
  showPlan(plan, json);
  if (plan.blockers.length) throw new ApiError('nothing created: Hodifly cannot run this project as it is.');

  const jsonPath = path.join(plan.appDir, 'hodifly.json');
  const writeJson = () => {
    if (!Object.keys(json).length) return;
    if (fs.existsSync(jsonPath) && !opts.force) {
      console.log(`hodifly.json already exists: left as it is (--force replaces it).`);
      return;
    }
    fs.writeFileSync(jsonPath, JSON.stringify(json, null, 2) + '\n');
    console.log(`Wrote ${path.relative(process.cwd(), jsonPath) || 'hodifly.json'}. Commit it: the repository then carries these settings to every deploy.`);
  };

  if (opts.dry_run) return console.log(creating ? 'Dry run: nothing written, nothing created.' : 'Dry run: nothing written.');
  if (!creating) {
    writeJson();
    console.log(`\nNext: ${PROG} import --domain example.com --repo my-org/my-app   (or --push)`);
    console.log(`      creates the project, its variables${plan.databases.length ? ' and its database' : ''}. Add --dry-run to only look.`);
    return;
  }

  if (!opts.yes) {
    if (!process.stdin.isTTY) throw new ApiError('add --yes to create the project when not on a terminal.');
    const what = [`project on ${opts.domain}`, plan.env.size && `${plan.env.size} variable(s)`,
      plan.databases.length && `${plan.databases.length} database(s)`].filter(Boolean).join(', ');
    if (!(await confirm(`Write hodifly.json and create ${what}? [y/N] `))) return console.log('Nothing written, nothing created.');
  }
  writeJson();

  const cfg = readConfig();
  const { profile } = pick(cfg, opts, opts.domain, { asProject: false });

  // An app in a sub-folder of the repository is a monorepo package.
  const send = { domain: opts.domain };
  const top = spawnSync('git', ['-C', plan.appDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  const rootDir = top.status === 0 ? path.relative(top.stdout.trim(), plan.appDir) : '';
  if (rootDir && !rootDir.startsWith('..')) send.root_directory = rootDir;
  for (const k of ['mode', 'runtime', 'build_command', 'output_directory', 'docroot', 'startup']) {
    if (plan.settings[k] !== undefined) send[k] = plan.settings[k];
  }
  if (plan.persist.length) send.persist = plan.persist.join('\n');
  for (const k of ['directory', 'name', 'branch']) if (typeof opts[k] === 'string') send[k] = opts[k];
  if (opts.push) send.source = 'push'; else send.repo = opts.repo;

  const out = await call(profile, 'create_project', send);
  const project = (out && (out.id || out.name)) || null;
  if (!project) throw new ApiError(`the project was created but the server did not say its id. Run: ${PROG} projects`);
  const label = out.name || project;
  console.log(`Project ${label} created on ${opts.domain}.`);

  // Everything else says what is left when a step fails: the project exists by then.
  try {
    if (plan.env.size) {
      const vars = Object.create(null);
      const flags = Object.create(null);
      for (const [k, v] of plan.env) { vars[k] = v; if (plan.buildOnly.has(k)) flags[k] = true; }
      const send2 = { project, vars: JSON.stringify(vars) };
      if (Object.keys(flags).length) send2.build_only = JSON.stringify(flags);
      await call(profile, 'set_env', send2);
      console.log(`Variables saved: ${plan.env.size}.`);
    }
    for (const [i, d] of plan.databases.entries()) {
      const created = await createDatabase(profile, d.name, d.engine);
      const vars = Object.create(null);
      if (i === 0) {
        Object.assign(vars, created.env);
        for (const k of plan.dbVars) {
          const v = dbVarValue(k, created, d.engine);
          if (v !== null) vars[k] = v; else plan.required.add(k);
        }
      }
      if (Object.keys(vars).length) await call(profile, 'set_env', { project, vars: JSON.stringify(vars) });
      console.log(`Database ${created.db} (${d.engine}) created${i === 0 ? ', its settings saved in the variables' : ''}.`);
      console.log(`  Bring the data over: docker compose exec ${d.service} ${d.engine === 'mysql' ? 'mysqldump -u root -p ' + d.name : 'pg_dump -U postgres ' + d.name} > dump.sql,`);
      console.log(`  then import dump.sql with ${d.engine === 'mysql' ? 'phpMyAdmin' : 'phpPgAdmin'} in cPanel.`);
    }
  } catch (e) {
    throw new ApiError(`the project exists, but setting it up stopped: ${e.message}\n  Finish with ${PROG} env / ${PROG} db, then ${PROG} deploy ${label}`);
  }

  if (cfg.profiles[profile.name]) {
    await reindex(cfg.profiles[profile.name]);
    writeConfig(cfg);
  }

  if (plan.required.size) console.log(`Still to set before the app can run: ${[...plan.required].join(', ')}\n  ${PROG} env set KEY=VALUE ${label}`);
  console.log('');
  if (opts.push) {
    showPushHandover(out, label);
    if (fs.existsSync(jsonPath)) console.log(`\nCommit hodifly.json before you push.`);
  } else if (opts.deploy) {
    await startDeployment(profile, project);
  } else {
    console.log(`Commit and push hodifly.json, or deploy now: ${PROG} deploy ${label}`);
  }
}

function importUsage() {
  console.log(`${PROG} import - move a Docker project to Hodifly

  ${PROG} import [folder]                          read Dockerfile / docker-compose.yml, show the
                                                   plan and write hodifly.json
  ${PROG} import [folder] --domain D --repo O/R    ...and create the project, its variables and
  ${PROG} import [folder] --domain D --push        its databases (--push: no GitHub, you push to Hodifly)

Nothing runs Docker and nothing is built locally. What Hodifly does itself (web server, TLS,
installing dependencies) is left behind; what it cannot run (another language, system packages,
services such as Elasticsearch) is listed, never guessed. Variable values are never printed.

From docker-compose: the app service (the one built from this folder), its environment and
env_file, its build args (build-only), its volumes inside the app folder (persist), and a MySQL,
MariaDB or PostgreSQL service, which becomes a database on your account with DATABASE_URL and
DB_* set. Variables pointing at another container are listed for you to set. Bind mounts are
never persisted (they share a folder of your machine); \${VAR} comes from the .env next to the
compose file, never from your shell; env_file outside the folder is not read.

Options:
  --service NAME      the compose service that is the web app, when several are built here
  --file FILE         the compose file (default: compose.yaml, docker-compose.yml...)
  --dockerfile FILE   the Dockerfile, when it is not the service's or ./Dockerfile
  --target STAGE      the Dockerfile stage to read (default: the service's build.target, or the last)
  --mode, --runtime, --build-command, --output-directory, --docroot, --startup
                      override what was read
  --domain D          create the project on this domain (with --repo O/R or --push)
  --name N, --directory D, --branch B   as for "projects add"
  --deploy            with --repo: deploy right away
  --dry-run           show the plan, write nothing, create nothing
  --force             replace an existing hodifly.json
  --yes               no confirmation (required when not on a terminal)
  --json              the plan as JSON (values never included; not with --domain)`);
}

function need(v, msg) {
  if (!v) throw new ApiError(msg);
  return v;
}

// ---------------------------------------------------------------------------------------------
// argument parsing
// ---------------------------------------------------------------------------------------------

// --flag value, or --flag on its own for a switch. Dashes become underscores, so --root-directory
// arrives as root_directory: the name the API uses. The SWITCHES never take a value, so a
// positional after them stays a positional (`env --show my-site`, `ls --prod my-site`).
const SWITCHES = new Set(['show', 'build_only', 'deploy', 'replace', 'yes', 'prod', 'production', 'push', 'dry_run', 'force']);

function parse(argv) {
  const args = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') continue;
    if (a.startsWith('--')) {
      const key = a.slice(2).replace(/-/g, '_');
      if (SWITCHES.has(key)) { opts[key] = true; continue; }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { opts[key] = next; i++; } else { opts[key] = true; }
    } else {
      args.push(a);
    }
  }
  return { args, opts };
}

function usage() {
  console.log(`${PROG} ${VERSION} - deploy from git on cPanel

  ${PROG} login                                sign in to a cPanel account and save it
  ${PROG} profiles                             list the accounts you are signed in to
  ${PROG} use <profile>                        choose the default account
  ${PROG} refresh                              re-read which projects and domains each account has
  ${PROG} logout [profile]                     forget an account

  ${PROG} projects                             list your projects and their status
  ${PROG} projects add --repo O/R --domain D   set up a new project from a repository
  ${PROG} projects add --push --domain D       ... or from nothing: you push the code to Hodifly
  ${PROG} remote <project>                     the address to push to, and the push tokens
  ${PROG} token <project> [--revoke ID]        a new push token (shown once), or revoke one
  ${PROG} projects set <project> --startup F   change settings on an existing project
  ${PROG} deploy <project>                     build and publish the current branch head
  ${PROG} ls <project> [--prod]                list deployments, newest first
  ${PROG} rollback <project> <deployment>      re-point the site at an earlier deployment
  ${PROG} logs <project> [deployment]          build output (defaults to the newest deployment)
  ${PROG} remove <project>                     delete the project (files on disk are kept)

  ${PROG} env [project] [--show]               the project's environment variables
  ${PROG} env set KEY=VALUE [project]          add or change one (KEY=- reads it from stdin)
  ${PROG} env unset KEY [project]              remove one
  ${PROG} env edit [project]                   edit them all in $EDITOR, review, apply
  ${PROG} env import FILE | export [project]   load or write a .env file
                                               (${PROG} env --help for the details)

  ${PROG} db                                   MySQL and PostgreSQL databases of the account
  ${PROG} db create NAME [--project P]         database + user + privileges, settings into P
                                               (${PROG} db --help for the details)

  ${PROG} import [folder]                      read a Dockerfile / docker-compose.yml: the plan
                                               and a hodifly.json
  ${PROG} import --domain D --repo O/R|--push  ...and create the project, variables, databases
                                               (${PROG} import --help for the details)

<project> is a project name or its id. With several accounts signed in, the project or domain name
picks the right server on its own; add --profile <name> when you want to be explicit.

Options for "projects add", named as Vercel names them:
  --repo O/R            the git repository                       (required, unless --push)
  --push                no repository: Hodifly hosts one on git.hodifly.app and you push to it;
                        the first push detects the framework and deploys
  --name N              name of a --push project                 (default: from the domain)
  --domain D            the domain on your account to publish to (required)
  --directory D         subfolder under that domain, e.g. blog
  --branch B            branch to deploy      (default: the repository's own)
  --root-directory D    folder to build from in a monorepo
  --build-command CMD   build command
  --output-directory D  static sites: the folder the build writes into
  --framework F         framework, when detection should not decide
  --runtime R           node:22, php:8.3, python:3.12, ruby:3.3, none
  --mode M              static | node | python | php | ruby
  --docroot DIR         php: the front-controller folder (public)
  --startup FILE        node/python: the entry file Passenger runs (server.js, dist/main.js)
  --previews            build a preview URL for each pull request
  --rebuild-every N     also rebuild on a timer: 0, 60, 1440, 10080 (minutes)

"projects set" takes the same settings, plus --autodeploy, --notify-success, --notify-failed,
--notify-email and --persist. Only what you name changes; everything else stays as it is. Give a
switch a value to turn it off (--previews 0), and an empty value to clear a field
(--build-command ""). The domain, the folder on the account and the repository cannot be changed
here: those belong to the installation, and a repository on a second domain is a second project.
A repo that carries a hodifly.json is simpler still - what it declares wins on every deploy.

Global:
  --profile NAME        act on that account
  --json                print the raw API response
  --help, --version

Accounts live in ${CONFIG_FILE} (owner-only). HODIFLY_HOST, HODIFLY_USER and HODIFLY_TOKEN
override it for a single command.`);
}

const COMMANDS = {
  login: cmdLogin, logout: cmdLogout, profiles: cmdProfiles, whoami: cmdProfiles,
  use: cmdUse, refresh: cmdRefresh,
  projects: cmdProjects, project: cmdProjects, create: cmdCreate, new: cmdCreate,
  deploy: cmdDeploy, redeploy: cmdDeploy,
  ls: cmdLs, list: cmdLs, deployments: cmdLs,
  rollback: cmdRollback,
  logs: cmdLogs, log: cmdLogs,
  remove: cmdRemove, rm: cmdRemove, delete: cmdRemove,
  remote: cmdRemote, tokens: cmdRemote, token: cmdToken,
  env: cmdEnv,
  db: cmdDb, database: cmdDb, databases: cmdDb,
  import: cmdImport, 'from-docker': cmdImport,
};

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === 'env' && (argv.includes('--help') || argv.includes('-h'))) return envUsage();
  if (/^(db|databases?)$/.test(argv[0] || '') && (argv.includes('--help') || argv.includes('-h'))) return dbUsage();
  if (/^(import|from-docker)$/.test(argv[0] || '') && (argv.includes('--help') || argv.includes('-h'))) return importUsage();
  if (argv.includes('--help') || argv.includes('-h') || argv.length === 0) return usage();
  if (argv.includes('--version')) return console.log(`${PROG} ${VERSION}`);

  const { args, opts } = parse(argv);
  const cmd = args.shift();
  const fn = COMMANDS[cmd];
  if (!fn) {
    console.error(`${PROG}: unknown command "${cmd}"`);
    console.error(`Try '${PROG} --help'.`);
    process.exit(2);
  }
  await fn(args, opts);
}

main().catch((e) => {
  console.error(`${PROG}: ${e instanceof ApiError ? e.message : (e && e.stack) || e}`);
  process.exit(1);
});
