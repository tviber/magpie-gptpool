import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  acquirePoolAccount,
  markPoolCooldown,
  orderPoolAccounts,
  releasePoolAccount,
  resetPoolScheduler,
} from "../lib/pool-scheduler.mjs";
import { accountSlotTag } from "../lib/pool-account.mjs";

const seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const accounts = [
  { email: "a@example.com", password: "p", totp: seed, accessToken: "a" },
  { email: "b@example.com", password: "p", totp: seed, accessToken: "b" },
  { email: "c@example.com", password: "p", totp: seed, accessToken: "c" },
];

test("balanced scheduling rotates requests fairly across healthy accounts", () => {
  resetPoolScheduler();
  const used = [];
  for (let i = 0; i < 6; i++) {
    const account = orderPoolAccounts(accounts, { balanced: true })[0];
    used.push(account.email);
    acquirePoolAccount(account);
    releasePoolAccount(account);
  }
  assert.deepEqual(new Set(used.slice(0, 3)), new Set(accounts.map((item) => item.email)));
  assert.deepEqual(new Set(used.slice(3)), new Set(accounts.map((item) => item.email)));
});

test("concurrent work prefers idle accounts and cooled accounts go last", () => {
  resetPoolScheduler();
  acquirePoolAccount(accounts[0]);
  assert.equal(orderPoolAccounts(accounts, { balanced: true })[0].email, accounts[1].email);
  releasePoolAccount(accounts[0]);

  markPoolCooldown(accounts[1], 120);
  const ordered = orderPoolAccounts(accounts, { balanced: true });
  assert.equal(ordered.at(-1).email, accounts[1].email);
});

test("balanced scheduling does not sticky-route through the preferred account", () => {
  resetPoolScheduler();
  const preferredSlot = accountSlotTag(accounts[1].email);
  const used = [];
  for (let i = 0; i < 3; i++) {
    const account = orderPoolAccounts(accounts, { balanced: true, preferredSlot })[0];
    used.push(account.email);
    acquirePoolAccount(account);
    releasePoolAccount(account);
  }
  assert.deepEqual(new Set(used), new Set(accounts.map((item) => item.email)));
});

test("unbalanced routing keeps the preferred account first across requests", () => {
  resetPoolScheduler();
  const preferredSlot = accountSlotTag(accounts[1].email);
  for (let i = 0; i < 4; i++) {
    const account = orderPoolAccounts(accounts, { balanced: false, preferredSlot })[0];
    assert.equal(account.email, accounts[1].email);
    acquirePoolAccount(account);
    releasePoolAccount(account);
  }
});

test("cooldown overrides preferred routing until the account recovers", () => {
  resetPoolScheduler();
  const preferredSlot = accountSlotTag(accounts[1].email);
  markPoolCooldown(accounts[1], 120);
  assert.notEqual(
    orderPoolAccounts(accounts, { balanced: false, preferredSlot })[0].email,
    accounts[1].email,
  );
});
