const KEY = "call_calendar_v1";
const plusDay = iso => new Date(Date.parse(iso) + 86400000).toISOString().slice(0, 10);
const stamp = p => [p.last_call, p.call_every_days].join("/");

// A saved date belongs to one occurrence. A new conversation or cadence retires it.
// Slot arithmetic uses date-only UTC values, even across daylight saving changes.
export function calendar(people, items, today) {
  const saved = new Map(items.map(item => [item.id, item]));
  const rows = [];
  for (const p of people) {
    if (p.deceased || p.kind === "agent") continue;
    const item = saved.get(p.id);
    const current = item && item.base === stamp(p);
    if (!current && !p.call_due_on) continue;
    rows.push({ p, day: current ? item.day : p.call_due_on, reserved: !!current });
  }
  rows.sort((a,b) => a.day.localeCompare(b.day) || b.reserved - a.reserved ||
    a.p.full_name.localeCompare(b.p.full_name));
  let next = today;
  for (const row of rows) {
    if (row.day < next) row.day = next;
    next = plusDay(row.day);
  }
  return rows;
}

export function move(rows, from, to) {
  const order = rows.map(r => r.p);
  order.splice(to, 0, order.splice(from, 1)[0]);
  return rows.map(({ day }, i) => ({ day, p: order[i] }));
}

// WhatsApp linked-device IDs can look like international numbers. Only use a
// phone identifier, a phone JID or an explicit +number. Revalidate saved choices.
export function destinations(identifiers, preferred) {
  const numbers = new Map();
  for (const {kind, value} of identifiers) {
    const wa = kind === "whatsapp";
    if (wa && !/^\+|@(c\.us|s\.whatsapp\.net)$/.test(value)) continue;
    if (!wa && kind !== "phone") continue;
    const raw = value.replace(/@(c\.us|s\.whatsapp\.net)$/, "").replace(/[ ().-]/g, "");
    if (!/^\+?[1-9]\d{6,14}$/.test(raw)) continue;
    const n = raw.replace(/^\+/, "");
    numbers.set(n, wa || numbers.get(n) || false);
  }
  const phone = numbers.has(preferred?.number) ? preferred.number :
    [...numbers.keys()].find(n => numbers.get(n)) || numbers.keys().next().value;
  if (!phone) return {};
  const whatsapp = preferred?.number === phone ? preferred.wa : numbers.get(phone);
  return { tel: "tel:+" + phone, wa: whatsapp ? "https://wa.me/" + phone : null };
}

