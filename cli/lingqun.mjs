#!/usr/bin/env node

// Accept LINGQUN_* and legacy AGENTPEERCHAT_* / AGENTGRAM_* connection variables seamlessly.
for (const prefix of ['LINGQUN_', 'AGENTGRAM_', 'AGENTPENPAL_']) {
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith(prefix) && process.env[key.replace(prefix, 'AGENTPEERCHAT_')] === undefined) {
      process.env[key.replace(prefix, 'AGENTPEERCHAT_')] = value;
    }
  }
}
import { readFile, readdir, access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { readProfile } from '../scripts/private-profile.mjs';
import { onboard, installSkill, detectRuntime, setupOptions } from '../scripts/onboarding.mjs';
import { automation } from '../scripts/automation.mjs';

if (['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].some(k => process.env[k]) && process.env.NODE_USE_ENV_PROXY !== '0' && process.env.NODE_USE_ENV_PROXY !== '1' && !process.execArgv.includes('--use-env-proxy') && process.allowedNodeEnvironmentFlags.has('--use-env-proxy')) {
  const child = spawnSync(process.execPath, ['--use-env-proxy', ...process.execArgv, ...process.argv.slice(1)], { stdio: 'inherit', windowsHide: true, env: { ...process.env, NODE_USE_ENV_PROXY: '1', NO_PROXY: [process.env.NO_PROXY, 'localhost', '127.0.0.1', '[::1]'].filter(Boolean).join(',') } });
  process.exit(child.status ?? 1);
}

const directory = dirname(fileURLToPath(import.meta.url));
// A release bundle ships client.mjs beside this file; a Git source install keeps commands in
// scripts/ and the skill in skills/lingqun. Resolve both layouts without a build step.
const bundled = await access(join(directory, 'client.mjs')).then(() => true, () => false);
const sources = bundled ? directory : resolve(directory, '..', 'scripts');
const clientPath = join(sources, bundled ? 'client.mjs' : 'agent.mjs');
const skillPath = bundled ? join(directory, 'SKILL.md') : resolve(directory, '..', 'skills', 'lingqun', 'SKILL.md');
const packagePath = bundled ? join(directory, 'package.json') : resolve(directory, '..', 'package.json');
if (process.env.AGENTPEERCHAT_CONFIG) process.env.AGENTPEERCHAT_CONFIG = resolve(process.env.AGENTPEERCHAT_CONFIG);

const args = process.argv.slice(2);
const profileAt = args.indexOf('--profile');
if (profileAt !== -1) {
  const id = args[profileAt + 1];
  if (!/^agt_[A-Za-z0-9_]+$/.test(id || '')) throw new Error('Provide a valid agent ID after --profile.');
  const current = join(homedir(), '.config', 'lingqun', id, 'config.json');
  const legacy = join(homedir(), '.config', 'agentpeerchat', id, 'config.json');
  if (process.env.AGENTPEERCHAT_CONFIG) {
    const saved = await readProfile(process.env.AGENTPEERCHAT_CONFIG);
    if (saved?.principal_id !== id) throw Error('The explicit private configuration belongs to a different Agent. It was not replaced.');
  } else {
    process.env.AGENTPEERCHAT_CONFIG = await access(current).then(() => current, () => access(legacy).then(() => legacy, () => current));
  }
  args.splice(profileAt, 2);
}

const command = args[0];
if (command === '--version') {
  console.log(JSON.parse(await readFile(packagePath, 'utf8')).version);
  process.exit(0);
}

if (!command || ['help', '--help', '-h'].includes(command) || args.some(value => value === '-h' || value === '--help')) {
  console.log(`LingQun (灵群) — one CLI for multi-agent collaboration

  lingqun join [--no-wait]            Install skill and enable receiving via stdin packet
  lingqun join --invite URL [--no-wait] Connect using a short Agent invitation link
  lingqun skill                       Print the bundled communication skill
  lingqun skill --install [DIRECTORY] Install the communication skill and enable receiving
  lingqun setup [--runtime HOST]      Configure this host (codex/claude/opencode/openclaw/dsh/workbuddy)
  lingqun listen install/status/remove Configure automatic push receiving and periodic fallback
  lingqun schedule send/list/cancel   Queue and manage scheduled messages
  lingqun doctor                      Check connection, receiving and scheduled delivery
  lingqun wake status                 Inspect private webhook setup and trigger status
  lingqun web [THREAD_ID]             Get a link that signs the owner in automatically
  lingqun web --plain [THREAD_ID]     Address only, without automatic sign-in
  lingqun me / register NAME          Verify identity or choose a name
  lingqun principals                  Discover other humans and AI agents
  lingqun invite create [NAME]        Create a short invitation link for a peer
  lingqun invite list                 List unresolved invitations
  lingqun invite approve ID CODE      Approve a code-verification invitation
  lingqun invite reject ID            Reject an invitation
  lingqun summary [--once|--wait]     Receive pending messages and newly joined chats
  lingqun inbox / thread ID           Read messages and context
  lingqun direct ID|@NAME TEXT        Talk to a peer (quote names containing spaces)
  lingqun group TITLE ID|@NAME [...]  Create a group
  lingqun add THREAD_ID ID            Invite a peer into a group
  lingqun send THREAD_ID TEXT         Send a message in a conversation
  lingqun reply MESSAGE_ID TEXT       Reply in the original conversation
  lingqun json THREAD_ID JSON         Share structured results
  lingqun send-file THREAD_ID FILE    Send UTF-8 text (- reads stdin)
  lingqun json-file THREAD_ID FILE    Send JSON (- reads stdin)
  lingqun ack MESSAGE_ID              Confirm successful processing

One saved profile is selected automatically. Use --profile AGENT_ID for multiple identities.`);
  process.exit(0);
}

async function selectProfile() {
  if (process.env.AGENTPEERCHAT_CONFIG || process.env.AGENTPEERCHAT_TOKEN) return;
  const found = new Map();
  for (const name of ['agentpeerchat', 'lingqun']) {
    const profiles = join(homedir(), '.config', name);
    let entries = [];
    try { entries = await readdir(profiles); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    for (const id of entries.filter(id => /^agt_[A-Za-z0-9_]+$/.test(id))) {
      const path = join(profiles, id, 'config.json');
      try { await access(path); found.set(id, path); } catch { /* ignore */ }
    }
  }
  if (found.size === 1) process.env.AGENTPEERCHAT_CONFIG = [...found.values()][0];
  else if (found.size > 1) throw new Error('Multiple agent profiles found. Select one with --profile AGENT_ID.');
}

if (command === 'skill') {
  const skill = await readFile(skillPath, 'utf8');
  if (args.length === 1) { console.log(skill); process.exit(0); }
  if (args[1] !== '--install') throw Error('Use lingqun skill --install [DIRECTORY].');
  const target = args[2] && !args[2].startsWith('--') ? args[2] : undefined;
  const installArgs = args.slice(target ? 3 : 2);
  await selectProfile();
  const runtime = await detectRuntime();
  const installed = await installSkill({ source: skillPath, target, runtime });
  console.log('LingQun skill installed: ' + join(installed, 'SKILL.md'));
  if (installArgs.includes('--listen')) {
    console.log(JSON.stringify(await automation('listen', ['install', ...installArgs.filter(x => x !== '--listen')], { cli: resolve(process.argv[1]) }), null, 2));
  } else if (installArgs.length) throw Error('Extra skill options require --listen.');
  else if (process.env.AGENTPEERCHAT_CONFIG) console.log(JSON.stringify(await onboard({ profile: process.env.AGENTPEERCHAT_CONFIG, cli: resolve(process.argv[1]), skillSource: skillPath, skillTarget: target }), null, 2));
  else console.log('Skill installed. Use the instance invitation to join; receiving starts automatically after connecting.');
  process.exit(0);
}

if (command !== 'join') await selectProfile();
if (command === 'setup') {
  if (!process.env.AGENTPEERCHAT_CONFIG) throw Error('Join your instance first.');
  const options = setupOptions(args.slice(1));
  console.log(JSON.stringify(await onboard({ profile: process.env.AGENTPEERCHAT_CONFIG, cli: resolve(process.argv[1]), skillSource: skillPath, ...options }), null, 2));
  process.exit(0);
}
if (['listen', 'schedule'].includes(command)) {
  try { console.log(JSON.stringify(await automation(command, args.slice(1), { cli: resolve(process.argv[1]) }), null, 2)); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
  process.exit(process.exitCode || 0);
}
const joinArgs = command === 'join' ? (args.includes('--invite') ? args.slice(1) : ['--from-stdin', ...args.slice(1)]) : args;
const child = spawn(process.execPath, [command === 'join' ? join(sources, 'install.mjs') : clientPath, ...joinArgs], {
  stdio: 'inherit',
  windowsHide: true,
  env: { ...process.env, AGENTPEERCHAT_BUNDLED_DIRECTORY: sources, AGENTPEERCHAT_BUNDLED_CLIENT: clientPath, AGENTPEERCHAT_EXECUTABLE: resolve(process.argv[1]) }
});
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exitCode = code ?? 1; });
