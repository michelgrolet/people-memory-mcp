const KEY = "call_calendar_v1";
const plusDay = iso => new Date(Date.parse(iso) + 86400000).toISOString().slice(0, 10);
const stamp = p => [p.last_call, p.call_every_days].join("/");

// A saved date belongs to one occurrence. A new conversation or cadence retires it.
// Slot arithmetic uses date-only UTC values, even across daylight saving changes.
export function calendar(people, items, today) {
  const saved = new Map(), extras = new Map();
  for (const item of items) (item.extra ? extras : saved).set(item.id, item);
  const rows = [];
  for (const p of people) {
    if (p.deceased || p.kind === "agent") continue;
    const extra = extras.get(p.id);
    if (extra) rows.push({p, day:extra.day, reserved:true, extra:true});
    const item = saved.get(p.id);
    // Adding a cadence to a one-off keeps its booked first date.
    const current = item && (item.base === stamp(p) || item.base === [p.last_call,null].join("/"));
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
  const order = rows.slice();
  order.splice(to, 0, order.splice(from, 1)[0]);
  return rows.map(({ day }, i) => ({...order[i], day}));
}

const isOnce = row => row.extra || !row.p.call_every_days;
const asItem = ({p,day,extra}) => extra ? {id:p.id,day,extra:true} : {id:p.id,day,base:stamp(p)};

// A contact may have both a regular call and one independently movable one-off.
// Reserve the chosen date first, then shift only the occupied days up to the next gap.
export function scheduleOnce(rows, person, day) {
  const others = rows.filter(row => row.p.id !== person.id || !isOnce(row));
  const index = others.findIndex(row => row.day >= day);
  others.splice(index < 0 ? others.length : index, 0, {p:person,day,extra:!!person.call_every_days});
  let next = day;
  return others.map(row => {
    if (row.day < day) return asItem(row);
    const assigned = row.day < next ? next : row.day;
    next = plusDay(assigned);
    return asItem({...row,day:assigned});
  });
}

// Stop the cadence and discard only its reserved date. A separately booked
// one-time call and all past interactions stay intact.
export async function stopRecurring(person, state, save, clearCadence) {
  const items = state.items.filter(i => i.id !== person.id || i.extra);
  const hasReservation = items.length !== state.items.length;
  if (hasReservation) await save({...state,items});
  try {
    await clearCadence(person.id, person.call_every_days);
  } catch (error) {
    if (hasReservation) await save(state);
    throw error;
  }
  return {...person,call_every_days:null,call_due_on:null};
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

const folded = text => text.toLowerCase().normalize("NFD").replace(/\p{M}/gu,"")
  .replace(/œ/g,"oe").replace(/[^\p{L}\p{N}]+/gu," ").trim();

export function searchPeople(directory, query) {
  const key = folded(query);
  if (!key) return [];
  const parts = key.split(" ");
  const hits = [];
  for (const p of directory) {
    if (p.deceased || p.kind === "agent") continue;
    const name = folded(p.full_name);
    if (!parts.every(word => name.includes(word))) continue;
    const rank = name === key ? 0 : name.startsWith(key) ? 1 : name.includes(" " + key) ? 2 : 3;
    hits.push({p, rank});
  }
  hits.sort((a,b) => a.rank - b.rank || a.p.full_name.localeCompare(b.p.full_name));
  return hits.map(hit => hit.p);
}

// Match the person view so the date preview and a later reload agree.
export function withCadence(p, days) {
  const anchor = p.last_call || p.created_at.slice(0,10);
  return {...p, call_every_days:days,
    call_due_on:new Date(Date.parse(anchor) + days * 86400000).toISOString().slice(0,10)};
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
  let fields = "id,full_name,kind,deceased,call_every_days,call_due_on,last_call,created_at";
  const loadQueue = () => fetchAll(() => {
    const q = sb.from("person").select(fields);
    return (ids.length ? q.or("call_every_days.not.is.null,id.in.(" + ids.join(",") + ")")
      : q.not("call_every_days", "is", null)).order("id");
  });
  let result = await loadQueue();
  // Some installations add a deceased flag to the person view.
  if (result.error?.code === "42703" && result.error.message.includes("deceased")) {
    fields = fields.replace(",deceased", "");
    result = await loadQueue();
  }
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
    <div class="call-picker">
      <input type="search" autocomplete="off" spellcheck="false" aria-label="${t("Rechercher un contact","Search contacts")}"
        placeholder="${t("Rechercher un contact","Search contacts")}">
      <div class="matches"></div>
      <form hidden>
        <fieldset>
          <div class="choice"><b></b><button type="button" class="btn btn-ghost cancel">${t("Annuler","Cancel")}</button></div>
          <div class="modes" role="group" aria-label="${t("Type d’appel","Call type")}">
            <button type="button" class="btn" data-mode="once">${t("Appel unique","One-time call")}</button>
            <button type="button" class="btn" data-mode="repeat">${t("Récurrence","Recurring")}</button>
          </div>
          <label class="once" hidden>${t("Date de l’appel","Call date")} <input type="date" name="day" required disabled></label>
          <div class="repeat">
          <div class="presets">${[7,14,30,60].map(n => `<button type="button" class="btn" data-days="${n}">${n} ${t("j","d")}</button>`).join("")}</div>
          <label>${t("Tous les","Every")} <input type="number" inputmode="numeric" name="days" min="1" max="36500" step="1" required> ${t("jours","days")}</label>
          </div>
          <output aria-live="polite"></output>
          <button type="submit" class="btn btn-primary"></button>
        </fieldset>
      </form>
      <p class="hint" aria-live="polite"></p>
    </div>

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
    list.innerHTML = rows.map((row,i) => {
      const {p,day} = row;
      const {tel,wa} = destinations(numbers.get(p.id) || [], state.routes?.[p.id]);
      const name = esc(p.full_name);
      const label = day === renderedDay ? t("Aujourd’hui","Today") :
        day === plusDay(renderedDay) ? t("Demain","Tomorrow") : date(day,{weekday:"short"});
      const contact = wa ? "WhatsApp" : tel ? t("Téléphone","Phone") : t("Numéro manquant","No number");
      const link = tel ? `<a class="contact" href="${wa || tel}" referrerpolicy="no-referrer">` : '<div class="contact">';
      const frequency = isOnce(row) ? t("une fois","once") : p.call_every_days === 1 ? t("chaque jour","daily")
        : t("tous les ","every ") + p.call_every_days + t(" j","d");
      return `<li data-i="${i}" class="${day === renderedDay ? "now" : ""}">
        <time datetime="${day}">${label}<b>${short(day)}</b></time>
        <div class="entry">
          <button class="grip" aria-label="${t("Déplacer","Move")} ${name}" aria-keyshortcuts="ArrowUp ArrowDown">${grip}</button>
          ${link}<strong>${name}</strong><span class="${wa ? "wa" : ""}">${contact}</span><span class="frequency"> · ${frequency}</span>${tel ? "</a>" : "</div>"}
          ${wa ? `<a class="dial" href="${tel}" aria-label="${t("Téléphoner à","Phone")} ${name}">${call}</a>` : ""}
          <button class="done" aria-label="${t("Appel fait avec","Log call with")} ${name}"><svg class="icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="m7 12 3 3 7-7"/></svg></button>
          <button type="button" class="remove" title="${isOnce(row) ? t("Retirer cet appel unique","Remove this one-time call") : t("Supprimer la récurrence","Stop recurring calls")}" aria-label="${isOnce(row) ? t("Retirer l’appel unique avec","Remove one-time call with") : t("Supprimer la récurrence avec","Stop recurring calls with")} ${name}">×</button>
        </div></li>`;
    }).join("");
    if (selected) updatePreview();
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
  const picker = root.querySelector(".call-picker");
  const search = picker.querySelector("input[type=search]");
  const matches = picker.querySelector(".matches");
  const form = picker.querySelector("form");
  const interval = form.elements.days;
  const onceDate = form.elements.day;
  const submit = form.querySelector("[type=submit]");
  const preview = form.querySelector("output");
  const hint = picker.querySelector(".hint");
  let directory, selected, request = 0;

  // Fetch only names and disambiguation fields, once per visit and only on demand.
  function loadDirectory() {
    const columns = "id,full_name,kind,current_org,city" + (fields.includes("deceased") ? ",deceased" : "");
    return directory ??= fetchAll(() => sb.from("person").select(columns).order("id"));
  }

  search.onfocus = loadDirectory;
  search.oninput = async () => {
    const token = ++request;
    matches.replaceChildren();
    hint.textContent = "";
    if (!search.value.trim()) return;
    hint.textContent = t("Recherche…","Searching…");
    const result = await loadDirectory();
    if (token !== request) return;
    if (result.error) {
      directory = null;
      hint.textContent = t("Recherche indisponible. Réessaie.","Search unavailable. Try again.");
      return;
    }
    const hits = searchPeople(result.data, search.value);
    hint.textContent = hits.length ? "" : t("Aucun contact trouvé.","No matching contact.");
    const names = new Set(), duplicates = new Set();
    for (const p of hits) {
      if (names.has(p.full_name)) duplicates.add(p.full_name);
      names.add(p.full_name);
    }
    const exact = folded(search.value);
    const limit = Math.max(40, hits.filter(p => folded(p.full_name) === exact).length);
    if (hits.length > limit) hint.textContent = t("Précise le nom pour affiner la recherche.","Type more of the name to narrow the results.");
    for (const p of hits.slice(0,limit)) {
      const row = document.createElement("button");
      row.type = "button";
      const other = duplicates.has(p.full_name);
      const detail = [p.current_org,p.city,other && "#" + p.id].filter(Boolean).join(" · ");
      row.innerHTML = `<span>${esc(p.full_name)}</span><span>${esc(detail)}</span>`;
      row.onclick = () => selectPerson(p);
      matches.append(row);
    }
    matches.scrollTop = 0;
  };

  function resetPicker() {
    request++;
    selected = null;
    search.value = "";
    search.hidden = false;
    form.hidden = true;
    matches.replaceChildren();
    hint.textContent = "";
  }

  async function selectPerson(person) {
    const token = ++request;
    search.value = person.full_name;
    matches.replaceChildren();
    hint.textContent = t("Chargement…","Loading…");
    const [record, contacts] = await Promise.all([
      sb.from("person").select(fields).eq("id",person.id).single(),
      sb.from("identifiers").select("kind,value").eq("person_id",person.id)
        .in("kind",["phone","whatsapp"]).order("value")
    ]);
    if (token !== request) return;
    const p = record.data;
    if (record.error || contacts.error || !p || p.deceased || p.kind === "agent") {
      hint.textContent = t("Contact indisponible. Relance la recherche.","Contact unavailable. Search again.");
      return;
    }
    selected = p;
    numbers.set(p.id, contacts.data);
    search.hidden = true;
    hint.textContent = "";
    form.hidden = false;
    form.querySelector("b").textContent = p.full_name;
    interval.value = p.call_every_days || 14;
    onceDate.min = p.last_call === today() ? plusDay(today()) : today();
    onceDate.value = pendingOnce()?.day || onceDate.min;
    setMode("repeat");
  }

  function pendingOnce() {
    return rows.find(row => row.p.id === selected.id && isOnce(row));
  }

  function setMode(mode) {
    for (const button of form.querySelectorAll("[data-mode]")) {
      button.setAttribute("aria-pressed",button.dataset.mode === mode);
    }
    interval.disabled = form.querySelector(".repeat").hidden = mode === "once";
    onceDate.disabled = form.querySelector(".once").hidden = mode !== "once";
    hint.textContent = "";
    updatePreview();
  }

  function proposed() {
    const p = withCadence(selected, interval.valueAsNumber);
    const next = people.filter(other => other.id !== p.id).concat(p);
    return calendar(next, state.items, today()).find(r => r.p.id === p.id && !r.extra);
  }

  function updatePreview() {
    if (!onceDate.disabled) {
      onceDate.min = selected.last_call === today() ? plusDay(today()) : today();
      const current = pendingOnce();
      submit.textContent = current ? t("Déplacer l’appel","Move call") : t("Ajouter l’appel unique","Add one-time call");
      submit.disabled = !onceDate.validity.valid || onceDate.value === current?.day;
      const occupied = rows.some(r => r !== current && r.day === onceDate.value);
      preview.textContent = !onceDate.validity.valid ? t("Choisis une date disponible.","Choose a valid date.")
        : current?.day === onceDate.value ? t("Appel déjà prévu ce jour. Choisis une autre date pour le déplacer.","Already scheduled. Choose another date to move it.")
        : occupied ? t("L’appel prévu ce jour sera décalé au lendemain.","The scheduled call will move to the next day.")
        : t("Un seul appel à cette date.","One call on this date.");
      return;
    }
    submit.textContent = selected.call_every_days ? t("Enregistrer","Save") : t("Ajouter la récurrence","Add recurring call");
    for (const button of form.querySelectorAll("[data-days]")) {
      button.setAttribute("aria-pressed", button.dataset.days === interval.value);
    }
    submit.disabled = !interval.validity.valid || interval.valueAsNumber === selected.call_every_days;
    preview.textContent = interval.validity.valid
      ? t("Prochain appel le ","Next call on ") + date(proposed().day,{day:"numeric",month:"long",year:"numeric"})
      : t("Choisis un nombre entier de jours.","Choose a whole number of days.");
  }
  onceDate.oninput = interval.oninput = updatePreview;
  form.onclick = e => {
    if (e.target.dataset.mode) setMode(e.target.dataset.mode);
    if (e.target.dataset.days) {
      interval.value = e.target.dataset.days;
      updatePreview();
    }
  };
  form.querySelector(".cancel").onclick = resetPicker;
  picker.onkeydown = e => {
    if (e.key === "Escape" && !busy) { resetPicker(); search.focus(); }
    if (e.target === search && e.key === "ArrowDown" && matches.firstChild) {
      e.preventDefault();
      matches.firstChild.focus();
    }
  };
  form.onsubmit = e => {
    e.preventDefault();
    if (busy || !selected) return;
    if (renderedDay !== today()) render();
    if (submit.disabled) return;
    const once = !onceDate.disabled;
    const {p,day} = once ? {p:selected, day:onceDate.value} : proposed();
    change(async () => {
      form.querySelector("fieldset").disabled = true;
      try {
        if (once) {
          await save({...state,items:scheduleOnce(rows,p,day)});
        } else {
          const query = sb.from("people").update({call_every_days:p.call_every_days}).eq("id",p.id);
          const guard = selected.call_every_days == null ? query.is("call_every_days",null)
            : query.eq("call_every_days",selected.call_every_days);
          const saved = await guard.select("id").maybeSingle();
          if (saved.error || !saved.data) {
            hint.textContent = t("Fréquence non enregistrée. Relance la recherche.","Could not save. Search again.");
            return;
          }
        }
        const previous = people.find(other => other.id === p.id);
        if (previous) Object.assign(previous,p);
        else people.push(p);
        resetPicker();
        render();
        toast(p.full_name + " · " + short(day));
      } finally {
        form.querySelector("fieldset").disabled = false;
      }
    });
  };

  function reorder(from,to,keyboard = false) {
    if (from === to || !rows[to]) return;
    change(async () => {
      rows = move(rows, from, to);
      const items = rows.map(asItem);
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
    const row = rows[button.closest("li").dataset.i];
    const {p,extra} = row;
    const removeItem = () => save({...state,items:state.items.filter(i =>
      i.id !== p.id || !!i.extra !== !!extra)});
    if (button.matches(".remove")) {
      const once = isOnce(row);
      const message = once ? t("Retirer cet appel unique avec ","Remove this one-time call with ") + p.full_name + " ?"
        : t("Supprimer tous les futurs appels récurrents avec ","Stop all future recurring calls with ") + p.full_name +
          t(" ? Les appels déjà enregistrés et les appels uniques sont conservés.","? Past calls and one-time calls are kept.");
      if (!confirm(message)) return;
      return change(async () => {
        if (once) await removeItem();
        else {
          const updated = await stopRecurring(p, state, save, async (id, days) => {
            const result = await sb.from("people").update({call_every_days:null}).eq("id",id)
              .eq("call_every_days",days).select("id").maybeSingle();
            if (result.error || !result.data) throw new Error(t("Récurrence non supprimée. Recharge la page.","Recurring calls not stopped. Reload the page."));
          });
          Object.assign(p, updated);
          if (selected?.id === p.id) resetPicker();
          toast(t("Récurrence supprimée","Recurring calls stopped") + " · " + p.full_name);
        }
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
      if (selected?.id === p.id) resetPicker();
      p.last_call = day;
      if (p.call_every_days) p.call_due_on = new Date(Date.parse(day) + p.call_every_days * 86400000).toISOString().slice(0,10);
      if (extra) {
        try { await removeItem(); }
        catch {
          throw new Error(t("Appel enregistré. Recharge la page et retire l’appel unique avec × s’il apparaît encore.",
            "Call logged. Reload and remove the one-time call with × if it still appears."));
        }
      }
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