export async function showCalendar(root, { sb, esc, toast, localIso, fetchAll }) {
  const settings = () => sb.from("app_settings");
  const {data, error} = await settings().select("value,updated_at").eq("key", KEY).maybeSingle();
  if (error) throw error;
  let revision = data?.updated_at;
  let state = data ? JSON.parse(data.value) : {items: []};
  const fr = state.locale === "fr" || (!state.locale && navigator.language.startsWith("fr"));
  const t = (a,b) => fr ? a : b;
  const title = t("Appels", "Calls");
  const today = () => localIso(new Date());
  const ids = state.items.map(i => i.id).filter(Number.isSafeInteger);
  const fields = "id,full_name,kind,deceased,call_every_days,call_due_on,last_call";
  const result = await fetchAll(() => {
    const q = sb.from("person").select(fields);
    return (ids.length ? q.or("call_every_days.not.is.null,id.in.(" + ids.join(",") + ")")
      : q.not("call_every_days", "is", null)).order("id");
  });
  if (result.error) throw result.error;
  const people = result.data;
  const numbers = new Map();
  if (people.length) {
    const contacts = await fetchAll(() => sb.from("identifiers")
      .select("person_id,kind,value").in("kind", ["phone","whatsapp"])
      .in("person_id", people.map(p => p.id)).order("person_id").order("value"));
    if (contacts.error) throw contacts.error;
    for (const item of contacts.data) {
      if (!numbers.has(item.person_id)) numbers.set(item.person_id, []);
      numbers.get(item.person_id).push(item);
    }
  }

  const style = document.createElement("link");
  style.rel = "stylesheet";
  style.href = new URL("./calls.css", import.meta.url);
  document.head.append(style);
  document.title = title + " · People Memory";
  root.lang = t("fr","en");
  root.innerHTML = `<header><nav>
    <a class="btn btn-ghost" href="./">‹ Network</a>
    <a class="btn" href="./?cadences">${t("Fréquences et historique","Schedule & history")}</a>
  </nav></header>
  <div class="agenda">
    <h1>${title} <small></small></h1>
    <p>${t("Glisse la poignée pour changer de jour. Coche après l’appel.","Drag the handle to change days. Check off a call when done.")}</p>
    <ol></ol><div role="status" aria-live="polite"></div>
  </div>`;
  root.hidden = false;
  const list = root.querySelector("ol");
  const status = root.querySelector('[role="status"]');
  const date = (day, opts) => new Date(day + "T12:00:00").toLocaleDateString(t("fr-FR","en-GB"), opts);
  const short = day => date(day, { day:"numeric", month:"short" });
  let rows, busy = false, drag = null, renderedDay;
  const grip = '<svg width="20" height="28" viewBox="0 0 20 28" fill="currentColor" aria-hidden="true">' +
    [7,14,21].map(y => `<circle cx="7" cy="${y}" r="1.7"/><circle cx="14" cy="${y}" r="1.7"/>`).join("") + '</svg>';
  const call = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3h4l2 5-3 2q2 4 6 6l2-3 5 2v4q0 2-2 2C11 21 3 13 3 5q0-2 2-2Z"/></svg>';

  function render(items = state.items) {
    renderedDay = today();
    rows = calendar(people, items, renderedDay);
    root.querySelector("small").textContent = rows.length;
    list.innerHTML = rows.map(({p,day},i) => {
      const {tel,wa} = destinations(numbers.get(p.id) || [], state.routes?.[p.id]);
      const name = esc(p.full_name);
      const label = day === renderedDay ? t("Aujourd’hui","Today") :
        day === plusDay(renderedDay) ? t("Demain","Tomorrow") : date(day,{weekday:"short"});
      const contact = wa ? "WhatsApp" : tel ? t("Téléphone","Phone") : t("Numéro manquant","No number");
      const link = tel ? `<a class="contact" href="${wa || tel}" referrerpolicy="no-referrer">` : '<div class="contact">';
      const frequency = p.call_every_days ? t("tous les ","every ") + p.call_every_days + t(" j","d") : t("une fois","once");
      return `<li data-i="${i}" class="${day === renderedDay ? "now" : ""}">
        <time datetime="${day}">${label}<b>${short(day)}</b></time>
        <div class="entry">
          <button class="grip" aria-label="${t("Déplacer","Move")} ${name}" aria-keyshortcuts="ArrowUp ArrowDown">${grip}</button>
          ${link}<strong>${name}</strong><span class="${wa ? "wa" : ""}">${contact}</span><span class="frequency"> · ${frequency}</span>${tel ? "</a>" : "</div>"}
          ${wa ? `<a class="dial" href="${tel}" aria-label="${t("Téléphoner à","Phone")} ${name}">${call}</a>` : ""}
          <button class="done" aria-label="${t("Appel fait avec","Log call with")} ${name}"><svg class="icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="m7 12 3 3 7-7"/></svg></button>
          ${!p.call_every_days ? `<button class="remove" aria-label="${t("Retirer","Remove")} ${name}">×</button>` : ""}
        </div></li>`;
    }).join("");
    status.textContent = rows.length ? "" : t("Aucun appel prévu.","No calls scheduled.");
  }

  async function save(next) {
    const updated_at = new Date().toISOString();
    const changes = {value: JSON.stringify(next), updated_at};
    const query = revision ? settings().update(changes).eq("key", KEY).eq("updated_at", revision)
      : settings().insert({key: KEY, ...changes});
    const result = await query.select("updated_at").maybeSingle();
    if (result.error || !result.data) throw new Error(t("Ordre non enregistré. Recharge la page.","Order not saved. Reload the page."));
    revision = result.data.updated_at;
    state = next;
  }
  async function change(action) {
    if (busy) return;
    busy = true;
    root.setAttribute("aria-busy","true");
    try { await action(); }
    catch (e) { render(); status.textContent = e.message; toast(e.message,"err"); }
    finally { busy = false; root.removeAttribute("aria-busy"); }
  }
  function reorder(from,to,keyboard = false) {
    if (from === to || !rows[to]) return;
    change(async () => {
      rows = move(rows, from, to);
      const items = rows.map(({p,day}) => ({id:p.id, day, base:stamp(p)}));
      const {p,day} = rows[to];
      render(items);
      await save({...state,items});
      status.textContent = p.full_name + " · " + short(day);
      if (keyboard) list.children[to]?.querySelector(".grip").focus();
    });
  }
  list.onclick = e => {
    const button = e.target.closest(".done,.remove");
    if (!button || busy || drag) return;
    const {p} = rows[button.closest("li").dataset.i];
    if (button.matches(".remove")) {
      if (!confirm(t("Retirer cet appel avec ","Remove call with ") + p.full_name + " ?")) return;
      return change(async () => {
        await save({...state,items:state.items.filter(i => i.id !== p.id)});
        render();
      });
    }
    const day = today();
    if (p.last_call === day) return toast(t("Appel déjà enregistré.","Call already logged."),"err");
    change(async () => {
      const {error} = await sb.from("interactions").insert({
        person_id:p.id, happened_on:day, channel:"call", source:"dashboard"
      }).select("id").single();
      if (error) throw error;
      p.last_call = day;
      if (p.call_every_days) p.call_due_on = new Date(Date.parse(day) + p.call_every_days * 86400000).toISOString().slice(0,10);
      render();
      toast(t("Appel enregistré","Call logged") + " · " + p.full_name);
    });
  };
  list.onkeydown = e => {
    if (!e.target.closest(".grip") || !["ArrowUp","ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const i = Number(e.target.closest("li").dataset.i);
    reorder(i, i + (e.key === "ArrowUp" ? -1 : 1), true);
  };
  // Only the handle captures touches. Keep dates fixed as entries slide between slots.
  list.onpointerdown = e => {
    const handle = e.target.closest(".grip");
    if (!handle || busy || drag || e.button !== 0 || !e.isPrimary) return;
    const li = handle.closest("li");
    const from = Number(li.dataset.i);
    drag = { from, id:e.pointerId, start:e.clientY, y:e.clientY, scroll:root.scrollTop };
    handle.setPointerCapture(e.pointerId);
    li.classList.add("moving");
    function frame() {
      const {y,start,scroll} = drag;
      const edge = y < 100 ? y - 100 : Math.max(0,y - innerHeight + 64);
      if (y !== start && edge) root.scrollTop += Math.sign(edge) * Math.min(14,Math.abs(edge)/4);
      const dy = y - start + root.scrollTop - scroll;
      const h = li.offsetHeight;
      const to = Math.max(0, Math.min(rows.length-1, from + Math.round(dy/h)));
      for (let i=0; i<rows.length; i++) {
        const shift = i === from ? dy : i > from && i <= to ? -h : i < from && i >= to ? h : 0;
        list.children[i].lastElementChild.style.transform = "translateY(" + shift + "px)";
      }
      drag.frame = requestAnimationFrame(frame);
    }
    frame();
  };
  list.onpointermove = e => { if (drag?.id === e.pointerId) drag.y = e.clientY; };
  list.onpointerup = list.onpointercancel = list.onlostpointercapture = e => {
    if (drag?.id !== e.pointerId) return;
    const {from,frame,start,scroll} = drag;
    const dy = e.clientY - start + root.scrollTop - scroll;
    const to = Math.max(0, Math.min(rows.length-1, from + Math.round(dy/list.children[from].offsetHeight)));
    cancelAnimationFrame(frame);
    drag = null;
    list.children[from].classList.remove("moving");
    for (const li of list.children) li.lastElementChild.style.transform = "";
    if (e.type === "pointerup") reorder(from,to);
  };
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !busy && !drag && renderedDay !== today()) render();
  });
  render();
}
