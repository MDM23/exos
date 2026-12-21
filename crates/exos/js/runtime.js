// The exos client runtime.
//
// Two mechanisms, chosen deliberately, and between them the reason markup that
// arrives after page load just works:
//
//   * Events are delegated. One listener per type on `document`, dispatching
//     on attributes at event time. Nothing is bound to an element, so an
//     element rendered ten minutes from now is already wired and there is
//     nothing to initialize.
//
//   * Bindings are observed. A binding genuinely needs per-element state, an
//     effect and its cleanup, so a MutationObserver applies them to new nodes
//     and disposes them on removal. The rule is never to bind once and assume
//     the DOM stopped changing.
//
// Expressions are real JavaScript. Signals are reached through `$`, so
// `$.open = !$.open` is an ordinary assignment rather than a dialect this
// runtime invented.

(() => {
    "use strict";

    // -------------------------------------------------------------------------
    //                                 THE BASE
    // -------------------------------------------------------------------------

    // Where this application's URLs start, worked out rather than configured.
    //
    // An application served under a prefix has to agree with its server about
    // what that prefix is, and the usual way to do that is a second place to
    // write it down: a meta tag, an attribute on <html>, a build-time constant.
    // Every one of those can be forgotten or can drift.
    //
    // There is no need. This file is itself an asset, served under the same
    // prefix as the endpoints below, so the URL it was loaded from already
    // carries the answer and everything before `/_exos/` in it is the base. It
    // cannot be out of step with the server, because a wrong URL would not have
    // loaded this script at all.

    const SCRIPT =
        document.currentScript?.src ??
        document.querySelector('script[src*="/_exos/"]')?.src ??
        "";

    const BASE = (() => {
        if (!SCRIPT) return "";

        // Last rather than first, so a base that happens to contain the segment
        // is still read as a base.
        const { pathname } = new URL(SCRIPT, location.href);
        const cut = pathname.lastIndexOf("/_exos/");

        return cut === -1 ? "" : pathname.slice(0, cut);
    })();

    // -------------------------------------------------------------------------
    //                                REACTIVITY
    // -------------------------------------------------------------------------

    // Push-based: reading a signal inside an effect subscribes that effect,
    // and writing re-runs subscribers on a microtask so a handler that writes
    // several signals causes one DOM pass rather than several.

    const store = new Map(); // name -> { value, subscribers: Set<Effect> }
    const queue = new Set();
    let activeEffect = null;
    let flushing = false;

    function slot(name) {
        let entry = store.get(name);

        if (!entry) {
            entry = { value: undefined, subscribers: new Set() };
            store.set(name, entry);
        }

        return entry;
    }

    function read(name) {
        const entry = slot(name);

        if (activeEffect) {
            entry.subscribers.add(activeEffect);
            activeEffect.sources.add(entry);
        }

        return entry.value;
    }

    function write(name, value) {
        const entry = slot(name);
        if (Object.is(entry.value, value)) return value;

        entry.value = value;
        for (const effect of entry.subscribers) schedule(effect);

        return value;
    }

    function schedule(effect) {
        queue.add(effect);
        if (flushing) return;

        flushing = true;
        queueMicrotask(() => {
            flushing = false;
            const pending = [...queue];
            queue.clear();
            for (const effect of pending) run(effect);
        });
    }

    function run(effect) {
        if (effect.disposed) return;

        // Drop old subscriptions so a branch no longer taken stops updating.
        for (const source of effect.sources) source.subscribers.delete(effect);
        effect.sources.clear();

        const previous = activeEffect;
        activeEffect = effect;

        try {
            effect.fn();
        } catch (error) {
            console.error("[exos] effect failed:", error, effect.el);
        } finally {
            activeEffect = previous;
        }
    }

    function effect(el, fn) {
        const created = { fn, el, sources: new Set(), disposed: false };
        run(created);
        return created;
    }

    function dispose(effect) {
        effect.disposed = true;
        for (const source of effect.sources) source.subscribers.delete(effect);
        effect.sources.clear();
    }

    // -------------------------------------------------------------------------
    //                                  SCOPES
    // -------------------------------------------------------------------------

    // An element that declares signals opens a scope of its own. A row already
    // needs an id for morphing to key on, so a hundred rows each holding a
    // `fav` signal need no unique names invented for them: inside `#file-3`,
    // `$.fav` is `file-3-7/fav`, where the id is there to be read and the
    // counter is what makes the scope that element's.
    //
    // Resolution walks up and takes the nearest scope that actually declares
    // the name, so an inner scope shadows an outer one and anything undeclared
    // is global. That is lexical scoping with the DOM as the tree.
    //
    // A model's fields are declared on the document instead, wherever the
    // element that declares them sits, because a handler writes them with
    // Effect::set and that resolves from the root. They are the names that
    // exist to be reachable from off the page; everything else is a row's own.

    const scopes = new WeakMap(); // element -> scope id
    const initialized = new WeakSet();
    let scopeCounter = 0;

    function scopeOf(el) {
        let scope = scopes.get(el);
        if (scope) return scope;

        // The id is in the name because it makes the store readable in a
        // debugger; the counter is what makes the name this element's alone.
        //
        // Two elements can carry one id over a page's life, and the scope has
        // to survive that. A morph that replaces a subtree rather than
        // updating it builds the new one before tearing the old one down, so
        // there is a moment when both are here. Sharing a scope name means the
        // departing element's cleanup deletes the arriving element's signals:
        // the row is still on screen, still wired, and every write from it
        // goes somewhere nothing is watching.
        //
        // A scope is per element rather than per id, so the element that
        // survives a morph keeps its state through the WeakMap and the element
        // that replaces one starts from what its markup declares.
        scope = `${el.id || "exos"}-${++scopeCounter}`;
        scopes.set(el, scope);
        return scope;
    }

    function resolve(el, name) {
        for (let node = el; node; node = node.parentElement) {
            const scope = scopes.get(node);
            if (scope && store.has(`${scope}/${name}`)) return `${scope}/${name}`;
        }

        return name;
    }

    // The nearest element that declares anything, without making one the way
    // `scopeOf` does. `debounce` keys off this so that a helper called once per
    // row gives every row its own timer, exactly as `resolve` gives every row
    // its own signal.
    function declaring(el) {
        for (let node = el; node; node = node.parentElement) {
            const scope = scopes.get(node);
            if (scope) return scope;
        }

        return "";
    }

    function namespace(el) {
        return new Proxy(
            {},
            {
                get: (_, name) => read(resolve(el, name)),
                set: (_, name, value) => (write(resolve(el, name), value), true),
                has: () => true,
                ownKeys: () => [...store.keys()],
                getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
            },
        );
    }

    // The global namespace, for plugins and for the console.
    const $ = namespace(document.documentElement);

    // -------------------------------------------------------------------------
    //                                EXPRESSIONS
    // -------------------------------------------------------------------------

    // Compiled once per source string and cached, so the same handler on a
    // thousand rows costs one Function.

    const compiled = new Map();

    function compile(source, statement) {
        const key = (statement ? "!" : "=") + source;
        const hit = compiled.get(key);
        if (hit) return hit;

        let fn;
        try {
            fn = new Function(
                "$", "el", "ev",
                "get", "post", "put", "patch", "del",
                "attr", "append", "focus", "debounce", "refine", "revise",
                "rows", "addRow", "dropRow", "trashRow", "restoreRow", "rowError", "dirty", "msg",
                "date", "time", "ago", "since", "clock",
                statement ? source : `return (${source})`,
            );
        } catch (error) {
            console.error("[exos] bad expression:", source, error);
            fn = () => undefined;
        }

        compiled.set(key, fn);
        return fn;
    }

    // A speculative DOM write, for optimistic updates over state the server
    // owns.
    //
    // Deliberately not a signal. Mirroring server state into a signal gives one
    // attribute two sources of truth, and they drift the moment a patch lands:
    // the morph writes the server's value while the signal still holds the
    // client's. A speculative write has no second copy, so the next patch
    // corrects it either way.
    function speculate(el, name, value) {
        const target = el.closest("[id]") ?? el;

        // A `data-*` attribute is usually matched by CSS in both states, so
        // `false` is written as the string rather than removed. A missing
        // attribute and `="false"` are different selectors, and confusing them
        // silently breaks styling.
        if (value == null) target.removeAttribute(name);
        else if (name.startsWith("data-")) target.setAttribute(name, String(value));
        else if (value === false) target.removeAttribute(name);
        else target.setAttribute(name, value === true ? "" : String(value));
    }

    // -------------------------------------------------------------------------
    //                                    ROWS
    // -------------------------------------------------------------------------

    // A repeating group is a <template> holding one row and however many rows
    // are on screen beside it. Adding one is a clone, and a clone is its own
    // signal scope, so nothing has to name a row: no id, no round trip, and no
    // list for the server to keep until the form is sent.

    function group(key) {
        return document.querySelector(`[data-rows="${key}"]`);
    }

    function rowsIn(el) {
        return el ? [...el.children].filter((child) => child.hasAttribute("data-row")) : [];
    }

    // A row says what it is in `data-row`: empty for one the form opened with,
    // `added` for one the browser made since, `trashed` for an opened one the
    // next submission drops. A trashed row is still a row, because restoring
    // it is one click, but it is no longer counted: the server numbers the
    // rows it keeps, so a position is one among those.
    const trashed = (row) => row.getAttribute("data-row") === "trashed";

    function liveRowsIn(el) {
        return rowsIn(el).filter((row) => !trashed(row));
    }

    // The row `el` sits in, within the named group. Walked rather than
    // `closest`, so a group inside a row answers for the group that was asked
    // for rather than for whichever row is nearest.
    function rowOf(el, key) {
        const into = group(key);

        for (let node = el; node; node = node.parentElement) {
            if (node.parentElement === into && node.hasAttribute("data-row")) return node;
        }

        return null;
    }

    // Where a row sits, which is the whole of its name. A message about the
    // third row is written under the third row, because every row of one group
    // carries the same field names and only position tells them apart.
    function rowIndex(el, key) {
        const row = rowOf(el, key);
        return row ? liveRowsIn(row.parentElement).indexOf(row) : -1;
    }

    // The body's rows, read out of the group in the order they are shown. Not
    // a loop over data that renders: the values are in the DOM already and
    // this walks them once, when the request is built.
    //
    // What a row is rides along under `~row`, a key no field can spell, so a
    // revision renders an added row as added and a trashed one as trashed and
    // still restorable. A handler never sees a trashed row: `Rows` keeps it
    // out of everything it hands out.
    function collectRows(el, key, fields) {
        return rowsIn(group(key)).map((row) => {
            const values = Object.fromEntries(
                fields.map((field) => [field, read(resolve(row, field))]),
            );
            const kind = row.getAttribute("data-row");

            return kind ? { ...values, "~row": kind } : values;
        });
    }

    function addRow(el, key, state) {
        const into = group(key);
        const template = into?.querySelector("template");
        if (!template) return;

        const clone = template.content.cloneNode(true);

        // An id only so the store reads well in a debugger. The scope is the
        // element's either way, which is what makes the clone's fields its own.
        for (const child of clone.children) {
            if (!child.id) child.id = `exos-row-${++appended}`;
        }

        // The new row goes on the end, so no message moves. What does go is
        // what the server said about how many rows there are.
        forgetRows(el, key, state, liveRowsIn(into).length);
        into.appendChild(clone);
        edited(el, state);
    }

    function dropRow(el, key, state) {
        const row = rowOf(el, key);
        if (!row) return;

        if (!trashed(row)) forgetRows(el, key, state, rowIndex(row, key));
        row.remove();
        edited(el, state);
    }

    // The form opts into this one where a row has something to lose. A row
    // the browser added has not and goes as `dropRow` would. One the form
    // opened with is only trashed, so the reader sees what the save will drop
    // and can restore it until the form is sent.
    function trashRow(el, key, state) {
        const row = rowOf(el, key);
        if (!row || trashed(row)) return;

        if (row.getAttribute("data-row") === "added") return dropRow(el, key, state);

        forgetRows(el, key, state, rowIndex(row, key));
        row.setAttribute("data-row", "trashed");
        lockRow(row);
        edited(el, state);
    }

    function restoreRow(el, key, state) {
        const row = rowOf(el, key);
        if (!row || !trashed(row)) return;

        row.setAttribute("data-row", "");
        lockRow(row);
        forgetRows(el, key, state, rowIndex(row, key));
        edited(el, state);
    }

    // A trashed row's controls take no input and no focus: what is typed into
    // a row that is going would be thrown away, and the keyboard would walk
    // through fields that no longer count. Its buttons stay, since one of them
    // is the way back. Read off the row rather than passed in, so binding a
    // row that arrives trashed and trashing one are the same call.
    function lockRow(row) {
        for (const control of row.querySelectorAll("input, select, textarea")) {
            control.inert = trashed(row);
        }
    }

    // Adding, removing, trashing and restoring a row edit the form as much as
    // typing does, so they set the flag `forgetField` sets.
    function edited(el, state) {
        if (state) write(dirtyKey(resolve(el, state)), true);
    }

    // What the server said about a group, retired because the group changed
    // shape. A message names a row by where it sits, so everything from `from`
    // on is about a different row now; renumbering would be guessing, and the
    // next submission says what is wrong with the rows as they then are.
    function forgetRows(el, key, state, from) {
        forget(el, state, (at) => {
            if (at === key) return true;
            if (!at.startsWith(`${key}.`)) return false;

            return Number(at.slice(key.length + 1).split(".")[0]) >= from;
        });
    }

    function rowError(record, key, field, el) {
        return (record ?? {})[`${key}.${rowIndex(el, key)}.${field}`] ?? "";
    }

    // Where a control's message lives in its model's record. A field of a row
    // is keyed by its group and its position, which is the same key the server
    // writes and the same one `rowError` reads, so the two sides cannot pick
    // different slots.
    function recordKey(el, name) {
        const group = el.getAttribute("data-bind-rows");
        return group ? `${group}.${rowIndex(el, group)}.${name}` : name;
    }

    // Clones a <template> into a container, giving the clone a fresh id so it
    // becomes its own signal scope.
    let appended = 0;

    function appendTemplate(templateSelector, intoSelector) {
        const template = document.querySelector(templateSelector);
        const into = document.querySelector(intoSelector);

        if (!template || !into) {
            console.error("[exos] append: missing", templateSelector, intoSelector);
            return;
        }

        const clone = template.content.cloneNode(true);
        for (const el of clone.children) {
            if (!el.id) el.id = `exos-row-${++appended}`;
        }

        into.appendChild(clone);
    }

    // Focus, after the effects this turn scheduled have run. A handler that
    // reveals a field and focuses it is the ordinary case, and at the moment
    // it asks, the field is still hidden: bindings flush on a microtask, and
    // an element that is not displayed cannot take focus. Queueing after them
    // is the difference between the caret landing in the field and nothing
    // happening at all.
    function focusLater(selector) {
        queueMicrotask(() => document.querySelector(selector)?.focus());
    }

    // A handler on `input` runs per keystroke, which is right for a signal
    // write and wrong for anything that leaves the machine. `timers` holds the
    // pending call per key.
    //
    // A key is also what orders answers, whether a debounce or a model's
    // payload made it; see `request`. `issued` counts what has gone out under
    // one and `landed` is the newest turn whose answer arrived, so an answer
    // older than that is dropped rather than painted over a newer one.
    const timers = new Map();
    const issued = new Map();
    const landed = new Map();
    let arming = null;

    function debounceCall(el, key, delay, body) {
        const scoped = `${declaring(el)}/${key}`;

        clearTimeout(timers.get(scoped));
        timers.set(
            scoped,
            setTimeout(() => {
                timers.delete(scoped);

                // `request` reads this synchronously, before its first await,
                // so the key reaches the fetch without being threaded through
                // every helper an expression might call in between.
                arming = scoped;
                try {
                    body();
                } finally {
                    arming = null;
                }
            }, delay),
        );
    }

    function evaluate(source, el, ev, statement) {
        const action = (method) => (url, data, model) => request(method, url, el, data, model);

        return compile(source, statement)(
            // Scoped to where the expression is written, not to where the
            // runtime happens to be standing.
            namespace(el),
            el,
            ev,
            action("GET"),
            action("POST"),
            action("PUT"),
            action("PATCH"),
            action("DELETE"),
            (name, value) => speculate(el, name, value),
            appendTemplate,
            focusLater,
            (key, delay, body) => debounceCall(el, key, delay, body),
            () => refine(el),
            (form) => revise(form, el),
            (from, key, fields) => collectRows(from, key, fields),
            addRow,
            dropRow,
            trashRow,
            restoreRow,
            rowError,
            (name) => isDirty(el, name),
            say,
            date,
            time,
            ago,
            since,
            clock,
        );
    }

    // -------------------------------------------------------------------------
    //                                 MESSAGES
    // -------------------------------------------------------------------------

    // A message whose count is client state cannot be resolved on the server,
    // so what crosses is its variants in the one language the page was
    // rendered in, and the browser picks between them.
    //
    // The table is the document's rather than an element's, because the same
    // sentence on a hundred rows is one entry: an expression is compiled once
    // per source string, and a variant table written into every row's
    // attribute would be a table and a compiled function per row.

    const messages = new Map(); // key -> { lang, say: { category: parts } }

    // `Intl` objects are not free to build and a message is read inside an
    // effect, so the two a language needs are kept once each.
    const formatters = new Map();

    function formatter(lang) {
        let held = formatters.get(lang);

        if (!held) {
            held = {
                plural: new Intl.PluralRules(lang),
                number: new Intl.NumberFormat(lang),
            };

            formatters.set(lang, held);
        }

        return held;
    }

    // What an expression reads a projected message as. The key names what the
    // message says rather than where it came from, so an entry that arrives
    // twice is the same entry and a patch merges its own without asking.
    function say(key, count) {
        const entry = messages.get(key);

        if (!entry) {
            console.error("[exos] no message:", key);
            return "";
        }

        // A date crossed for the same reason a count does, and arrives already
        // written: only a number has a category to fall in, and only a number
        // is the language's to write. A count is a number by the time it gets
        // here, since `Js<T: Count>` is what the projection would accept.
        if (typeof count === "string") {
            return (entry.say.other ?? []).join(count);
        }

        const number = Number(count);
        const { plural, number: written } = formatter(entry.lang);

        // The category is asked about the magnitude, which is what CLDR's `n`
        // is and what the server asked its own rules about. A language with
        // nothing to choose between crossed one variant, under the category
        // every language has.
        const parts = entry.say[plural.select(Math.abs(number))] ?? entry.say.other;
        if (!parts) return "";

        // Joined rather than substituted: the count sits between the parts the
        // server split the sentence into, so a translation that writes it
        // twice needs nothing said about how often.
        return parts.join(written.format(number));
    }

    // Whatever entries an element arrived carrying, read as it is bound. A
    // patch brings its own, and they arrive on the element whose expression
    // reads them, so a sentence and the markup that says it are never apart.
    function collect(el) {
        const declared = el.getAttribute("data-messages");
        if (!declared) return;

        try {
            for (const [key, entry] of Object.entries(JSON.parse(declared))) {
                messages.set(key, entry);
            }
        } catch (error) {
            console.error("[exos] bad data-messages:", declared, error);
        }
    }

    // -------------------------------------------------------------------------
    //                              DATES AND TIMES
    // -------------------------------------------------------------------------

    // The server sends the instant and this writes it. A zone is a fact about
    // the reader that reaches the server only after the first render, and the
    // first render is the one that matters, so the half holding the fact does
    // the work. Here there is ICU and the whole IANA database, and
    // `document.documentElement.lang` says which language to read them in.
    //
    // A zone may be given instead, for a time that belongs to a place rather
    // than to whoever is reading: a kickoff is at the venue, and every viewer
    // of that fixture list has to see the same clock time.

    const language = () => document.documentElement.lang || "en";

    // Built once per language, style and zone, since a binding re-runs on
    // every morph and an `Intl` object is not free to make.
    const formats = new Map();

    function format(style, written, zone) {
        const key = `${language()}/${style}/${written}/${zone ?? ""}`;
        let held = formats.get(key);

        if (!held) {
            held = new Intl.DateTimeFormat(language(), { [style]: written, timeZone: zone });
            formats.set(key, held);
        }

        return held;
    }

    // An instant, however it was written, as the number everything below works
    // in. What cannot be read answers with nothing, since "Invalid Date" is
    // what a reader would otherwise be shown.
    function instantAt(value) {
        const at = value instanceof Date ? value.getTime() : Date.parse(value);
        return Number.isNaN(at) ? null : at;
    }

    function date(value, style = "medium", zone = undefined) {
        const at = instantAt(value);
        return at === null ? "" : format("dateStyle", style, zone).format(at);
    }

    function time(value, style = "short", zone = undefined) {
        const at = instantAt(value);
        return at === null ? "" : format("timeStyle", style, zone).format(at);
    }

    // Where the answer to "now" is kept, one slot per pace: `ago` asks every
    // half minute and `since` every second. In the store rather than pushed
    // at the elements, because an effect subscribes to what it reads: what a
    // tick re-runs is exactly the bindings that asked the question, and a
    // page that asks nothing never starts a timer at all.
    const ticking = new Map();

    // Started by the first binding that asks, with the time as it is then.
    // A slot whose last reader went away still holds the instant it stopped
    // at, so a clock coming back on Back would otherwise count from there
    // until its first tick. The read is what subscribes this effect, so the
    // next tick is what brings it back.
    function now(name, period, phase = 0) {
        if (!ticking.has(name)) {
            write(name, Date.now());
            tick(name, period, phase);
        }

        return read(name);
    }

    // Fires on the server's clock, just past each `phase` of `period`, rather
    // than every `period` from whenever the first reader asked. So two tabs
    // counting the same clock turn their digit together, and at the moment it
    // is due. The few milliseconds past are for a timer that fires early.
    //
    // Stopped once a morph has taken the last reader away, since a timer
    // outliving its readers is a timer nobody can find.
    function tick(name, period, phase) {
        const into = (((Date.now() - skew() - phase) % period) + period) % period;

        ticking.set(name, setTimeout(() => {
            if (!slot(name).subscribers.size) return void ticking.delete(name);

            write(name, Date.now());
            tick(name, period, phase);
        }, period - into + 5));
    }

    // The units a difference is read in, largest first, and nothing below a
    // minute: a clock that says "43 seconds ago" is asking to be watched. The
    // spans are nominal, since the formatter rounds to a whole unit anyway and
    // "2 months ago" is not a claim about which two months.
    const UNITS = [
        ["year", 31_536_000_000],
        ["month", 2_592_000_000],
        ["week", 604_800_000],
        ["day", 86_400_000],
        ["hour", 3_600_000],
        ["minute", 60_000],
    ];

    const relatives = new Map();

    function relative(style) {
        const key = `${language()}/${style}`;
        let held = relatives.get(key);

        if (!held) {
            held = new Intl.RelativeTimeFormat(language(), { numeric: "auto", style });
            relatives.set(key, held);
        }

        return held;
    }

    function ago(value, style = "long") {
        const at = instantAt(value);
        if (at === null) return "";

        const apart = at - now("~now", 30_000);
        const written = relative(style);

        for (const [unit, span] of UNITS) {
            if (Math.abs(apart) >= span) return written.format(Math.trunc(apart / span), unit);
        }

        return written.format(0, "minute");
    }

    // How far this reader's clock is ahead of the server's, in milliseconds.
    //
    // Measured the way NTP measures it. The time the server answers with
    // sits halfway through the round trip that fetched it, so the error is at
    // most half that trip, and of the last few exchanges the fastest is the
    // one to believe: NTP's clock filter. A phone set a minute wrong still
    // counts a game clock to within a few milliseconds of every other screen.
    //
    // Until the first exchange is back, the instant a render carries stands
    // in. The gap between it and now is the skew plus the trip the markup
    // took, and the trip only ever adds, so the smallest gap seen is the best
    // guess there is.
    //
    // A clubhouse behind one address shares a rate limit, so the asking is
    // frugal: up to four exchanges a second apart when a clock is first read
    // or the tab comes back, one every five minutes after, none after a trip
    // fast enough that nothing is left to win, and none after a refusal.
    const FAST_ENOUGH = 20;
    const KEPT = 8;
    const RESYNCHRONISE = 300_000;
    const SPACING = 1_000;
    const STARTING = 4;

    let guessed = Infinity;
    let samples = [];
    let synchronised = -Infinity;
    let synchronising = false;

    // The measured skew lives in the store, so every clock shown subscribes
    // to it and re-reads the moment a better one is back rather than at its
    // next tick, which for a page that guessed from an old render is a whole
    // wrong second.
    function skew() {
        return read("~skew") ?? (Number.isFinite(guessed) ? guessed : 0);
    }

    // Asks for the server's clock up to `exchanges` times, and stops asking
    // early once a trip was fast enough or the server refused.
    async function synchronise(exchanges) {
        if (synchronising) return;
        synchronising = true;
        synchronised = Date.now();

        try {
            for (let exchange = 0; exchange < exchanges; exchange++) {
                if (exchange) await new Promise((resolve) => setTimeout(resolve, SPACING));

                const sent = Date.now();
                const response = await fetch(`${BASE}/_exos/clock`, { cache: "no-store" });
                const server = Number(await response.text());
                const received = Date.now();

                if (!response.ok || !Number.isFinite(server)) break;

                samples = [...samples, { skew: (sent + received) / 2 - server, trip: received - sent }]
                    .slice(-KEPT);
                write("~skew", samples.reduce((best, it) => (it.trip < best.trip ? it : best)).skew);

                if (received - sent < FAST_ENOUGH) break;
            }
        } catch (error) {
            // The guess goes on standing in, and the next ask tries again.
            console.error("[exos] could not ask the server for its clock:", error);
        } finally {
            synchronising = false;
        }
    }

    // A laptop that slept or a clock set by hand moved it in between, so
    // what was measured before says nothing any more. The next clock read
    // asks again, so a page that shows none by now asks nothing.
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible") return;

        samples = [];
        synchronised = -Infinity;
    });

    function since(value, rendered) {
        const at = instantAt(value);
        const then = instantAt(rendered);
        if (at === null || then === null) return 0;

        guessed = Math.min(guessed, Date.now() - then);
        if (Date.now() - synchronised > RESYNCHRONISE) synchronise(samples.length ? 1 : STARTING);

        // Ticking on the clock's own phase, so the count turns the moment its
        // second is up, whichever millisecond it started on.
        const phase = ((at % 1_000) + 1_000) % 1_000;

        return Math.floor((now(`~second@${phase}`, 1_000, phase) - skew() - at) / 1_000);
    }

    // Seconds the way a game clock or a stopwatch shows them, minutes not
    // rolling over into hours: a match runs past sixty.
    function clock(seconds) {
        const whole = Math.trunc(seconds);
        const apart = Math.abs(whole);

        return `${whole < 0 ? "-" : ""}${Math.floor(apart / 60)}:${String(apart % 60).padStart(2, "0")}`;
    }

    // A formatter whose parts are the fields themselves, which is how a zone's
    // offset is asked for without carrying a table of them.
    const zoned = new Map();

    function fieldsIn(zone) {
        let held = zoned.get(zone);

        if (!held) {
            held = new Intl.DateTimeFormat("en-US", {
                timeZone: zone,
                hour12: false,
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
            });

            zoned.set(zone, held);
        }

        return held;
    }

    // What a zone is ahead of UTC at `at`, in milliseconds. The reader's own
    // zone is the one case the platform answers directly.
    function offsetAt(at, zone) {
        if (!zone) return -new Date(at).getTimezoneOffset() * 60_000;

        const fields = Object.fromEntries(
            fieldsIn(zone)
                .formatToParts(at)
                .map((part) => [part.type, part.value]),
        );

        const wall = Date.UTC(
            Number(fields.year),
            Number(fields.month) - 1,
            Number(fields.day),
            Number(fields.hour) % 24,
            Number(fields.minute),
            Number(fields.second),
        );

        return wall - Math.floor(at / 1000) * 1000;
    }

    // A wall clock in `zone`, as `<input type="datetime-local">` writes one.
    function wallClock(value, zone) {
        const at = instantAt(value);
        if (at === null) return "";

        return new Date(at + offsetAt(at, zone)).toISOString().slice(0, 16);
    }

    // And the other way: the instant a wall clock in `zone` names.
    //
    // Read as UTC first and then corrected by the offset that guess has, twice,
    // because the offset an hour either side of a transition is not the offset
    // at the answer. An hour a zone skips or repeats has no one instant to be,
    // and what comes back for one is the later reading. An emptied control is
    // no instant at all, which an `Option<Instant>` reads as `None`.
    function instantOf(text, zone) {
        const naive = instantAt(text.length === 16 ? `${text}:00Z` : `${text}Z`);
        if (naive === null) return null;

        let at = naive;
        for (let pass = 0; pass < 2; pass += 1) at = naive - offsetAt(at, zone);

        return new Date(at).toISOString().replace(".000Z", "Z");
    }

    // Whether a field has been edited, kept in the store like everything else
    // an effect reads.
    //
    // A set beside the store would have been smaller and would go stale: an
    // effect subscribes to what it reads, so dirtiness has to be readable the
    // same way or the rules gated on it never run again. The prefix is one no
    // generated name can wear, and nothing declares or sends these: what
    // somebody has typed so far is the client's alone.
    const dirtyKey = (key) => `~dirty/${key}`;

    // The same question an expression asks, as `dirty(name)`. Resolved from
    // where it is asked, so a field of a row answers for that row, and a
    // model's record answers for every control writing into it.
    function isDirty(el, name) {
        return read(dirtyKey(resolve(el, name))) === true;
    }

    // A model's record, minus whatever `stale` says is no longer about
    // anything. Every message needs something that retires it, or a form that
    // reads the record whole reaches a state it cannot be submitted out of.
    function forget(el, state, stale) {
        if (!state) return;

        const slot = resolve(el, state);
        const record = read(slot) ?? {};
        const kept = Object.entries(record).filter(([at]) => !stale(at));

        if (kept.length !== Object.keys(record).length) {
            write(slot, Object.fromEntries(kept));
        }
    }

    // What was said about one field, retired because it has just been edited,
    // and the model marked as edited while we are here. The mark is one flag
    // beside the field's own rather than a fold over however many fields a
    // form has.
    //
    // A gate takes the fields it arms with it: their rules only apply while
    // this one is filled in, so editing it changes which rules there are, and
    // a complaint about a section a box has just hidden can be reached by
    // nothing on screen.
    //
    // And so does what was said about the model itself, under the empty key.
    // A refusal about the whole of it is about the values it was submitted
    // with, so any edit is what makes it no longer true, and there is no field
    // of its own for an edit to route it through.
    function forgetField(el, name) {
        const state = el.getAttribute("data-bind-state");
        if (!state) return;

        write(dirtyKey(resolve(el, state)), true);

        const armed = (el.getAttribute("data-bind-arms") ?? "").split(" ").filter(Boolean);
        const gone = new Set(["", ...[name, ...armed].map((field) => recordKey(el, field))]);

        forget(el, state, (at) => gone.has(at));
    }

    // -------------------------------------------------------------------------
    //                                 BINDINGS
    // -------------------------------------------------------------------------

    // Each is an effect, and the element owns its effects so they can be
    // disposed when it leaves the DOM.

    const bound = new WeakMap(); // element -> Effect[]

    // What a control's own rules last said, so that they retire their own
    // verdict and nothing else. A message only the server could have decided
    // is not theirs to withdraw: they cannot recompute it, and "nothing is
    // wrong" is exactly what they answer about a field a handler refused.
    const spoken = new WeakMap(); // element -> the message its rules wrote

    const CHECKABLE = new Set(["checkbox", "radio"]);

    const BINDINGS = {
        // data-attr="{'data-favorite': $.fav ? 'true' : 'false'}"
        "data-attr": (el, source) => () => {
            const values = evaluate(source, el, null, false) || {};

            for (const [name, value] of Object.entries(values)) {
                if (value === false || value == null) el.removeAttribute(name);
                else el.setAttribute(name, value === true ? "" : String(value));
            }
        },

        // data-bind="picked" is two-way for a form control. The value flows
        // signal to element here; element to signal is the delegated listener
        // below, so a control a patch inserts needs no wiring.
        "data-bind": (el, name) => () => {
            const value = read(resolve(el, name));

            if (el.type === "checkbox") {
                // A checkbox bound to an array collects its `value`, which is
                // what makes selecting many rows need no per-row bookkeeping.
                el.checked = Array.isArray(value)
                    ? value.map(String).includes(el.value)
                    : Boolean(value);
            } else if (el.type === "radio") {
                el.checked = String(value) === el.value;
            } else {
                const written = shown(value, el.getAttribute("data-bind-kind"), el);
                if (el.value !== written) el.value = written;
            }
        },

        // data-bind-rules="<expr>" is the field's own rules, answered here and
        // written into the record its model's messages live in. One slot per
        // field, whichever side decided what is in it, which is what lets a
        // template read one place and lets this mark the control below.
        //
        // Nothing is written until the field has been edited. A form that is
        // red before it is read is worse than no validation, and without the
        // guard a patch re-inserting a control would wipe the message that
        // arrived with it.
        //
        // What is cleared is what these rules themselves put there. This runs
        // again whenever the record changes, and a field that is fine by its
        // own rules is most of what a handler refuses: without the ownership
        // check it would answer a refusal by deleting it, and every message
        // only the server can decide would last one microtask.
        "data-bind-rules": (el, source) => () => {
            const name = el.getAttribute("data-bind");
            const state = el.getAttribute("data-bind-state");
            if (!name || !state) return;

            const key = resolve(el, name);
            if (read(dirtyKey(key)) !== true) return;

            const said = String(evaluate(source, el, null, false) ?? "");
            const slot = resolve(el, state);
            const record = read(slot) ?? {};
            const at = recordKey(el, name);
            const held = record[at] ?? "";

            if (held === said) return;

            // A fresh object rather than a write in place, for the reason a
            // collection is reassigned rather than pushed into.
            if (said) {
                spoken.set(el, said);
                write(slot, { ...record, [at]: said });
            } else if (held === spoken.get(el)) {
                spoken.delete(el);
                const { [at]: _gone, ...rest } = record;
                write(slot, rest);
            }
        },

        // The control says what is wrong with it, in the attribute the
        // language already had for it. A stylesheet needs no class of ours and
        // a screen reader is told what the border says.
        // Spelled out rather than toggled: aria-invalid is a token attribute
        // whose empty value means `false`, so an attribute that is merely
        // present says the opposite of what it is here to say.
        "data-bind-state": (el, state) => () => {
            const name = el.getAttribute("data-bind");
            const record = read(resolve(el, state)) ?? {};

            if (record[recordKey(el, name)]) el.setAttribute("aria-invalid", "true");
            else el.removeAttribute("aria-invalid");
        },

        // data-class="{active: $.open}"
        "data-class": (el, source) => () => {
            const values = evaluate(source, el, null, false) || {};
            for (const [name, on] of Object.entries(values)) el.classList.toggle(name, !!on);
        },

        // data-modal="asking" shows a <dialog> as a modal while the signal
        // holds true, over whichever one is already up, and an empty value
        // shows it as it arrives. The browser brings the rest: the page
        // behind it inert, the focus kept inside and handed back after.
        "data-modal": (el, name) => () => {
            const open = name ? Boolean(read(resolve(el, name))) : true;

            if (open && !el.open) el.showModal();
            else if (!open && el.open) el.close();
        },

        // data-popover="asked" shows a popover when the signal turns true,
        // and false leaves it as it is: a page arriving declares the signal
        // again, and a panel the reader opened beside the page would close
        // on every link they follow. `togglePopover(true)` rather than
        // `showPopover()`, which throws on one already open.
        "data-popover": (el, name) => () => {
            if (read(resolve(el, name))) el.togglePopover(true);
        },

        // data-prop="{value: $.query}", for what are properties rather than
        // attributes: value, checked, indeterminate.
        "data-prop": (el, source) => () => {
            const values = evaluate(source, el, null, false) || {};

            for (const [name, value] of Object.entries(values)) {
                if (el[name] !== value) el[name] = value;
            }
        },

        // data-show="$.open" toggles the `hidden` attribute.
        "data-show": (el, source) => () => {
            el.toggleAttribute("hidden", !evaluate(source, el, null, false));
        },

        // data-text="$.name"
        "data-text": (el, source) => () => {
            // Compared first, because a morph re-runs this and replacing a
            // text node with an identical one drops a selection that was
            // sitting in it.
            const value = String(evaluate(source, el, null, false) ?? "");
            if (el.textContent !== value) el.textContent = value;
        },
    };

    // The attributes an effect is made from. Named rather than read off the
    // table twice, because the morph asks the same question of one element.
    const BOUND_ATTRIBUTES = Object.keys(BINDINGS);

    const BINDING_SELECTOR = BOUND_ATTRIBUTES.concat(
        "data-messages",
        "data-signals",
        "data-signals-root",
    )
        .map((name) => `[${name}]`)
        .join(",");

    // Declares, and never overwrites, so a morph that re-delivers the same
    // markup does not reset live state, and a name a second row declares is
    // the one the first row already put there.
    function declare(el, attribute, key, force) {
        const declared = el.getAttribute(attribute);
        if (!declared) return;

        try {
            for (const [name, value] of Object.entries(JSON.parse(declared))) {
                const slot = key(name);
                if (force || !store.has(slot)) write(slot, value);
            }
        } catch (error) {
            console.error(`[exos] bad ${attribute}:`, declared, error);
        }
    }

    // The one thing that does overwrite, and the reason is what a navigation
    // is: a different page, saying what its own signals start as. A document
    // signal outlives the element that declared it, so without this the page
    // that arrives inherits whatever the last one was left holding, and a
    // model reused with a second meaning opens on the first one's value. Only
    // the names the new document actually declares are touched, so anything it
    // does not mention keeps what it has.
    //
    // Whether a field was edited is the exception, because no document ever
    // declares it. Kept, it outlives the value this resets, and a form the
    // viewer comes back to opens with its rules judging an empty field nobody
    // has typed into. Cleared first, so those rules are already quiet by the
    // time the values they read are written.
    //
    // A form's rows are reset too, since their signals are fields of the
    // same model, only declared on the row. The morph keeps a row the
    // arriving page has in the same place, so it is never bound again and
    // its declaration is never read. For example, a roster filled by a link
    // to `?fill=true` would otherwise arrive with every box still unticked.
    //
    // Any other element's signals are the browser's own and stay. A row the
    // reader opened stays open through a reload, and a list's ticks on the
    // element around it survive paging the list.
    function reseed() {
        for (const key of store.keys()) {
            if (key.startsWith(dirtyKey(""))) write(key, false);
        }

        seed(document.documentElement);

        for (const el of document.querySelectorAll("[data-row][data-signals]")) {
            declare(el, "data-signals", (name) => `${scopeOf(el)}/${name}`, true);
        }
    }

    // The same for one element a patch brings where nothing on the page has
    // its id: it is new here rather than this page's copy of something, so it
    // starts as its own markup declares it. A dialog a handler sends with a
    // form in it is the case. Sent for one record and then for another, the
    // second opened on the first one's values, since a form's fields are
    // document signals named by its type and the first one left them behind.
    // Only the names it declares are touched, their edited flags with them,
    // so the rest of the page keeps what it holds. A form of the same type
    // the page already shows is the exception, since it shares those names;
    // see docs/roadmap/keyed-forms.md.
    function seed(root) {
        const declaring = [...root.querySelectorAll("[data-signals-root]")];
        if (root.matches("[data-signals-root]")) declaring.unshift(root);

        const unedited = (name) => {
            if (store.has(dirtyKey(name))) write(dirtyKey(name), false);
            return name;
        };

        for (const el of declaring) declare(el, "data-signals-root", unedited, true);
    }

    function bind(el) {
        if (initialized.has(el)) return;
        initialized.add(el);

        const effects = [];

        // data-signals='{"open": false}' belongs to this element, which
        // becomes the scope those names live in.
        declare(el, "data-signals", (name) => `${scopeOf(el)}/${name}`);

        // data-signals-root='{"s1f4c20a9": ""}' belongs to the document. A
        // model's fields are declared this way wherever they appear, so that
        // the signal a template binds is the one Effect::set writes.
        declare(el, "data-signals-root", (name) => name);

        // Before this element's own effects, since the expression that reads a
        // projected message is usually on the element that carried it out.
        collect(el);

        for (const [attribute, make] of Object.entries(BINDINGS)) {
            const source = el.getAttribute(attribute);
            if (source !== null) effects.push(effect(el, make(el, source)));
        }

        if (effects.length) bound.set(el, effects);
    }

    function unbind(el) {
        initialized.delete(el);

        // The element is gone, so its scope's signals are unreachable and
        // would otherwise sit in the store forever. What it declared on the
        // document stays: those names belong to the page, and the row that
        // happened to carry the declaration is not what they were about.
        const scope = scopes.get(el);

        if (scope) {
            const prefix = `${scope}/`;
            for (const name of [...store.keys()]) {
                if (name.startsWith(prefix)) store.delete(name);
            }
            scopes.delete(el);
        }

        const effects = bound.get(el);
        if (effects) {
            for (const effect of effects) dispose(effect);
            bound.delete(el);
        }
    }

    function bindTree(root) {
        if (root.nodeType !== Node.ELEMENT_NODE) return;
        if (root.matches(BINDING_SELECTOR)) bind(root);
        for (const el of root.querySelectorAll(BINDING_SELECTOR)) bind(el);

        if (root.matches(DIRECT_SELECTOR)) listenDirect(root);
        for (const el of root.querySelectorAll(DIRECT_SELECTOR)) listenDirect(el);

        // A revision renders a trashed row back as one, and what arrives new
        // is locked the way a row the reader trashed is.
        for (const row of root.querySelectorAll('[data-row="trashed"]')) lockRow(row);
        if (root.matches('[data-row="trashed"]')) lockRow(root);
    }

    function unbindTree(root) {
        if (root.nodeType !== Node.ELEMENT_NODE) return;
        unbind(root);
        for (const el of root.querySelectorAll(BINDING_SELECTOR)) unbind(el);
    }

    const observer = new MutationObserver((records) => {
        for (const record of records) {
            for (const node of record.removedNodes) {
                // A move shows up as a removal followed by an insertion. Only
                // a node that is really gone should lose its bindings, or
                // reordering a list would dispose and rebuild effects that
                // never stopped being valid.
                if (!node.isConnected) unbindTree(node);
            }

            for (const node of record.addedNodes) bindTree(node);
        }

        document.dispatchEvent(new CustomEvent("exos:mutated"));
    });

    // Nodes, and the one attribute a subscription is made of. What this tab
    // watches depends on which fragments are on the page and on the grant each
    // of them carries, so a page that comes back with fresh tokens and
    // otherwise identical markup produces no node mutation at all, and without
    // the filter the tab would go on presenting grants the server has stopped
    // honouring. That is precisely what a rotated session sends.
    observer.observe(document.documentElement, {
        attributeFilter: ["data-token"],
        childList: true,
        subtree: true,
    });

    // -------------------------------------------------------------------------
    //                                  EVENTS
    // -------------------------------------------------------------------------

    // Pure delegation, and the reason a row the server renders five seconds
    // from now needs no initialization.

    const DELEGATED = [
        "change", "click", "dblclick", "focusin", "focusout",
        "input", "keydown", "keyup", "pointerdown", "pointerup", "submit",
    ];

    // Each control listens to exactly one event. A checkbox fires `input` and
    // `change` for a single click, so handling both toggles the value twice
    // and leaves it where it started, which looks exactly like a control that
    // does not respond.
    function bindingEvent(el) {
        if (CHECKABLE.has(el.type) || el.tagName === "SELECT") return "change";
        return "input";
    }

    // An `<input>` always yields a string, but the signal's Rust type decides
    // what the server accepts: pushing "1" into a Vec<u32> fails to
    // deserialize. `data-bind-kind` carries that type across.
    //
    // A `datetime-local` control is the one that hands back something no
    // amount of parsing on the server could finish: a wall clock with no zone.
    // The zone is here, so the instant is made here.
    function coerce(value, kind, el) {
        if (kind === "number") return Number(value);
        if (kind === "bool") return value === "true";
        if (kind === "instant") return instantOf(value, zoneOf(el));
        return value;
    }

    // And the same value on its way back to the control, which wants the wall
    // clock again rather than the instant.
    function shown(value, kind, el) {
        if (kind === "instant") return wallClock(value, zoneOf(el));
        return String(value ?? "");
    }

    // The zone a control is writing in, where the time belongs to a place
    // rather than to whoever is reading.
    const zoneOf = (el) => el.getAttribute("data-bind-zone") || undefined;

    for (const type of ["change", "input"]) {
        document.addEventListener(type, (ev) => {
            const el = ev.target.closest?.("[data-bind]");
            if (!el || bindingEvent(el) !== type) return;

            const name = el.getAttribute("data-bind");
            const key = resolve(el, name);
            const current = read(key);
            const kind = el.getAttribute("data-bind-kind");

            // Edited, so this control's own rules may speak, and whatever was
            // said about the old value goes: a verdict on a value that is no
            // longer there is worse than none. Dropped here rather than by the
            // rules recomputing over it, because a field only the server can
            // judge has no rules to recompute and its message would outlive
            // every value it was ever about.
            write(dirtyKey(key), true);
            forgetField(el, name);

            if (el.type === "checkbox" && Array.isArray(current)) {
                const value = el.value;
                const next = current.map(String).includes(value)
                    ? current.filter((held) => String(held) !== value)
                    : [...current, coerce(value, kind, el)];

                write(key, next);
            } else if (CHECKABLE.has(el.type)) {
                write(key, el.type === "radio" ? coerce(el.value, kind, el) : el.checked);
            } else {
                write(key, coerce(el.value, kind, el));
            }

            // And whatever this field's rules cannot answer, once the typing
            // stops. Keyed by the field as well as by where it is declared, so
            // two checked fields in one row are two timers rather than one.
            if (el.hasAttribute("data-bind-check")) {
                debounceCall(el, `~check/${name}`, CHECKING, () => checkField(el));
            }

            // A field others depend on asks for the form again: a choice at
            // once, typing once it stops.
            const form = el.getAttribute("data-bind-revise");
            if (form) {
                debounceCall(el, "~revise", type === "input" ? CHECKING : 0, () => revise(form, el));
            }
        });
    }

    for (const type of DELEGATED) {
        document.addEventListener(type, (ev) => {
            const attribute = `data-on-${type}`;
            const el = ev.target.closest?.(`[${attribute}]`);
            if (!el) return;

            if (type === "submit") ev.preventDefault();

            // A click or a submission on an element still waiting for the last
            // one is that one again: a double click, or Enter pressed twice.
            // aria-busy already says so on the page, and sending it a second
            // time would write twice.
            if ((type === "click" || type === "submit") && waiting.has(el)) return;

            evaluate(el.getAttribute(attribute), el, ev, true);
        });
    }

    // An event that does not bubble never reaches `document`, so it is heard
    // on the element handling it instead: added as the element is bound, or
    // as a morph gives one it kept the attribute. The handler is read when the
    // event fires, the way a delegated one is, so a morph changing it needs
    // nothing, and the listener goes with the element.
    const DIRECT = ["pointerenter"];
    const DIRECT_SELECTOR = DIRECT.map((type) => `[data-on-${type}]`).join(",");
    const heard = new WeakMap();

    function listenDirect(el) {
        const types = heard.get(el) ?? new Set();
        for (const type of DIRECT) {
            const attribute = `data-on-${type}`;
            if (!el.hasAttribute(attribute) || types.has(type)) continue;

            types.add(type);
            heard.set(el, types);
            el.addEventListener(type, (ev) => {
                const source = el.getAttribute(attribute);
                if (source !== null) evaluate(source, el, ev, true);
            });
        }
    }

    // Escape, a `method="dialog"` form and a click outside under
    // `closedby="any"` all end in `close`, which does not bubble, hence the
    // capture. A bound modal says so to its signal; one that opened as it
    // arrived has said what it came to say and goes, so the next one sent
    // with its id arrives fresh rather than morphing onto a closed one.
    document.addEventListener(
        "close",
        (ev) => {
            const el = ev.target;
            if (!el.hasAttribute?.("data-modal")) return;

            const name = el.getAttribute("data-modal");
            if (name) write(resolve(el, name), false);
            else el.remove();
        },
        true,
    );

    // A bound popover opened or closed any way the browser offers, its
    // button, Escape or a click beside it, ends in `toggle`, which does not
    // bubble either. The signal follows, so the next `true` opens it again.
    document.addEventListener(
        "toggle",
        (ev) => {
            const el = ev.target;
            if (!el.hasAttribute?.("data-popover")) return;

            write(resolve(el, el.getAttribute("data-popover")), ev.newState === "open");
        },
        true,
    );

    // -------------------------------------------------------------------------
    //                                 REQUESTS
    // -------------------------------------------------------------------------

    // An action sends what it is handed and nothing else:
    //
    //     post('/files/reorder', { order: $._order })
    //
    // Not the whole signal store. Ambient state made every endpoint's real
    // inputs invisible and let a renamed signal break a handler silently; a
    // named payload puts the dependency in the call and in the handler's
    // signature, where it can be typed.

    // Every round trip is announced, so an indicator can show one that outlives
    // what a user waits for without noticing. Always balanced: `idle` is
    // dispatched from a `finally`, or a request that failed would leave the
    // page looking busy forever.
    function announce(step, detail) {
        document.dispatchEvent(new CustomEvent(`exos:${step}`, { detail }));
    }

    // Who is waiting on what, so that aria-busy is owned the way a binding owns
    // what it writes: `reapply` puts it back after a patch, and a request that
    // ends does not take it off an element another request is still on. A count
    // rather than a flag, because a debounced field and its form can both be in
    // flight at once and the first to answer is not the one that finishes it.
    const waiting = new WeakMap(); // element -> requests in flight

    function busy(el) {
        if (!el) return;

        waiting.set(el, (waiting.get(el) ?? 0) + 1);
        el.setAttribute("aria-busy", "true");
    }

    function idle(el) {
        if (!el) return;

        const left = (waiting.get(el) ?? 1) - 1;

        if (left > 0) {
            waiting.set(el, left);
            return;
        }

        waiting.delete(el);
        el.removeAttribute("aria-busy");
    }

    // Requests in flight on the whole page, and what a reconnect owes it while
    // there are any; see `caughtUp`.
    let inFlight = 0;
    let owed = null;

    async function request(method, url, el, data, model) {
        // Claimed synchronously, before anything awaits, so a call is stamped
        // with the turn it went out on.
        //
        // A model's payload keys the call by the model and the action, so two
        // calls of one action with one model answer in the order they went
        // out, whichever element made them. For example, a dialog asking for
        // a preview as it opens and again as a day is picked: the opening's
        // answer must not land after the day's and wipe it. A value sent as
        // it is has no key.
        const key = model ? `${model} ${url}` : arming;
        const turn = key ? (issued.get(key) ?? 0) + 1 : 0;
        if (key) issued.set(key, turn);

        // An answer lands only on the page it was asked on. For example, a
        // question to an assistant taking half a minute: the reader who
        // followed a link meanwhile is not pulled back by its navigation or
        // patched with what belonged to the page they left. Its own
        // navigation moves the page with it; see `consume`.
        const asked = { navigation };
        const current = () =>
            (!key || landed.get(key) === turn) && asked.navigation === navigation;

        const init = { method, headers: { "X-Exos": "true" } };
        let target = url;

        if (data !== undefined) {
            if (method === "GET") {
                const query = new URL(url, location.origin);

                for (const [key, value] of Object.entries(data)) {
                    query.searchParams.set(
                        key,
                        typeof value === "string" ? value : JSON.stringify(value),
                    );
                }

                target = query.toString();
            } else {
                init.headers["Content-Type"] = "application/json";
                init.body = JSON.stringify(data);
            }
        }

        busy(el);
        inFlight += 1;
        announce("busy", { kind: "request", method, url });

        try {
            const response = await fetch(target, init);

            // A newer call under this key has answered already, so this answer
            // is about a state the page has left. Debouncing alone does not
            // give this: two requests can still overlap on a slow connection,
            // and the older landing last paints the answer for a prefix of
            // what is in the box now.
            //
            // Only an answer arriving after a newer one is dropped, not every
            // answer a newer call overtook. Answers arriving in order are all
            // applied, so a save's reload is not lost to a preview asked for
            // while it was on its way. A failure is still said, since it may
            // be the only sign that something went wrong.
            if (key && (landed.get(key) ?? 0) > turn) {
                if (!response.ok) failed(method, url, el, init, response);
                response.body?.cancel();
                return response;
            }

            if (key) landed.set(key, turn);

            const type = response.headers?.get("content-type") ?? "";

            // An effect is applied whatever the status, and everything else is
            // applied only on success.
            //
            // A refusal is a thing the server has something to say about: which
            // field was wrong, which signal to put back, where to move the
            // caret. All of that is an Effect already, and answering 422 is how
            // a validation failure says it is one. Reading the body only on 2xx
            // meant the server could either be honest about the status or be
            // heard, never both, so the whole category came back as a console
            // line and a page that did not change.
            //
            // An error page is the other half of the rule and stays out: HTML
            // on a failure is a document about the failure, and morphing one
            // into the page would be a 500 eating the screen.
            if (type.includes("text/event-stream")) {
                await consume(response, current, asked);
                return response;
            }

            // Nothing to apply, so this is the silent failure the rule above
            // is about, and it is announced rather than swallowed.
            if (!response.ok) {
                failed(method, url, el, init, response);
                return response;
            }

            if (type.includes("text/html")) {
                const html = await response.text();
                if (current()) applyPatch(html);
            }

            return response;
        } finally {
            idle(el);
            inFlight -= 1;
            announce("idle", { kind: "request", method, url });

            if (!inFlight && owed) {
                const run = owed;
                owed = null;
                run();
            }
        }
    }

    // A request answered with a failure and nothing to apply, said rather than
    // swallowed.
    function failed(method, url, el, init, response) {
        console.error(
            `[exos] ${method} ${url} answered ${response.status} ${response.statusText}`,
            "\nsent:", init.body ?? "(no body)",
            "\nfrom:", el,
        );

        document.dispatchEvent(
            new CustomEvent("exos:error", {
                detail: { method, url, status: response.status, body: init.body },
            }),
        );
    }

    // How long a checked field waits after the last keystroke. Fixed rather
    // than declared: the rule is on the model, where there is no call site to
    // write a delay at, and a field that is checked is checked the same way
    // wherever it is rendered.
    const CHECKING = 300;

    // The one rule a control cannot answer for itself, asked of the model that
    // declares it. The pair in the URL is what the binding already carries: the
    // model it is checked by, and the field's own name.
    //
    // Deliberately not `request`. What comes back is a message rather than an
    // effect or a document, and it goes into this control's own slot: writing
    // the record would clear every other message on the form, and announcing
    // this as a round trip would put the page's progress indicator on every
    // keystroke. `aria-busy` on the control is what says a check is in flight.
    async function checkField(el) {
        const name = el.getAttribute("data-bind");
        const model = el.getAttribute("data-bind-check");
        const state = el.getAttribute("data-bind-state");
        if (!name || !model || !state) return;

        const key = resolve(el, name);
        const slot = resolve(el, state);
        const at = recordKey(el, name);

        // A value its own rules already complain about is not one to ask the
        // server about, which is the guard the extractor applies as well:
        // nothing asks the application whether an empty string is taken.
        if ((read(slot) ?? {})[at]) return;

        const asked = read(key);
        busy(el);

        try {
            const response = await fetch(`${BASE}/_exos/check/${model}/${name}`, {
                method: "POST",
                headers: { "X-Exos": "true", "Content-Type": "application/json" },
                body: JSON.stringify(asked ?? null),
            });

            if (!response.ok) {
                console.error(`[exos] ${name} could not be checked:`, response.status, el);
                return;
            }

            const said = await response.text();

            // An answer about a value nobody is holding any more is dropped.
            // Two checks can overlap on a slow connection and answer in the
            // other order, and the edit that overtook this one has already
            // retired what was said about the value it was about.
            if (!said || !Object.is(read(key), asked)) return;

            const record = read(slot) ?? {};
            if (record[at] !== said) write(slot, { ...record, [at]: said });
        } catch (error) {
            // Nothing rethrows: a check nobody asked for, made because
            // somebody is typing, must not become an unhandled rejection every
            // time the network blinks.
            console.error(`[exos] ${name} could not be checked:`, error, el);
        } finally {
            idle(el);
        }
    }

    // The form rendered again for what the reader has picked so far. The form
    // element is found by the id its handle wrote and says what it sends.
    //
    // Not `request` either: what comes back is the markup and the fields the
    // server changed, and a field is written back only while it still holds
    // what was sent, since one the reader edited meanwhile is newer than the
    // answer. Of two overlapping revisions of one form the newer wins.
    //
    // The control asked is what is busy, the way a field being checked is.
    // The form is not being sent, so it must not look as if it were, and a
    // search typed into a form would otherwise turn its submit button into a
    // spinner at every pause.
    const revisions = new Map(); // form id -> turn

    async function revise(id, control) {
        const form = document.getElementById(id);
        const source = form?.getAttribute("data-revise");
        if (!source) return;

        const sent = evaluate(source, form, null, false);
        const turn = (revisions.get(id) ?? 0) + 1;
        revisions.set(id, turn);
        busy(control);

        try {
            const response = await fetch(`${BASE}/_exos/revise/${id}`, {
                method: "POST",
                headers: { "X-Exos": "true", "Content-Type": "application/json" },
                body: JSON.stringify(sent),
            });

            // A render that failed answers the way a handler does, and an effect
            // is applied whatever the status, for the reason `request` gives.
            // What a newer revision has overtaken is dropped either way.
            if ((response.headers?.get("content-type") ?? "").includes("text/event-stream")) {
                if (revisions.get(id) === turn) await consume(response);
                return;
            }

            if (!response.ok) {
                console.error(`[exos] ${id} could not be revised:`, response.status, form);
                return;
            }

            const { patch, signals } = JSON.parse(await response.text());
            if (revisions.get(id) !== turn) return;

            applyPatch(patch);

            for (const [name, value] of Object.entries(signals)) {
                if (JSON.stringify(read(name)) === JSON.stringify(sent[name])) write(name, value);
            }
        } catch (error) {
            console.error(`[exos] ${id} could not be revised:`, error, form);
        } finally {
            idle(control);
        }
    }

    // -------------------------------------------------------------------------
    //                                  EFFECTS
    // -------------------------------------------------------------------------

    // An action answers with server-sent-event frames, the same format the
    // live stream uses, so this is the only place that interprets either.
    //
    // A step that fetches a page is waited for, so whatever follows it lands
    // on the page it arrived at rather than on the one about to be replaced.
    //
    // A slow handler streams its steps, so a newer answer under the request's
    // key can arrive while this one is still going. From then on `current`
    // says no, and the rest of this one is let go rather than applied over
    // the newer one. So it is once the reader left the page it was `asked`
    // on, except for where its own steps took them.

    async function consume(response, current = () => true, asked = null) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });

            let boundary = buffer.indexOf("\n\n");
            while (boundary !== -1) {
                if (!current()) return reader.cancel?.();
                await dispatch(buffer.slice(0, boundary));
                if (asked) asked.navigation = navigation;
                buffer = buffer.slice(boundary + 2);
                boundary = buffer.indexOf("\n\n");
            }
        }
    }

    function dispatch(frame) {
        let event = "message";
        const data = [];

        for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        }

        return apply(event, data.join("\n"));
    }

    // `granting` is false for what the stream carries. A grant is made to the
    // browser that asked for the markup, and a stream frame was rendered for
    // somebody else's request, or for none: a publish from a handler carries
    // the publisher's token, and taking it would unsubscribe every watcher
    // from the fragment the moment it first updated.
    function apply(step, payload, granting = true) {
        switch (step) {
            case "focus":
                // The same deferral a handler's focus gets, so a field this
                // burst patched in and a binding is about to unhide is
                // focusable by the time this runs.
                focusLater(payload);
                break;

            case "navigate":
                return navigate(stuck(payload), true);

            case "page":
                // A page handed over by an action is a navigation that saved a
                // fetch, so it starts the same way one does, and it is the
                // navigation the tab is on: an older fetch still in flight has
                // been overtaken by this document and must not land on it.
                navigation += 1;

                const page = new DOMParser().parseFromString(payload, "text/html");
                present(granting ? page : ungranted(page));
                reseed();
                arrived();
                break;

            case "patch":
                applyPatch(payload, granting);
                break;

            // The page it is on, fetched and morphed like any navigation, so
            // what the reader holds survives and the scroll stays where it is.
            case "reload":
                return navigate(location.href, false, null);

            case "remove":
                for (const node of document.querySelectorAll(payload)) {
                    unbindTree(node);
                    node.remove();
                }
                break;

            case "scroll":
                document.querySelector(payload)?.scrollIntoView({ behavior: "smooth" });
                break;

            case "signals":
                try {
                    Object.assign($, JSON.parse(payload));
                } catch (error) {
                    console.error("[exos] bad signals payload:", payload, error);
                }
                break;

            case "title":
                document.title = payload;
                break;

            default:
                console.warn("[exos] unknown effect step:", step);
        }
    }

    // -------------------------------------------------------------------------
    //                                 PATCHING
    // -------------------------------------------------------------------------

    // A patch is plain HTML. Every top-level element that names itself is
    // morphed over the element already carrying that name. No swap strategies
    // and no target selectors on the client: the server names what it is
    // replacing in the markup, which it had to do anyway.

    // What names an element, as a selector: a live fragment by its topic and
    // everything else by its id. It doubles as the morph's key, because the
    // two spellings cannot be confused for one another.
    function named(el) {
        const topic = el.dataset.topic;
        if (topic) return `[data-topic="${CSS.escape(topic)}"]`;

        return el.id ? `[id="${CSS.escape(el.id)}"]` : null;
    }

    // Markup with every grant taken out, so the elements it lands on keep the
    // ones they were served with; see `apply`.
    function ungranted(root) {
        for (const el of root.querySelectorAll("[data-token]")) el.removeAttribute("data-token");
        return root;
    }

    function applyPatch(html, granting = true) {
        const template = document.createElement("template");
        template.innerHTML = html;
        if (!granting) ungranted(template.content);

        for (const incoming of [...template.content.children]) {
            const selector = named(incoming);
            if (!selector) continue;

            // querySelectorAll rather than getElementById: one fragment can
            // legitimately appear more than once on a page, and those copies
            // share a topic because they are the same fragment. Updating only
            // the first would leave the rest stale.
            const existing = document.querySelectorAll(selector);

            if (existing.length) {
                for (const node of existing) morph(node, incoming.cloneNode(true));
            } else {
                // Before it is attached, so its binding finds the values it
                // declares already written rather than the ones left behind.
                seed(incoming);
                document.body.appendChild(incoming);
            }
        }
    }

    // Morphing, keyed by id and falling back to position. Preserving element
    // identity is what keeps focus, scroll, selection, media playback and
    // binding state alive across an update.
    function morph(from, to) {
        if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName) {
            from.replaceWith(to);
            bindTree(to);
            return;
        }

        if (from.nodeType === Node.TEXT_NODE || from.nodeType === Node.COMMENT_NODE) {
            if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
            return;
        }

        if (from.nodeType !== Node.ELEMENT_NODE) return;

        // An element can opt out of ever being touched: a media player, an
        // open <details>, a third-party widget.
        if (from.hasAttribute("data-preserve")) return;

        // An effect captures the expression it was bound with, and an element
        // is bound once. So a node whose binding attributes changed is not the
        // node that arrived: reusing it leaves every effect reading what the
        // page before it declared, and the reapply below writes those values
        // into this page's controls. Two forms of the same shape are how this
        // shows up, one field wearing another form's value.
        if (rebound(from, to)) {
            from.replaceWith(to);
            bindTree(to);
            return;
        }

        syncAttributes(from, to);
        listenDirect(from);
        morphChildren(from, to);
        reapply(from);

        // The markup knows whether a row is trashed but not that its controls
        // are locked for it, so the lock is read off the row again rather than
        // left to whatever the attributes just synced to.
        if (from.hasAttribute("data-row")) lockRow(from);
    }

    // Whether two same-shaped elements are live in different ways. A control
    // the server moved from one field to another is the ordinary case, and it
    // is why the value is compared rather than the presence of the attribute.
    function rebound(from, to) {
        return BOUND_ATTRIBUTES.some((name) => from.getAttribute(name) !== to.getAttribute(name));
    }

    // A binding owns what it writes, and the markup that arrives does not know
    // that. The server renders class="todo" over a row a data-class binding
    // has put "editing" on, syncAttributes takes the incoming word for it, and
    // the class is gone while the signal still says true. Nothing re-applies
    // it, because writing true over true is not a change, so the row is stuck
    // out of edit mode until something else happens to flip the signal, and
    // double-clicking it again does nothing at all.
    //
    // Re-running the element's effects after a morph is what makes the binding
    // the authority again, for everything one of them owns: class, hidden,
    // text, attributes and properties alike. A speculative write from attr_now
    // is deliberately not in that set. It has no second copy to disagree with
    // the patch, which is the whole reason it is not a signal.
    //
    // A request in flight owns aria-busy for the same reason: the request path
    // writes it and the incoming markup cannot know it, so a patch landing
    // mid-request would take the spinner away, leave the button looking ready
    // and hand the `finally` an attribute that is already gone. Owned by what
    // is still waiting rather than by what is on the element, so a marker
    // cannot outlive the request that set it either.
    function reapply(el) {
        if (waiting.has(el)) el.setAttribute("aria-busy", "true");

        const effects = bound.get(el);
        if (!effects) return;

        for (const effect of effects) run(effect);
    }

    function syncAttributes(from, to) {
        for (const { name, value } of [...to.attributes]) {
            if (from.getAttribute(name) !== value) from.setAttribute(name, value);
        }

        for (const { name } of [...from.attributes]) {
            // A subscription is granted by a request and a patch is not one: a
            // publish renders outside every request, so it has no viewer to
            // bind a token to and says nothing about one. Markup that does
            // carry a token is a fresh grant and won above, which is what
            // makes a rotated session pick the new one up.
            if (name === "data-token") continue;

            // A modal's `open` is the binding's, and taking the attribute away
            // hides the dialog without closing it, which leaves the page
            // behind it inert with nothing on top.
            if (name === "open" && from.hasAttribute("data-modal")) continue;

            // A `<details>` is opened by the reader, which the server never
            // hears of, so a form revised inside one would fold it shut.
            if (name === "open" && from.nodeName === "DETAILS") continue;

            if (!to.hasAttribute(name)) from.removeAttribute(name);
        }

        // Properties drift from their attributes once a user touches them, so
        // the server's markup has to be re-applied, unless a binding owns the
        // property. Clobbering a bound control would throw away a selection or
        // a half-typed value every time an unrelated patch arrived, which is
        // the same two-sources-of-truth mistake as mirroring server state into
        // a signal.
        const isBound = from.hasAttribute("data-bind");
        const isField = from instanceof HTMLInputElement || from instanceof HTMLTextAreaElement;

        if (!isBound && isField && from !== typedIn) {
            // A textarea has no value attribute: what it is worth is what is
            // written between its tags. Reading the attribute there finds
            // nothing, so an unbound textarea kept whatever had been typed
            // into it while an <input> in the same position took the server's
            // word, which is one control disagreeing with its neighbour about
            // who owns the value.
            const value =
                from instanceof HTMLTextAreaElement ? to.textContent : to.getAttribute("value");

            if (value !== null && from.value !== value) from.value = value;
            if (from instanceof HTMLInputElement) from.checked = to.hasAttribute("checked");
        }
    }

    function morphChildren(from, to) {
        // Index the survivors by name so a reorder moves nodes rather than
        // rebuilding them. A name two children share names neither of them, so
        // both fall back to position instead of the second stealing the first
        // and leaving them to be rebuilt on every patch.
        const keyed = new Map();
        const shared = new Set();

        for (const child of from.children) {
            const name = named(child);
            if (!name) continue;

            if (keyed.delete(name) || shared.has(name)) shared.add(name);
            else keyed.set(name, child);
        }

        const keyOf = (node) => {
            if (node.nodeType !== Node.ELEMENT_NODE) return null;

            const name = named(node);
            return name && !shared.has(name) ? name : null;
        };

        let cursor = from.firstChild;

        for (const incoming of [...to.childNodes]) {
            const key = keyOf(incoming);
            const match = key ? keyed.get(key) : null;

            if (match) {
                if (match === cursor) cursor = cursor.nextSibling;
                else from.insertBefore(match, cursor);

                morph(match, incoming);
                keyed.delete(key);
                continue;
            }

            // A same-shaped unkeyed node in the same slot updates in place.
            const held = cursor && keyOf(cursor);
            const reusable =
                cursor &&
                cursor.nodeType === incoming.nodeType &&
                cursor.nodeName === incoming.nodeName &&
                !(held && keyed.has(held)) &&
                !key;

            if (reusable) {
                const next = cursor.nextSibling;
                morph(cursor, incoming);
                cursor = next;
                continue;
            }

            const fresh = incoming.cloneNode(true);
            from.insertBefore(fresh, cursor);
            bindTree(fresh);
        }

        while (cursor) {
            const next = cursor.nextSibling;
            unbindTree(cursor);
            cursor.remove();
            cursor = next;
        }

        for (const orphan of keyed.values()) {
            unbindTree(orphan);
            orphan.remove();
        }
    }

    // -------------------------------------------------------------------------
    //                                NAVIGATION
    // -------------------------------------------------------------------------

    // The same fetch-and-morph machinery applied to whole documents, so the
    // shell keeps its identity and anything live inside it survives.

    document.addEventListener("click", (ev) => {
        if (ev.defaultPrevented || ev.button !== 0) return;
        if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;

        const link = ev.target.closest?.("a[href]");
        if (!link || link.hasAttribute("download") || link.hasAttribute("data-reload")) return;
        if (link.target && link.target !== "_self") return;
        if (!inside(link)) return;
        if (link.hash && link.pathname === location.pathname) return;

        // A detail panel opened beside a list lands on a new URL that is
        // mostly the page being read, so the link can say the reader stays
        // where they were rather than being thrown back to the top.
        ev.preventDefault();
        navigate(link.href, true, link.hasAttribute("data-keep-scroll") ? null : 0);
    });

    // A GET form is a link whose query the reader filled in, and goes the way
    // a link goes. One the page handles itself has been prevented by then, and
    // a submit button sending it somewhere of its own is left to the browser.
    document.addEventListener("submit", (ev) => {
        const form = ev.target;
        if (ev.defaultPrevented || form.method !== "get") return;
        if (form.target && form.target !== "_self") return;
        if (ev.submitter?.matches("[formaction], [formmethod], [formtarget]")) return;

        const url = query(form, ev.submitter);
        if (!inside(url)) return;

        ev.preventDefault();
        navigate(url.href, true);
    });

    // The same request while the reader is still typing. It replaces the
    // entry rather than adding one and leaves the reader where they were, so a
    // search box is not a trail of pages to go back through. A debounce that
    // fires after its form has gone has nothing left to ask for.
    function refine(el) {
        const form = el.form ?? el.closest("form");
        if (form?.isConnected) navigate(query(form).href, false, null, true);
    }

    // What the browser would load for a GET form: its action, with the fields
    // as the query.
    function query(form, submitter) {
        const url = new URL(form.action);
        url.search = new URLSearchParams(new FormData(form, submitter)).toString();
        return url;
    }

    // Outside where this application is mounted is the host's page, which
    // this runtime did not render and has no business morphing in.
    function inside(url) {
        if (url.origin !== location.origin) return false;
        return !BASE || url.pathname === BASE || url.pathname.startsWith(`${BASE}/`);
    }

    // A link to a list opens it with the query the reader last left it with
    // in this tab. Only the link's own path keeps one: the same list under a
    // record's path is a view of that record, and refining it must not change
    // what the link brings back. Storage that refuses, as a private window's
    // can, leaves every link as the server rendered it.
    function stickQueries() {
        try {
            for (const link of document.querySelectorAll("a[data-sticky-query]")) {
                const key = `exos:query:${link.pathname}`;
                if (link.pathname === location.pathname) sessionStorage.setItem(key, location.search);
                link.search = sessionStorage.getItem(key) ?? link.search;
            }
        } catch {}
    }

    // An action sending the reader to a list without a query of its own, as
    // back to it after creating a record, is a sticky link the server
    // followed: it lands on the list as the reader left it in this tab.
    function stuck(href) {
        const url = new URL(href, location.href);
        try {
            if (!url.search) url.search = sessionStorage.getItem(`exos:query:${url.pathname}`) ?? "";
        } catch {}
        return url.href;
    }

    // Where the reader was, kept on the history entry it belongs to. The
    // browser restores a position against the page still on screen, before
    // the one it belongs to has been fetched, so a morph puts it back itself.
    // Written as the reader scrolls rather than on the way out, because by the
    // time `popstate` fires the entry being left is no longer the one
    // `replaceState` writes to. On the entry, so a reload finds it as well.
    //
    // What scrolls is the window, unless the page marks the element it scrolls
    // in instead. Listened for while capturing, since an element's scroll
    // does not bubble.
    history.scrollRestoration = "manual";

    let scrolling;

    function scrollRoot() {
        return document.querySelector("[data-scroll-root]");
    }

    function scrollPageTo(y) {
        (scrollRoot() ?? window).scrollTo(0, y);
    }

    function remember() {
        clearTimeout(scrolling);
        const scroll = scrollRoot()?.scrollTop ?? window.scrollY;
        history.replaceState({ ...history.state, scroll }, "");
    }

    window.addEventListener(
        "scroll",
        () => {
            clearTimeout(scrolling);
            scrolling = setTimeout(remember, 150);
        },
        { capture: true, passive: true },
    );

    // The document on screen, without its fragment. An entry differing from
    // it in the fragment alone is the same document: following `#section`
    // adds one and fires `popstate`, and fetching the page again for it
    // would throw the reader back to the top instead of to the section.
    let onScreen = unfragmented(location.href);

    function unfragmented(href) {
        const url = new URL(href);
        url.hash = "";
        return url.href;
    }

    window.addEventListener("popstate", () => {
        clearTimeout(scrolling);

        if (unfragmented(location.href) === onScreen) {
            const scroll = history.state?.scroll;
            if (scroll != null) scrollPageTo(scroll);
            else if (location.hash) document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
            else scrollPageTo(0);
            return;
        }

        navigate(location.href, false, history.state?.scroll ?? 0);
    });

    // What a whole document arriving replaces, wherever one arrives: a
    // navigation, a page an action handed over, and a repair after a
    // reconnect all put one up and have to put up the same amount of it.
    //
    // The body, the title, and how to read the document. `lang` and `dir` are
    // on <html> rather than in it, so a morph of the body cannot reach them,
    // and a page in another language served to a tab that was reading one
    // would keep the previous language: wrong for a screen reader, for
    // hyphenation, for quotation marks, and for which side the text starts on.
    //
    // The rest of the head is not reconciled. Stylesheets and scripts have
    // lifecycles a morph cannot fake, and getting that right is a design
    // rather than a line here.
    function present(next) {
        if (announcer) next.body.append(announcer.cloneNode(true));
        morph(document.body, next.body);

        if (next.title) document.title = next.title;

        for (const name of ["lang", "dir"]) {
            const value = next.documentElement.getAttribute(name);

            if (value === null) document.documentElement.removeAttribute(name);
            else document.documentElement.setAttribute(name, value);
        }
    }

    // Which navigation the tab is on.
    //
    // Click through two links quickly and the answers come back in whatever
    // order the network decides. Only the newest one may land: the page the
    // reader asked for last is the page they are waiting for, and an older
    // answer arriving after it would take them somewhere they have left, with
    // the URL bar agreeing.
    //
    // A counter rather than the URL the repair path compares, because
    // navigating twice to the same URL is a thing people do.
    let navigation = 0;

    // The field the reader is typing a refine into, while its answer lands.
    // The answer only knows what they had typed when it was asked for, and on
    // a slow line they have typed on since, so its value would undo that.
    let typedIn = null;

    // `scroll` is where to put the reader, or `null` to leave them. `typing`
    // keeps the focused field as the reader has it.
    async function navigate(url, push, scroll = 0, typing = false) {
        const generation = ++navigation;

        announce("busy", { kind: "navigate", url });

        try {
            const response = await fetch(url, { headers: { "X-Exos-Navigate": "true" } });
            const type = response.headers?.get("content-type") ?? "text/html";

            // A file or an endpoint behind an ordinary link is not a page, and
            // parsed as one it morphs the body into nothing. The browser knows
            // what to do with it, so it is asked to.
            if (!type.includes("text/html")) {
                response.body?.cancel();
                if (generation === navigation) location.assign(url);
                return;
            }

            const html = await response.text();

            // Superseded while this was in flight. Nothing to undo: this
            // navigation never touched the document.
            if (generation !== navigation) return;

            // The page being left, while it is still the one on screen.
            if (push) remember();
            typedIn = typing ? document.activeElement : null;
            present(new DOMParser().parseFromString(html, "text/html"));
            typedIn = null;
            reseed();
            // One that neither adds an entry nor moves the reader is the page
            // being read, updated, and the caret is wherever they are typing.
            if (push || scroll !== null) arrived();
            // Without a push the entry is the one on screen, and still has to
            // say where the page came from: a refined query, or a redirect,
            // a reload after signing in answered from somewhere else.
            if (push) history.pushState(null, "", response.url || url);
            else history.replaceState(history.state, "", response.url || url);
            onScreen = unfragmented(location.href);
            stickQueries();
            if (scroll !== null) scrollPageTo(scroll);
        } catch (error) {
            // A newer navigation is the tab's answer to this one having
            // failed, and loading the URL it has moved on from would be worse
            // than the failure.
            if (generation !== navigation) return;

            console.error("[exos] navigation failed, falling back to a load:", error);
            location.assign(url);
        } finally {
            announce("idle", { kind: "navigate", url });
        }
    }

    // The caret a load would have placed. A browser honours `autofocus` while
    // the document is loading and never again: the first candidate taken, or
    // focus landing anywhere at all, settles it for the life of the document,
    // and clicking a link is enough to land it on the link. A page that arrives
    // by morph is a load as far as its markup is concerned, so it places the
    // caret itself rather than leaving the attribute to mean nothing after the
    // first navigation.
    //
    // Only whole documents. A patch is an update to the page being read, and a
    // fragment that wants the caret says so with a focus effect.
    //
    // Not on a touch screen. There a load places no caret the reader sees,
    // while focus following the tap that navigated opens the keyboard over
    // half the page before the reader has seen the form.
    //
    // Without a caret to place, the focus goes back to the start of the
    // document, where a load leaves it. Otherwise it stays on the link that
    // was clicked, which the morph kept, and the next Tab carries on in the
    // menu rather than at the top of the new page. The body takes the focus
    // for a moment only, so it never becomes a stop of its own.
    //
    // A field inside a closed dialog or a popover is not the page's caret but
    // the one that dialog or popover takes when it opens, the way a load
    // passes it over too. Focusing it would do nothing, and leave the focus
    // wherever the click before the navigation left it.
    //
    // A load also has a screen reader read the new title, which a morph never
    // does, so we say it.
    function arrived() {
        tell(document.title);
        queueMicrotask(() => {
            const field = matchMedia("(pointer: coarse)").matches
                ? null
                : [...document.querySelectorAll("[autofocus]")]
                    .find((candidate) => !candidate.closest("dialog:not([open]), [popover]"));
            if (field) return field.focus();

            document.body.tabIndex = -1;
            document.body.focus({ preventScroll: true });
            document.body.removeAttribute("tabindex");
        });
    }

    // One live region for the life of the tab, made the first time there is
    // something to say. `present` carries it into every document that arrives,
    // so the morph keeps the node a screen reader already listens to: a region
    // inserted together with its text is often not read at all.
    //
    // Emptied and filled a moment later, since a region told what it already
    // says stays silent, which is every second visit to the same page.
    let announcer = null;

    function tell(text) {
        if (!announcer) {
            announcer = document.createElement("div");
            announcer.setAttribute("aria-live", "polite");
            announcer.setAttribute("aria-atomic", "true");
            // Pinned to the corner, since without an offset it would sit
            // where it falls in the flow: under a layout as high as the
            // window, one pixel past it, which scrolls the page.
            Object.assign(announcer.style, {
                position: "absolute",
                top: "0",
                left: "0",
                width: "1px",
                height: "1px",
                overflow: "hidden",
                clipPath: "inset(50%)",
                whiteSpace: "nowrap",
            });
            document.body.append(announcer);
        }

        announcer.textContent = "";
        setTimeout(() => (announcer.textContent = text), 100);
    }

    // -------------------------------------------------------------------------
    //                              LIVE FRAGMENTS
    // -------------------------------------------------------------------------

    // One stream per tab, opened the first time an <exos-live> appears and
    // kept for the life of the page. The tab tells the server which fragments
    // it currently has on screen, and gets back patches for those and nothing
    // else.
    //
    // The client never names a topic. It reads the topic and the token the
    // server put on the element and hands them straight back, which is also
    // why there is no authorization to do here: the token is the proof, and it
    // could only have come from being served the fragment.
    //
    // It does not name the connection either. The server mints that and says it
    // in the stream's first event, because an id the client picks is an id
    // another client can guess, and naming a connection is what replaces the
    // topics it watches.

    // Whether this is a dev build, which the server says by adding `?dev` to
    // the runtime's own URL.
    //
    // There is no `cfg!` to read here and the file is the same bytes either
    // way, so the answer has to come from the server, and the script URL is the
    // channel already there for the base. It changes two things and nothing
    // else: a dev tab keeps a stream open on a page with nothing live on it, so
    // that it notices its server being rebuilt, and it answers a reconnect with
    // a reload rather than a repair.
    const DEV = new URL(SCRIPT, location.href).searchParams.has("dev");

    const BACKOFF = 1000;
    const BACKOFF_LIMIT = 30000;

    let again = false;
    let backoff = BACKOFF;
    let claiming = false;
    let connection = null;
    let greeted = false;
    let source = null;
    let subscribed = "";
    let syncPending = false;

    function openStream() {
        if (source) return;

        source = new EventSource(`${BASE}/_exos/live`);

        // Every step there is, and not the five a patch burst happens to use.
        // The stream and a handler's reply carry the same `Effect` through the
        // same parser, so a runtime that delivered half the vocabulary one way
        // round would make where an effect came from something an application
        // had to learn rather than read. A focus or a scroll from a background
        // job is rude, but it is rude in the way whoever sent it chose, and
        // answering that choice with silence is the worse surprise.
        for (const step of [
            "focus", "navigate", "page", "patch",
            "reload", "remove", "scroll", "signals", "title",
        ]) {
            source.addEventListener(step, (ev) => apply(step, ev.data, false));
        }

        // Both the introduction and the cue to subscribe. EventSource
        // reconnects on its own and the server forgets the connection when the
        // stream drops, so a reconnect is a new connection with a new id and
        // the subscription has to be re-sent under it. That makes this the only
        // place a subscription can start from: `open` fires before the greeting
        // arrives, when there is still nothing to subscribe with.
        // EventSource retries a dropped connection by itself, but gives up for
        // good on an answer that is not a stream: a proxy's 502 while the
        // server restarts, or a 500 when identifying the viewer failed. Every
        // tab open through a deploy would stop updating until reloaded, so a
        // closed stream is opened again, backing off while the answer stays the
        // same, and the greeting it earns repairs the gap like any reconnect.
        const opened = source;

        source.addEventListener("error", () => {
            if (opened !== source || opened.readyState !== EventSource.CLOSED) return;

            source = null;
            connection = null;
            setTimeout(openStream, backoff);
            backoff = Math.min(backoff * 2, BACKOFF_LIMIT);
        });

        source.addEventListener("connection", (ev) => {
            backoff = BACKOFF;
            connection = ev.data;
            subscribed = "";
            syncSubscriptions();

            // A second name means this tab was dropped and the server forgot
            // it, so something may have been published into the gap. The first
            // name has a gap of its own, between the document being served and
            // this subscription landing, but only the server knows whether
            // anything fell into it, and it says so with a `repair`.
            //
            // In a dev build the gap is a rebuild, and repairing one is the
            // wrong shape twice over: it morphs the body, where a rebuild
            // changes the head, and it keeps the stylesheet and the runtime the
            // previous build hashed. The whole document has to come back.
            if (greeted) caughtUp(DEV ? () => location.reload() : repair);

            greeted = true;
        });

        // The server saw this tab start watching a fragment that was
        // published after the tab's copy of it was served, so that publish
        // reached nobody. A rebuild is not what happened, so a dev build
        // repairs too.
        source.addEventListener("repair", () => caughtUp(repair));
    }

    // Runs what a reconnect owes the page, once no request is in flight.
    //
    // A reconnect during a request is most likely that request's doing: a
    // sign-in rotates the session, and the server ends this tab's stream with
    // the old name. The request's answer is what says what the page becomes,
    // and it may still be arriving: a streamed one patches into elements a
    // repair would morph back to how the page was served, and the dev build's
    // reload would cut it off. Waiting costs a gap no longer than the answer
    // takes.
    function caughtUp(run) {
        if (inFlight) owed = run;
        else run();
    }

    // What a reconnect or a restored document lost, fetched back.
    //
    // EventSource reconnects on its own, and the server forgets a connection
    // when its stream drops, so anything published in between reached nobody.
    // A fragment that changed during the gap stays wrong until the next publish
    // of it, which may never come.
    //
    // The server cannot repair that alone. A topic is a hash of a name and its
    // arguments, and nothing can re-invoke the function from it. The client can,
    // because the page it is on renders every fragment it is showing, so one
    // fetch of the current URL brings all of them back at once.
    //
    // It morphs without re-seeding, which is the whole difference between this
    // and a navigation. A navigation is a different page saying what its signals
    // start as; a repair is the same page arriving again, and re-seeding it
    // would empty the field somebody is typing into every time their connection
    // hiccuped. Nothing is announced either, because a repair is not a round
    // trip anybody waited for.
    async function repair() {
        const url = location.href;

        try {
            const response = await fetch(url, { headers: { "X-Exos-Navigate": "true" } });

            // Only a page repairs a page. A 404 or an error page carries no
            // fragments to restore, and morphing one in would turn a hiccup
            // into a lost document.
            if (!response.ok) return;

            const next = new DOMParser().parseFromString(await response.text(), "text/html");

            // The tab may have gone somewhere else while this was in flight. A
            // navigation fetches the page it lands on, so it has already
            // repaired whatever the gap cost; laying the page it left over the
            // page it is on would be the worse bug of the two.
            if (location.href !== url) return;

            present(next);
        } catch (error) {
            // Quietly, and without the fallback to a full load that a
            // navigation makes. The network may still be unsteady, and a
            // stale fragment until the next reconnect is the smaller failure.
            console.error("[exos] could not repair the page:", error);
        }
    }

    // Coalesced: a patch that replaces fifty rows should produce one request
    // rather than fifty.
    function scheduleSync() {
        if (syncPending) return;
        syncPending = true;

        queueMicrotask(() => {
            syncPending = false;
            syncSubscriptions();
        });
    }

    async function syncSubscriptions() {
        const live = [...document.querySelectorAll("exos-live[data-topic][data-token]")];

        // A dev build opens one whatever the page holds, because the stream
        // going away is how it learns the server was rebuilt, and a page under
        // development is exactly the page with nothing live on it yet.
        if (!live.length && !source && !DEV) return;

        openStream();

        // The id arrives on the stream, so a mutation landing before it has
        // nothing to subscribe with. The greeting syncs when it does, and it
        // reads the DOM again rather than replaying whatever was pending here.
        if (!connection) return;

        // A set, not a list. The server keeps these in a hash set, so neither
        // the order the fragments sit in the document nor the same fragment
        // appearing twice on the page changes what this connection watches, and
        // the comparison below has to agree. Canonicalising is what makes a
        // drag silent: reordering a row is a real DOM move, so the pairs come
        // back in a new order, and comparing them in document order posted an
        // identical subscription on every pointer move.
        const tokens = new Map(live.map((el) => [el.dataset.topic, el.dataset.token]));
        const topics = [...tokens.keys()].sort().map((topic) => [topic, tokens.get(topic)]);

        // The visible set usually survives a patch unchanged, and re-sending
        // it would be pure chatter.
        const encoded = JSON.stringify(topics);
        if (encoded === subscribed) return;

        // One claim in flight at a time. The server takes whichever arrives
        // last, so two racing could leave it holding the older set while the
        // tab believes it said the newer one. A change meanwhile is sent once
        // this answers, read off the page as it is by then.
        if (claiming) {
            again = true;
            return;
        }

        subscribed = encoded;
        claiming = true;

        // When each copy was served, which is how the server tells a publish
        // this tab missed from one it got. Left out of the comparison above:
        // a fragment it already watches was sent every publish, whatever copy
        // a navigation brought in.
        const served = Object.fromEntries(
            live
                .filter((el) => el.dataset.served)
                .map((el) => [el.dataset.topic, Number(el.dataset.served)]),
        );

        try {
            const response = await fetch(`${BASE}/_exos/subscribe`, {
                method: "POST",
                headers: { "X-Exos": "true", "Content-Type": "application/json" },
                body: JSON.stringify({ connection, topics, served }),
            });

            // The server forgot us, so the stream is stale: drop it and let
            // EventSource open a fresh one, which arrives with an id of its own.
            if (response.status === 410) {
                connection = null;
                subscribed = "";
                source?.close();
                source = null;
                openStream();
            } else if (!response.ok) {
                // A 500 or a 503 leaves the server watching whatever it was
                // watching before, and the comparison above means nothing asks
                // again while the visible set holds still. Forgetting what was
                // claimed is what makes the next mutation retry, rather than
                // the tab believing a fragment is subscribed for as long as it
                // stays on screen.
                subscribed = "";
            }
        } catch (error) {
            console.error("[exos] could not subscribe:", error);
            subscribed = "";
        } finally {
            claiming = false;

            if (again) {
                again = false;
                syncSubscriptions();
            }
        }
    }

    document.addEventListener("exos:mutated", scheduleSync);

    // -------------------------------------------------------------------------
    //                              PUBLIC SURFACE
    // -------------------------------------------------------------------------

    window.exos = {
        // Where this application's URLs start, for a plugin that has to build
        // one. Empty at the root, and never with a trailing slash.
        base: BASE,

        // The global signal namespace. Reads and writes here resolve from the
        // document root, so they see what `data-signals-root` declared and
        // nothing an element holds. That is what an effect's `signals` step
        // writes, and why a model's fields are declared on the document.
        //
        // A plugin writing a signal a template will read must use `setIn`: the
        // template's expression resolves against its own element, and a name
        // declared on an enclosing scope is a different signal from the global
        // one that happens to share its spelling.
        signals: $,

        // Writes `name` in the scope `el` resolves it to, which is the lookup
        // an expression on `el` would do.
        setIn(el, name, value) {
            write(resolve(el, name), value);
        },

        // Reads `name` as `el` would see it.
        readIn(el, name) {
            return read(resolve(el, name));
        },

        applyPatch,
        bindTree,
        effect,
        dispose,
        evaluate,
        morph,
        navigate,
        unbindTree,

        // Registers an extra delegated event type, custom events included.
        listen(type) {
            if (DELEGATED.includes(type)) return;
            DELEGATED.push(type);

            document.addEventListener(type, (ev) => {
                const el = ev.target.closest?.(`[data-on-${type}]`);
                if (el) evaluate(el.getAttribute(`data-on-${type}`), el, ev, true);
            });
        },

        // Registers a binding attribute, applied to existing and future nodes.
        binding(name, make) {
            BINDINGS[name] = make;

            for (const el of document.querySelectorAll(`[${name}]`)) {
                unbind(el);
                bind(el);
            }
        },
    };

    bindTree(document.documentElement);
    stickQueries();

    // A reload lands on the entry it left, and on where the reader was in it.
    if (history.state?.scroll) scrollPageTo(history.state.scroll);

    // The observer only fires on changes, so a page that arrives with live
    // fragments already in it would never announce them and would receive
    // nothing until something else happened to mutate the DOM.
    syncSubscriptions();

    // A page the back/forward cache kept comes back whole, scripts and all,
    // with every publish since missed. Nothing loads then, so `pageshow` is
    // what says it came back, and one repair catches it up as after a
    // reconnect. Anything else Back or a duplicated tab shows is fetched
    // anew, since a page is never stored.
    addEventListener("pageshow", (ev) => {
        if (ev.persisted) repair();
    });
})();
