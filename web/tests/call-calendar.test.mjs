import test from "node:test";
import assert from "node:assert/strict";
import { calendar, move, destinations } from "../calls.mjs";

const contact = (id, fields = {}) => ({id, full_name: "Test " + id, ...fields});
const slot = (id, day, base = "/") => ({id, day, base});
const ids = rows => rows.map(r => r.p.id);
const dates = rows => rows.map(r => r.day);
const today = "2027-03-27";

test("missed days roll forward in order across daylight saving time", () => {
  const people = [contact(1), contact(2), contact(3)];
  const rows = calendar(people, [slot(3,"2027-03-24"), slot(1,"2027-03-26"), slot(2,today)], today);
  assert.deepEqual(ids(rows), [3,1,2]);
  assert.deepEqual(dates(rows), [today, "2027-03-28", "2027-03-29"]);
});

test("dragging both ways shifts intervening names and preserves calendar slots", () => {
  const rows = [1,2,3,4].map(id => ({p:contact(id), day:"2027-04-0"+id}));
  const moved = move(rows,2,0);
  assert.deepEqual(ids(moved), [3,1,2,4]);
  assert.deepEqual(dates(moved), dates(rows));
  assert.deepEqual(move(moved,0,2), rows);
});

test("a logged one-off leaves the list and a logged recurring call gets its next date", () => {
  const people = [contact(1,{last_call:today}), contact(2,{last_call:today,call_every_days:7,call_due_on:"2027-04-03"})];
  assert.deepEqual(dates(calendar(people,[slot(1,today),slot(2,"2027-03-28","/7")],today)), ["2027-04-03"]);
});

test("manual order survives reload until the cadence changes", () => {
  const p = contact(1,{call_every_days:10,call_due_on:"2027-04-06"});
  assert.deepEqual(dates(calendar([p],[slot(1,today,"/10")],today)), [today]);
  assert.deepEqual(dates(calendar([p],[slot(1,today,"/5")],today)), ["2027-04-06"]);
});

test("a new recurring call respects reserved dates and excludes deceased people and agents", () => {
  const people = [contact(1,{call_due_on:today,call_every_days:14}),contact(2),contact(3,{deceased:true}),contact(4,{kind:"agent"})];
  const rows = calendar(people, [2,3,4].map(id=>slot(id,today)), today);
  assert.deepEqual(ids(rows), [2,1]);
  assert.deepEqual(dates(rows), [today,"2027-03-28"]);
});

test("a linked device ID, group or malformed number cannot start a call", () => {
  for (const value of ["12025550100@lid","12025550100@g.us","12025550100","+1;123","javascript:alert(1)"]) {
    assert.deepEqual(destinations([{kind:"whatsapp",value}]), {});
  }
});

test("prefer verified WhatsApp over a second phone and drop a stale preference", () => {
  const phone = {kind:"phone", value:"+1 (202) 555-0100"};
  const alternate = {kind:"whatsapp",value:"12025550101@c.us"};
  const choice = {number:"12025550100",wa:true};
  assert.deepEqual(destinations([phone,alternate],choice), {tel:"tel:+12025550100",wa:"https://wa.me/12025550100"});
  assert.deepEqual(destinations([alternate],choice), {tel:"tel:+12025550101",wa:"https://wa.me/12025550101"});
  assert.deepEqual(destinations([phone]), {tel:"tel:+12025550100",wa:null});
});
