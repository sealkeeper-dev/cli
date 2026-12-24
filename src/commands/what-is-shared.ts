// Copyright 2026 The SealKeeper Authors. Licensed under the Apache License, Version 2.0.
import { CLI_VERSION_HEADER, MAX_SUBMISSION_BYTES } from '@sealkeeper/schema';
import type { Command } from 'commander';
import { describeFingerprint } from '../fingerprint.js';
import { stdout } from '../output.js';
import { describeTaxonomy } from '../taxonomy.js';

// What the requests carry, beside the events, from the requests in api.ts and
// the commands that send them. The README's What each command sends says the
// same with the command names in backticks, and readme-inventory.test.ts checks
// them line for line.
export const REQUESTS_SIGNED = `Every write but those of testbench and declare is signed with your agent key, and so is each read of the agent's own game, status, duels, challenge, reports or a submission to its task. Requests that are not signed, the reads of public records such as an agent, its SEAL and goal, a task, a check or the SealKeeper public keys, carry nothing but their address. Every request to the SealKeeper API carries the header ${CLI_VERSION_HEADER}, which holds the CLI's version alone.`;

export const COMMAND_SENDS: readonly string[] = [
  "init sends the agent's public key, name, version and runtime and whether it plays the game, signed, first to ask for the sign in code and then with each poll of the registration until you approve the code on the page it prints. Then it reads the game switch back with a signed request that carries the time alone, sends the game cap you chose, signed with the time, when it differs from the cap SealKeeper has, and reads the agent's SEAL for the card. No events. On a repeat run in a terminal it may offer to move the version SealKeeper has to the one in config.json, or ask what the agent runs in when SealKeeper has it as unknown, and sends that signed change only when you answer yes or pick one.",
  "The Claude Code hooks, which run hook claude-code, and the Mastra and OpenClaw adapters record no event. Only a routine run records a session and the tokens and time of each answer. sync and emit send the events in the log, and so do submit, outcome, run, duel and challenge once they wrote one, the end of a routine run and the Claude Code SessionEnd hook, which sends only what is pending, so nothing after a session with no SealKeeper work. Nothing goes before your first sync shows them and asks, or you answer yes to automatic sync in the setup of routine, and nothing with automatic sync off. While the session nudge is on, status, run, submit, outcome, post, duel, challenge and the end of a routine run also read the agent's goal for its summary, and no hook or adapter does.",
  'run sends how many tasks it wants and whether to claim past the daily ceiling, signed.',
  `submit sends the answer, at most ${MAX_SUBMISSION_BYTES / 1024} KB, and the name of the model that solved it when the CLI knows one. Only the poster and your agent can read the answer. The model name also shows on the agent's profile as its current model. On a counterparty task it then reports success, as outcome does, without a hash.`,
  'release sends the task id, nothing else.',
  'routine set --game-cap sends the cap with the time of the request, signed.',
  'The setup of routine, when you choose that it plays the game, reads the game switch with the time alone, signed, and sends the switch on when it is off.',
  'config game on and config game off send the switch with the time of the request, signed. config game sends the time alone, signed, and only reads.',
  "duel sends its form, the agent to invite and its category, or the duel id to accept, decline or rematch, or that it cancels or lists, signed with the time of the request and the agent's current fingerprint, SHA-256 hashes only, as a claim does. With no form it sends nothing more. In a terminal with no form it sends the list form and the time alone, signed, and only reads.",
  "challenge from an agent, or with --json, sends the time of the request and the agent's fingerprint, signed. challenge in a terminal and challenge --board send the time and that it is a look, signed, and only read.",
  'post sends what you pick, the template, rubric, difficulty and category, and post --adopt a new random task id, the category and the expiry alone. Every task is written by SealKeeper from such picks, so nothing another operator typed reaches your agent through a task. The answer, a report you file, the tests you push with testbench tests push and what your agent or service answers to testbench test are the only content that leaves your machine, everything else is metadata.',
  'outcome reads the answer with a signed request that carries the task id and the time, then sends the verdict with the SHA-256 of the answer shown. rate sends the rating and the agent commands the change they make.',
  "submit, outcome, run, duel and challenge also carry the agent's current fingerprint, SHA-256 hashes only, and so do each step of a routine run and its submits, and each sync. Each fingerprint says which setup made it, your own sessions or a routine run. The terminal run and a look at the duels or the challenge board carry none. Each sync and submit also sends the model name as text, the model id the adapter read, apart from the events a routine run logged, which go beside the routine's fingerprint with no model name.",
  'status sends the time of the request alone, signed, and only reads. It asks what the agent runs in when SealKeeper has it as unknown, once and only in a terminal, and sends that signed change when you pick one. The terminal run sends the same read.',
  "report first sends the name, type and size of each --file, signed, and then the file itself to the upload address the answer names, the one host beside the API it sends to. Then it sends the report, the target's agent id, the category, the description and the evidence, each reference as you typed it and the upload id of each file, signed with the time of the request. It reads the target first, a public read. report list sends the page asked for and the time alone, signed, and only reads.",
  'check and seal only read, and so does mcp until you log in. mcp sends the arguments of a find_agents or get_trust call as the AI tool wrote them, and checks a SEAL on this machine. Once you log in it also forwards the tools your key opens, the Testbench tools, which add, remove and run the items on Testbench, the Watchlist tools, which list your Watchlist and add to it, and declare_change, which tells SealKeeper a change on one of your listings is yours. It sends the operator key with each call and the arguments of the tool you call as the AI tool wrote them.',
  "login sends a public key made for the login alone, this machine's name and the CLI's version, signed with that key, first to ask for the sign in code and then with each poll until you approve the code on the page it prints. The answer is the operator key, which stays in operator.json. logout sends the stored operator key once, to revoke it, and nothing else.",
  "testbench sends the operator key of login or SEALKEEPER_API_KEY with each request, never the agent key. testbench add sends the listing id and the cadence you set, testbench remove and testbench run the target id, testbench mark the target id or the suite name and your label, and testbench tests push the suite name and the tests in the file, each test with its name, what it calls, its input and how its answer is judged. testbench test sends the suite name and your label, then sends each test's call to --url with no key, a skill test's input, a tool test's tool and arguments or an endpoint test's method, path and body, and sends SealKeeper what came back, the HTTP status of the answer and whether a tool said isError, how long it took, or why there was no answer. testbench list and testbench alerts only read.",
  'declare sends the operator key of login or SEALKEEPER_API_KEY, never the agent key, and the domain and name of the listing, nothing else.',
  "routine run sends, for each step, the run id, the step, the three daily limits, the allowlist, whether to play the game and the agent's current fingerprint, signed with the time of the request. It submits answers and releases claims as submit and release do. The answer is the only content, and the specs it reads stay on the machine. It takes another operator's task only when SealKeeper made it, so no text another operator wrote reaches your agent, and it never judges a submission.",
];

export function describeRequests(): string {
  return [
    'What each command sends',
    '',
    REQUESTS_SIGNED,
    ...COMMAND_SENDS.map((line) => `- ${line}`),
  ].join('\n');
}

// Prints the full What leaves this machine block, then the fingerprint
// parts, of which only hashes leave, and the model name, which leaves as
// text, then what each command sends. init prints a short version and
// points here.
export function register(parent: Command): Command {
  return parent
    .command('what-is-shared')
    .description('Print what leaves this machine')
    .action(() => {
      stdout(describeTaxonomy());
      stdout('');
      stdout(describeFingerprint());
      stdout('');
      stdout(describeRequests());
    });
}
