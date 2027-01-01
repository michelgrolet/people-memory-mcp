import test from "node:test";
import assert from "node:assert/strict";
import { calendar, move, scheduleOnce, stopRecurring, destinations, searchPeople, withCadence } from "../calls.mjs";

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

test("directory search matches either name order and ignores accents and punctuation", () => {
  const people = [contact(1,{full_name:"Éloïse D’Aubigné"}),contact(2,{full_name:"Test Eloise"})];
  assert.deepEqual(searchPeople(people,"aubigne Eloise").map(p=>p.id), [1]);
  assert.deepEqual(searchPeople(people,"  ÉLOISE  ").map(p=>p.id), [1,2]);
  assert.deepEqual(searchPeople(people,"d-aub").map(p=>p.id), [1]);
  assert.deepEqual(searchPeople(people,"  "), []);
});

test("homonyms stay separate and non-callable entries stay out of search", () => {
  const directory = [contact(1),contact(2),contact(3,{kind:"agent"}),contact(4,{deceased:true})]
    .map(p => ({...p,full_name:"Alice Example"}));
  assert.deepEqual(searchPeople(directory,"Alice").map(p=>p.id), [1,2]);
});

test("adding a cadence keeps the one-off date until the next real call", () => {
  const p = withCadence(contact(1,{created_at:"2026-03-03T19:11:00Z"}),14);
  const items = [slot(1,"2027-04-04")];
  assert.equal(p.call_due_on,"2026-03-17");
  assert.deepEqual(dates(calendar([p],items,today)), ["2027-04-04"]);
  const called = withCadence({...p,last_call:"2027-04-04"},14);
  assert.deepEqual(dates(calendar([called],items,today)), ["2027-04-18"]);
});

test("a contact outside the queue gets a first date based on their last conversation", () => {
  const p = withCadence(contact(1,{last_call:"2027-03-20"}),9);
  assert.deepEqual(dates(calendar([p],[],today)), ["2027-03-29"]);
});

test("booking once reserves the day and shifts only consecutive occupied days", () => {
  const people = [1,2,3,4].map(id => contact(id));
  const rows = calendar(people, [slot(1,today),slot(2,"2027-03-28"),slot(3,"2027-03-31")],today);
  const items = scheduleOnce(rows,people[3],today);
  const booked = calendar(people,items,today);
  assert.deepEqual(ids(booked),[4,1,2,3]);
  assert.deepEqual(dates(booked),[today,"2027-03-28","2027-03-29","2027-03-31"]);
  people[3].last_call = today;
  assert.deepEqual(ids(calendar(people,items,today)),[1,2,3]);
  assert.equal(people[3].call_every_days,undefined);
});

test("choosing a new date moves the pending one-time call without duplicating it", () => {
  const person = contact(1,{last_call:"2027-03-01"});
  const booked = calendar([person],scheduleOnce([],person,today),today);
  const items = scheduleOnce(booked,person,"2027-04-04");
  assert.deepEqual(dates(calendar([person],items,today)),["2027-04-04"]);
});

test("a one-time call can be moved and removed independently of a recurring call", () => {
  const person = contact(1,{call_every_days:7,call_due_on:"2027-04-03"});
  const rows = calendar([person],[],today);
  const items = scheduleOnce(rows,person,today);
  const both = calendar([person],items,today);
  assert.deepEqual(dates(both),[today,"2027-04-03"]);
  assert.equal(move(both,0,1)[1].extra,true);
  const changed = scheduleOnce(both,person,"2027-04-10");
  assert.deepEqual(dates(calendar([person],changed,today)),["2027-04-03","2027-04-10"]);
  assert.deepEqual(dates(calendar([person],changed.filter(i => !i.extra),today)),["2027-04-03"]);
  assert.equal(person.call_every_days,7);
});


test("stop recurring clears its reserved date but preserves an extra call and other contacts", async () => {
  const p = contact(1,{call_every_days:7,call_due_on:"2027-04-03",last_call:"2027-03-27"});
  const extra = {id:1,day:"2027-04-10",extra:true};
  // The recurring date may have originated from a pre-cadence one-time call.
  const previous = {items:[slot(1,"2027-04-03",today+"/"),extra,slot(2,"2027-04-11")],locale:"fr"};
  let saved = previous;
  const writes = [];
  const result = await stopRecurring(p,previous,async next => {saved=next;},async (id,days) => {writes.push([id,days]);});
  assert.deepEqual(writes,[[1,7]]);
  assert.equal(result.call_every_days,null);
  assert.equal(result.call_due_on,null);
  assert.equal(result.last_call,today);
  assert.equal(saved.locale,"fr");
  assert.deepEqual(saved.items,[extra,previous.items[2]]);
  assert.deepEqual(dates(calendar([result,contact(2)],saved.items,today)),["2027-04-10","2027-04-11"]);
  assert.equal(p.call_every_days,7);
});

test("stop recurring without reservation writes only the cadence", async () => {
  const p = contact(1,{call_every_days:7,call_due_on:"2027-04-03"});
  const next = await stopRecurring(p,{items:[]},async () => {assert.fail("unexpected calendar write");},async () => {});
  assert.deepEqual(calendar([next],[],today),[]);
});

test("cadence conflict restores the original reservation", async () => {
  const p = contact(1,{call_every_days:7,call_due_on:"2027-04-03"});
  const previous = {items:[slot(1,"2027-04-04","/7")]};
  const writes = [];
  await assert.rejects(stopRecurring(p,previous,async next => {writes.push(next);},async () => {throw new Error("conflict");}),/conflict/);
  assert.deepEqual(writes,[{items:[]},previous]);
  assert.equal(p.call_every_days,7);
});

test("calendar conflict prevents clearing a cadence", async () => {
  const p = contact(1,{call_every_days:7,call_due_on:"2027-04-03"});
  await assert.rejects(stopRecurring(p,{items:[slot(1,today,"/7")]},async () => {throw new Error("order changed");},async () => {assert.fail("unexpected cadence write");}),/order changed/);
});
