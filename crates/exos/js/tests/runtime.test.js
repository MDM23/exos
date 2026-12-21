// Tests for the client runtime.
//
// Everything here is the half of the framework Rust cannot reach. The server
// side is checked by the crate's own tests, which assert what is rendered; the
// bugs that got through were all on this side of the boundary, in scoping,
// morphing and the two of them meeting.

import assert from "node:assert/strict";
import { test } from "node:test";

import { after, boot, bootDev, bootUnder, settled } from "./harness.js";

/** One row, declaring a signal and binding a class to it. */
const row = (id = "row") =>
    `<li id="${id}" class="row" data-signals='{"open":false}' ` +
    `data-class='{"open": $.open}'><span class="hit">x</span></li>`;

test("a signal belongs to the element that declared it", async () => {
    const window = boot(`<ul>${row("one")}${row("two")}</ul>`);

    window.exos.setIn(window.document.querySelector("#one .hit"), "open", true);
    await settled();

    assert.ok(window.document.getElementById("one").classList.contains("open"));
    assert.ok(!window.document.getElementById("two").classList.contains("open"));
});

test("an element leaving the page takes its signals with it", async () => {
    const window = boot(`<ul id="list">${row()}</ul>`);

    window.exos.setIn(window.document.querySelector(".hit"), "open", true);
    await settled();

    window.exos.applyPatch(`<ul id="list"></ul>`);
    await settled();

    assert.equal(Object.keys(window.exos.signals).length, 0);
});

// The bug: switching filters replaces the wrapper around a list, because a live
// fragment's id carries the filter. The new row is built before the old one is
// torn down, both carry the same id, and the departing row's cleanup deleted
// the arriving row's signals.
test("two elements with one id do not share a scope", async () => {
    const window = boot(`<div id="host"><div id="wrap-a"><ul>${row()}</ul></div></div>`);

    const host = window.document.getElementById("host");
    const next = window.document.createElement("div");
    next.id = "host";
    next.innerHTML = `<div id="wrap-b"><ul>${row()}</ul></div>`;

    window.exos.morph(host, next);

    window.exos.setIn(window.document.querySelector("#wrap-b .hit"), "open", true);
    await settled();

    assert.ok(window.document.querySelector("#wrap-b li").classList.contains("open"));
});

// The bug: the server renders class="row", knowing nothing about a class the
// browser owns, and the morph took the incoming markup's word for it. The
// signal still said true, so nothing ever put the class back.
test("a binding survives the markup that morphs over it", async () => {
    const window = boot(`<ul id="list">${row()}</ul>`);
    const before = window.document.getElementById("row");

    window.exos.setIn(window.document.querySelector(".hit"), "open", true);
    await settled();
    assert.ok(before.classList.contains("open"));

    window.exos.applyPatch(`<ul id="list">${row()}</ul>`);
    await settled();

    assert.ok(before.classList.contains("open"), "the class came back");
    assert.equal(window.document.getElementById("row"), before, "and the row is the same one");
});

// The bug: a model's fields are what a handler writes with Effect::set, which
// the client applies against the document, so a field declared into an
// element's scope was a different signal of the same name.
test("a document signal is reachable however deep it was declared", async () => {
    const window = boot(
        `<section><form data-signals-root='{"draft":""}'>` +
            `<input data-bind="draft" data-bind-kind="string"></form></section>`,
    );

    // What an effect's signals step does.
    Object.assign(window.exos.signals, { draft: "written by the server" });
    await settled();

    assert.equal(window.document.querySelector("input").value, "written by the server");
});

// The other half of the same rule, and the reason a model's fields are not
// declared the way a signal() handle is.
test("an element's signal is not reachable from the document", async () => {
    const window = boot(
        `<section data-signals='{"draft":""}'>` +
            `<input data-bind="draft" data-bind-kind="string"></section>`,
    );

    Object.assign(window.exos.signals, { draft: "written by the server" });
    await settled();

    assert.equal(window.document.querySelector("input").value, "");
});

test("a declaration never overwrites a value the page is already holding", async () => {
    const window = boot(`<ul id="list">${row()}</ul>`);

    window.exos.setIn(window.document.querySelector(".hit"), "open", true);
    await settled();

    window.exos.applyPatch(`<ul id="list">${row()}</ul>`);
    await settled();

    assert.equal(window.exos.readIn(window.document.querySelector(".hit"), "open"), true);
});

const asking = (inside = "") =>
    `<div id="row" data-signals='{"asking":false}'>` +
    `<dialog id="ask" data-modal="asking">${inside}</dialog></div>`;

test("a modal follows its signal, and closing it says so to the signal", async () => {
    const window = boot(asking());
    const row = window.document.getElementById("row");
    const dialog = window.document.getElementById("ask");

    window.exos.setIn(row, "asking", true);
    await settled();
    assert.ok(dialog.open);

    dialog.close();
    await settled();
    assert.equal(window.exos.readIn(row, "asking"), false, "Escape reached the signal");
});

// The bug this guards: the server never renders `open`, so a morph took the
// attribute away and hid the dialog without closing it, leaving the page
// behind it inert with nothing on top.
test("a patch landing on an open modal leaves it open", async () => {
    const window = boot(asking());
    window.exos.setIn(window.document.getElementById("row"), "asking", true);
    await settled();

    window.exos.applyPatch(asking("<p>three invoices depend on it</p>"));
    await settled();

    const dialog = window.document.getElementById("ask");
    assert.ok(dialog.open);
    assert.equal(dialog.textContent, "three invoices depend on it");
});

test("a patch landing on a details the reader opened leaves it open", async () => {
    const fold = (inside) => `<form id="move"><details><summary>Move</summary>${inside}</details></form>`;
    const window = boot(fold("<p>old club</p>"));
    window.document.querySelector("details").open = true;

    window.exos.applyPatch(fold("<p>new club</p>"));
    await settled();

    const details = window.document.querySelector("details");
    assert.ok(details.open);
    assert.equal(details.textContent, "Movenew club");
});

const panel = (asked) =>
    `<aside id="panel" popover="manual" data-popover="asked" ` +
    `data-signals-root='{"asked":${asked}}'></aside>`;

test("a popover opens when its signal turns true, and closing it says so", async () => {
    const window = boot(`<main></main>${panel(false)}`);
    const aside = window.document.getElementById("panel");
    assert.ok(!aside.showing);

    window.exos.signals.asked = true;
    await settled();
    assert.ok(aside.showing);

    aside.hidePopover();
    await settled();
    assert.equal(window.exos.signals.asked, false, "the close reached the signal");
});

// What the binding is for: a page answering a question opens the panel, and
// one declaring it closed leaves a panel the reader opened as it is.
test("a navigation opens a popover its page declares open, and closes none", async () => {
    const page = (asked) =>
        `<!DOCTYPE html><html><head><title>next</title></head><body>` +
        `<main></main>${panel(asked)}</body></html>`;
    const window = boot(`<main></main>${panel(false)}`);
    const aside = window.document.getElementById("panel");

    window.fetch = async () => ({ text: async () => page(true), url: "http://localhost/asked" });
    await window.exos.navigate("http://localhost/asked", true);
    await settled();
    assert.ok(aside.showing, "the answering page opened it");

    window.fetch = async () => ({ text: async () => page(false), url: "http://localhost/next" });
    await window.exos.navigate("http://localhost/next", true);
    await settled();
    assert.ok(aside.showing, "the next page left it open");
});

test("a modal a handler sends opens as it arrives and goes once closed", async () => {
    const window = boot(`<main></main>`);
    const sent = `<dialog id="confirm" data-modal=""><p>Sure?</p></dialog>`;

    window.exos.applyPatch(sent);
    await settled();
    assert.ok(window.document.getElementById("confirm").open);

    window.document.getElementById("confirm").close();
    assert.equal(window.document.getElementById("confirm"), null);

    window.exos.applyPatch(sent);
    await settled();
    assert.ok(window.document.getElementById("confirm").open, "the next one arrives fresh");
});

// The bug: a dialog sent with the form for one filter, then for another. The
// form's fields are document signals named by its type, so the second form
// opened on the first one's field, and the server rendered it for that one.
test("a form a handler sends again starts as its own markup declares it", async () => {
    const window = boot(`<main></main>`);
    const sent = (field) =>
        `<dialog id="filter" data-modal=""><form data-signals-root='{"field":"${field}"}'>` +
        `<input data-bind="field" data-bind-kind="string"></form></dialog>`;

    window.exos.applyPatch(sent("age"));
    await settled();
    window.document.getElementById("filter").close();

    window.exos.applyPatch(sent("gender"));
    await settled();

    assert.equal(window.exos.signals.field, "gender");
    assert.equal(window.document.querySelector("input").value, "gender");
});

test("a form a patch morphs keeps what the reader typed", async () => {
    const form = `<form id="f" data-signals-root='{"draft":""}'><input data-bind="draft" data-bind-kind="string"></form>`;
    const window = boot(`<main>${form}</main>`);

    const field = window.document.querySelector("input");
    field.value = "half typed";
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
    await settled();

    window.exos.applyPatch(form);
    await settled();

    assert.equal(window.exos.signals.draft, "half typed");
});

test("a navigation starts the page as its own markup declares it", async () => {
    const page = (draft) =>
        `<!DOCTYPE html><html><head><title>next</title></head><body>` +
        `<main data-signals-root='{"draft":"${draft}"}'>` +
        `<input data-bind="draft" data-bind-kind="string"></main></body></html>`;

    const window = boot(
        `<main data-signals-root='{"draft":""}'>` +
            `<input data-bind="draft" data-bind-kind="string"></main>`,
    );

    const field = window.document.querySelector("input");
    field.value = "half typed";
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
    await settled();
    assert.equal(window.exos.signals.draft, "half typed");

    window.fetch = async () => ({ text: async () => page(""), url: "http://localhost/next" });
    await window.exos.navigate("http://localhost/next", true);
    await settled();

    assert.equal(window.exos.signals.draft, "", "the arriving page said it starts empty");
});

// The bug: a row's fields live on the row, and a navigation reseeded the
// document's signals alone. The morph kept the row, so it was never bound
// again, and a roster filled by a link to `?fill=true` arrived with every
// box still unticked until the page was reloaded.
test("a navigation starts a row the morph kept as its own markup declares it", async () => {
    const row = (on) =>
        `<div id="row" data-row="" data-signals='{"on":${on}}' data-class='{"lit": $.on}'></div>`;
    const window = boot(row(false));

    window.fetch = async () => ({
        text: async () => `<!DOCTYPE html><html><head><title>next</title></head><body>${row(true)}</body></html>`,
        url: "http://localhost/next",
    });
    await window.exos.navigate("http://localhost/next", true);
    await settled();

    assert.ok(window.document.getElementById("row").classList.contains("lit"));
});

// The other half: a reload or a refined search is the same page, updated,
// and a row the reader opened stays open through it.
test("a reload keeps a row the reader opened as it was", async () => {
    const window = boot(`<ul>${row("one")}</ul>`);

    window.exos.setIn(window.document.querySelector(".hit"), "open", true);
    await settled();

    window.fetch = async () => ({
        text: async () => `<!DOCTYPE html><html><head><title>t</title></head><body><ul>${row("one")}</ul></body></html>`,
        url: "http://localhost/",
    });
    await window.exos.navigate("http://localhost/", false, null);
    await settled();

    assert.ok(window.document.getElementById("one").classList.contains("open"));
});

// The bug the first fix brought: it reset every element's signals, and a
// list keeps its ticks on the element around it, so paging the list on to
// its next page forgot every row ticked on the first.
test("paging a list keeps the ticks on the element around it", async () => {
    const list = `<div id="list" data-signals='{"on":false}' data-class='{"lit": $.on}'></div>`;
    const window = boot(list);

    window.exos.setIn(window.document.getElementById("list"), "on", true);
    await settled();

    window.fetch = async () => ({
        text: async () => `<!DOCTYPE html><html><head><title>t</title></head><body>${list}</body></html>`,
        url: "http://localhost/?after=50",
    });
    await window.exos.navigate("http://localhost/?after=50", true);
    await settled();

    assert.ok(window.document.getElementById("list").classList.contains("lit"));
});

// An ordinary link to a download or an endpoint, which the browser knows what
// to do with and a morph turns into an empty page.
test("a link to something that is not a page is left to the browser", async () => {
    const window = boot(`<p id="here">here</p><a href="/export.csv">export</a>`);
    window.transport.responses.body = "a,b\n1,2";
    window.transport.responses.type = "text/csv";

    window.document.querySelector("a").click();
    await settled();

    assert.equal(window.transport.requests[0].url, "http://localhost/export.csv");
    assert.equal(window.transport.navigations.length, 1, "the browser is asked to load it");
    assert.equal(window.document.getElementById("here").textContent, "here");
});

test("a link that keeps the scroll stays where a navigation would reset it", async () => {
    const window = boot(`<a href="/orders/7" data-keep-scroll>open</a><a href="/orders">list</a>`);
    const scrolls = [];
    window.scrollTo = (x, y) => scrolls.push([x, y]);
    const [inPlace, plain] = window.document.querySelectorAll("a");

    inPlace.click();
    await settled();
    assert.equal(window.transport.requests.length, 1, "it is still a navigation");
    assert.deepEqual(scrolls, []);

    plain.click();
    await settled();
    assert.deepEqual(scrolls, [[0, 0]]);
});

test("a GET form navigates to its query the way a link would", async () => {
    const window = boot(
        `<form action="/members"><input name="q" value="anna"><button>go</button></form>` +
            `<form method="post" action="/members"><button>send</button></form>`,
    );
    const [search, send] = window.document.querySelectorAll("button");

    search.click();
    await settled();
    assert.equal(window.transport.requests[0].url, "http://localhost/members?q=anna");
    assert.equal(window.location.href, "http://localhost/members?q=anna");
    assert.equal(window.history.length, 2);

    send.click();
    await settled();
    assert.equal(window.transport.requests.length, 1, "a POST form is the browser's");
});

// The bug this guards: each keystroke added a page to go back through.
test("refining a form replaces the page being read rather than adding one", async () => {
    const window = boot(
        `<form action="/members" data-on-input="refine()"><input name="q"></form>`,
    );
    const input = window.document.querySelector("input");

    input.value = "an";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    await settled();

    assert.equal(window.location.href, "http://localhost/members?q=an");
    assert.equal(window.history.length, 1);
});

// The bug: on a slow line the answer to "an" landed after "ann" was typed, and
// wrote "an" back into the box the reader was still typing in.
test("a refine's answer leaves the field being typed in as the reader has it", async () => {
    const form = (q) =>
        `<form action="/members" data-on-input="refine()"><input name="q" value="${q}"></form>`;
    const window = boot(form(""));
    const input = window.document.querySelector("input");

    let release;
    window.transport.responses.held = new Promise((resolve) => (release = resolve));
    window.transport.responses.body = `<!DOCTYPE html><html><body>${form("an")}</body></html>`;

    input.focus();
    input.value = "an";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.value = "ann";
    release();
    await settled();

    assert.equal(window.document.querySelector("input").value, "ann");
});

test("a sticky link brings back the query its own path was left with", async () => {
    const window = boot(
        `<a id="nav" href="/members" data-sticky-query>members</a>` +
            `<a id="search" href="/members?q=anna">anna</a>` +
            `<a id="club" href="/clubs/7/members?q=bert">club</a>`,
    );
    const nav = () => window.document.getElementById("nav");

    window.document.getElementById("search").click();
    await settled();
    assert.equal(nav().search, "?q=anna");

    window.document.getElementById("club").click();
    await settled();
    assert.equal(nav().search, "?q=anna", "a record's view keeps nothing");
});

// The bug: a navigation put the reader at the top whichever way they came, so
// going back to a long list lost the place they had scrolled it to.
test("going back puts the reader where they were on that page", async () => {
    const window = boot(`<a href="/orders/7">open</a>`);
    const scrolls = [];
    window.scrollTo = (x, y) => scrolls.push([x, y]);
    Object.defineProperty(window, "scrollY", { configurable: true, value: 300 });

    window.document.querySelector("a").click();
    await settled();
    assert.deepEqual(scrolls, [[0, 0]], "a new page starts at the top");

    window.history.back();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await settled();

    assert.equal(window.location.pathname, "/");
    assert.deepEqual(scrolls.at(-1), [0, 300]);
});

// The bug: following a link to a section of the page fired `popstate`, which
// fetched the page again and put the reader at its top, not at the section.
test("a link to a section of the page stays on the page", async () => {
    const window = boot(`<a href="#later">later</a><section id="later"></section>`);
    const scrolls = [];
    window.scrollTo = (x, y) => scrolls.push([x, y]);

    window.document.querySelector("a").click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await settled();

    assert.equal(window.location.hash, "#later");
    assert.equal(window.transport.requests.length, 0, "nothing is fetched");
    assert.deepEqual(scrolls, [], "nothing puts the reader at the top");
});

// The bug: a page scrolling in an element rather than the window was put back
// at the window's position, which is always the top.
test("a page that scrolls in its own element is put back in that element", async () => {
    const window = boot(`<main data-scroll-root><a href="/orders/7">open</a></main>`);
    const main = window.document.querySelector("main");
    const scrolls = [];
    main.scrollTo = (x, y) => scrolls.push([x, y]);
    main.scrollTop = 300;
    main.dispatchEvent(new window.Event("scroll"));
    await new Promise((resolve) => setTimeout(resolve, 200));

    window.document.querySelector("a").click();
    await settled();
    assert.deepEqual(scrolls, [[0, 0]], "a new page starts at the top");

    window.history.back();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await settled();

    assert.deepEqual(scrolls.at(-1), [0, 300]);
});

// Nested under `/admin`, the rest of the origin is the host application's, and
// a page this runtime did not render is not one to morph in.
test("a link outside where the application is mounted is not intercepted", async () => {
    const window = bootUnder("/admin", `<a href="/home">home</a><a href="/admin/next">next</a>`);
    const [outside, inside] = window.document.querySelectorAll("a");

    outside.click();
    await settled();
    assert.equal(window.transport.requests.length, 0);

    inside.click();
    await settled();
    assert.equal(window.transport.requests[0].url, "http://localhost/admin/next");
});

// A page in another language is served as one and has to be read as one. `lang`
// and `dir` sit on <html>, which a morph of the body cannot reach, so a
// navigation used to leave the previous language in place: a screen reader in
// the wrong voice, hyphenation by the wrong rules, and the text starting on the
// wrong side of the box.
test("a navigation brings the language of the page it lands on", async () => {
    const window = boot(`<p>hello</p>`);
    window.document.documentElement.lang = "en";

    const page = (attributes) => async () => ({
        text: async () =>
            `<!DOCTYPE html><html ${attributes}><head><title>next</title></head>` +
            `<body><p>next</p></body></html>`,
        url: "http://localhost/next",
    });

    window.fetch = page(`lang="ar" dir="rtl"`);
    await window.exos.navigate("http://localhost/next", true);
    await settled();

    assert.equal(window.document.documentElement.lang, "ar");
    assert.equal(window.document.documentElement.dir, "rtl");

    // And a page that says nothing about its language does not inherit the
    // one before it, which would be the same lie the other way round.
    window.fetch = page("");
    await window.exos.navigate("http://localhost/plain", true);
    await settled();

    assert.ok(!window.document.documentElement.hasAttribute("lang"));
    assert.ok(!window.document.documentElement.hasAttribute("dir"));
});

// Click through two links quickly and the answers come back in whatever order
// the network decides. Only the newest may land: the older one's page, and the
// URL that goes with it, are somewhere the reader has already left.
test("an older navigation does not land on the page a newer one put up", async () => {
    const window = boot(`<main id="page">first</main>`);

    const answers = [];
    window.fetch = (url) =>
        new Promise((resolve) =>
            answers.push(() =>
                resolve({
                    text: async () =>
                        `<!DOCTYPE html><html><head><title>${url}</title></head>` +
                        `<body><main id="page">${url}</main></body></html>`,
                    url,
                }),
            ),
        );

    const slow = window.exos.navigate("http://localhost/a", true);
    const quick = window.exos.navigate("http://localhost/b", true);

    // The second click answers first and the first click answers last, which
    // is the whole of what the network is allowed to do here.
    answers[1]();
    await quick;
    answers[0]();
    await slow;
    await settled();

    assert.equal(window.document.getElementById("page").textContent, "http://localhost/b");
    assert.equal(window.document.title, "http://localhost/b");
    assert.equal(window.location.href, "http://localhost/b");
});

// A textarea's value is what is written between its tags rather than an
// attribute, so reading `value` off the incoming element found nothing and the
// control kept what had been typed into it. The input beside it took the
// server's word, which is two controls disagreeing about who owns a value.
test("an unbound textarea takes the value the server sent, like the input beside it", async () => {
    const window = boot(
        `<form id="form"><textarea>first</textarea><input value="first"></form>`,
    );

    const note = window.document.querySelector("textarea");
    const title = window.document.querySelector("input");

    note.value = "half typed";
    title.value = "half typed";

    window.exos.applyPatch(
        `<form id="form"><textarea>second</textarea><input value="second"></form>`,
    );
    await settled();

    assert.equal(title.value, "second");
    assert.equal(note.value, "second");
    assert.ok(note.isConnected, "and it is the same control, not a rebuilt one");
});


test("a navigation places the caret the arriving page asks for", async () => {
    const window = boot(`<a href="/next">next</a>`);

    // Where a click leaves the focus, and what ends the browser's own
    // autofocus for the life of the document.
    window.document.querySelector("a").focus();

    window.fetch = async () => ({
        text: async () =>
            `<!DOCTYPE html><html><head><title>next</title></head>` +
            `<body><input id="field" autofocus></body></html>`,
        url: "http://localhost/next",
    });

    await window.exos.navigate("http://localhost/next", true);
    await settled();

    assert.equal(window.document.activeElement, window.document.getElementById("field"));
});

test("a navigation passes over the caret of a closed dialog or a popover", async () => {
    const window = boot(`<a href="/next">next</a>`);
    window.document.querySelector("a").focus();

    // A search in the bar's dialog and a panel's field come before the
    // page's own field, and only theirs is asked for on the next visit.
    const page = (own) =>
        `<!DOCTYPE html><html><head><title>next</title></head><body>` +
        `<dialog><input id="search" autofocus></dialog>` +
        `<div popover><textarea id="panel" autofocus></textarea></div>` +
        (own ? `<input id="field" autofocus>` : ``) +
        `</body></html>`;

    window.fetch = async () => ({ text: async () => page(true), url: "http://localhost/next" });
    await window.exos.navigate("http://localhost/next", true);
    await settled();

    assert.equal(window.document.activeElement, window.document.getElementById("field"));

    window.fetch = async () => ({ text: async () => page(false), url: "http://localhost/next" });
    await window.exos.navigate("http://localhost/next", true);
    await settled();

    assert.equal(window.document.activeElement, window.document.body);
});

test("a navigation without a caret starts the focus over and says the title", async () => {
    const window = boot(`<a href="/next">next</a>`);
    const link = window.document.querySelector("a");
    link.focus();

    // The link survives the morph, which is what used to keep the focus on
    // it, and the second visit has a title the region already says.
    window.fetch = async () => ({
        text: async () =>
            `<!DOCTYPE html><html><head><title>next</title></head>` +
            `<body><a href="/next">next</a></body></html>`,
        url: "http://localhost/next",
    });

    await window.exos.navigate("http://localhost/next", true);
    await settled();

    assert.equal(window.document.querySelector("a"), link);
    assert.equal(window.document.activeElement, window.document.body);
    assert.ok(!window.document.body.hasAttribute("tabindex"));

    await after(150);
    const region = window.document.querySelector("[aria-live]");
    assert.equal(region.textContent, "next");

    await window.exos.navigate("http://localhost/next", true);
    await settled();

    assert.equal(window.document.querySelector("[aria-live]"), region, "the morph keeps the region");
    assert.equal(region.textContent, "");
    await after(150);
    assert.equal(region.textContent, "next");
});

test("a navigation on a touch screen leaves the caret to the reader", async () => {
    const window = boot(`<a href="/next">next</a>`);
    window.matchMedia = (media) => ({ matches: media === "(pointer: coarse)", media });

    window.fetch = async () => ({
        text: async () =>
            `<!DOCTYPE html><html><head><title>next</title></head>` +
            `<body><input id="field" autofocus></body></html>`,
        url: "http://localhost/next",
    });

    await window.exos.navigate("http://localhost/next", true);
    await settled();

    assert.notEqual(window.document.activeElement, window.document.getElementById("field"));
});

test("a control keeps what the viewer typed when a patch lands on it", async () => {
    const window = boot(
        `<form id="form"><input id="field" data-bind="draft" data-bind-kind="string"></form>`,
    );

    const field = window.document.getElementById("field");
    field.value = "half typed";
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
    await settled();

    window.exos.applyPatch(
        `<form id="form"><input id="field" value="" data-bind="draft" data-bind-kind="string"></form>`,
    );
    await settled();

    assert.equal(window.document.getElementById("field").value, "half typed");
});

/**
 * A control carrying rules and the record they are written into.
 *
 * The record is declared the way a model handle declares it, so that reading a
 * field out of it never lands on an undefined.
 */
const validated = (rules = `$.draft.length === 0 ? "needed" : ""`) =>
    `<input id="field" data-signals-root='{"errors":{}}' data-bind="draft" ` +
    `data-bind-kind="string" data-bind-state="errors" data-bind-rules='${rules}'>`;

/** Types into the control and lets the effects settle. */
async function type(window, value) {
    const field = window.document.getElementById("field");
    field.value = value;
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
    await settled();
}

// A form that is red before it is read is worse than no validation, so nothing
// a field says about itself is written until it has been edited.
test("a field says nothing about itself until it is edited", async () => {
    const window = boot(validated());
    await settled();

    assert.deepEqual({ ...window.exos.signals.errors }, {});
    assert.equal(window.document.getElementById("field").hasAttribute("aria-invalid"), false);

    await type(window, "");

    assert.equal(window.exos.signals.errors.draft, "needed");
});

// The mark is what a stylesheet and a screen reader both read, and it has to
// say `true`: an empty aria-invalid means false, so a merely present attribute
// says the opposite of what it is there to say.
test("an invalid control marks itself in the attribute the language has", async () => {
    const window = boot(validated());

    await type(window, "");
    assert.equal(window.document.getElementById("field").getAttribute("aria-invalid"), "true");

    await type(window, "filled in");
    assert.equal(window.document.getElementById("field").hasAttribute("aria-invalid"), false);
});

// The bug: nothing declares whether a field was edited, so a navigation reset
// the value and kept the flag. Coming back to a form gave an empty field its
// rules were already allowed to judge, and it was red before anybody typed.
test("a navigation starts a field as nobody having edited it", async () => {
    const page = `<!DOCTYPE html><html><head><title>form</title></head><body>${validated()}</body></html>`;
    const window = boot(validated());

    await type(window, "");
    assert.equal(window.document.getElementById("field").getAttribute("aria-invalid"), "true");

    window.fetch = async () => ({ text: async () => page, url: "http://localhost/form" });
    await window.exos.navigate("http://localhost/form", true);
    await settled();

    assert.deepEqual({ ...window.exos.signals.errors }, {});
    assert.equal(window.document.getElementById("field").hasAttribute("aria-invalid"), false);
});

// One slot per field, whichever side decided what is in it. Editing recomputes
// it, which is what takes a stale verdict away: the client cannot answer a rule
// it does not own, and a message about a value that is no longer there is
// worse than none.
test("editing a control replaces what the server said about it", async () => {
    const window = boot(validated());

    window.exos.signals.errors = { draft: "taken", other: "kept" };
    await settled();

    assert.equal(window.document.getElementById("field").getAttribute("aria-invalid"), "true");

    await type(window, "something else");

    assert.equal(window.exos.signals.errors.draft, undefined, "the stale verdict is gone");
    assert.equal(window.exos.signals.errors.other, "kept", "and nobody else's is touched");
});

// The same rule for a field the server alone can judge. Nothing recomputes over
// it, so without this its message outlives every value it was ever about, and a
// form gated on the record could never be submitted again.
test("editing a field with no rules of its own still retires what was said", async () => {
    const window = boot(
        `<input id="field" data-signals-root='{"errors":{}}' data-bind="code" ` +
            `data-bind-kind="string" data-bind-state="errors">`,
    );

    window.exos.signals.errors = { code: "not one of ours", other: "kept" };
    await settled();

    assert.equal(window.document.getElementById("field").getAttribute("aria-invalid"), "true");

    await type(window, "EARLYBIRD");

    assert.equal(window.exos.signals.errors.code, undefined);
    assert.equal(window.exos.signals.errors.other, "kept");
});

// A gated rule applies only while the field that arms it is filled in, so
// editing that field changes which rules there are. Without this, unticking the
// box that reveals a section leaves the complaints about it in the record,
// where nothing on screen can reach them.
test("editing a gate retires what was said about the fields it arms", async () => {
    const window = boot(
        `<input id="field" type="checkbox" data-signals-root='{"errors":{}}' ` +
            `data-bind="invoice" data-bind-kind="bool" data-bind-state="errors" ` +
            `data-bind-arms="company vat">`,
    );

    window.exos.signals.errors = { company: "needed", vat: "needed", name: "kept" };
    await settled();

    const box = window.document.getElementById("field");
    box.checked = false;
    box.dispatchEvent(new window.Event("change", { bubbles: true }));
    await settled();

    assert.deepEqual({ ...window.exos.signals.errors }, { name: "kept" });
});

/**
 * A field with a rule the server alone can answer.
 *
 * `data-bind-check` is the model that answers for it, and `data-bind` is the
 * field, so the two names the binding already carries are the whole address.
 */
const checkable = (rules = "") =>
    `<input id="field" data-signals-root='{"errors":{}}' data-bind="code" ` +
    `data-bind-kind="string" data-bind-state="errors" data-bind-check="m1"` +
    (rules ? ` data-bind-rules='${rules}'` : "") +
    ">";

/** Longer than the fixed delay a checked field waits out. */
const CHECKED = 340;

// The wish stage 3 could not deliver: a rule that needs the server, answered
// while the field is still being edited rather than at submit.
test("a field the server alone can judge asks it once the typing stops", async () => {
    const window = boot(checkable());
    window.transport.responses.body = "not one of ours";

    await type(window, "nope");
    assert.equal(window.transport.requests.length, 0, "and not once per keystroke");

    await after(CHECKED);
    await settled();

    assert.equal(window.transport.requests.length, 1);
    assert.deepEqual(
        window.transport.requests.map(({ url, body }) => ({ url, body })),
        [{ url: "/_exos/check/m1/code", body: "nope" }],
    );
    assert.equal(window.exos.signals.errors.code, "not one of ours");
});

// The guard the extractor applies too: nothing asks the application whether an
// empty string is taken, and a value the control has already refused is not
// worth a request either.
test("nothing is asked about a value the control already complains about", async () => {
    const window = boot(checkable(`$.code.length < 3 ? "too short" : ""`));

    await type(window, "no");
    await after(CHECKED);

    assert.equal(window.transport.requests.length, 0);
    assert.equal(window.exos.signals.errors.code, "too short");
});

// Two checks can overlap on a slow connection and answer in the other order.
// What decides it is the value rather than the order: the edit that overtook
// this one has already retired whatever was said about what it was about.
test("an answer about a value nobody is holding any more is dropped", async () => {
    const window = boot(checkable());
    const answers = [];
    window.fetch = () => new Promise((resolve) => answers.push(resolve));

    await type(window, "nope");
    await after(CHECKED);

    const field = window.document.getElementById("field");
    assert.equal(field.getAttribute("aria-busy"), "true", "a check in flight says so");

    await type(window, "nopealike");

    answers.shift()({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: () => Promise.resolve("not one of ours"),
    });
    await settled();

    assert.equal(window.exos.signals.errors.code, undefined);
    assert.ok(!field.hasAttribute("aria-busy"), "and the marker goes with the answer");
});

/**
 * A form one of whose fields others depend on.
 *
 * The form carries its id and what a revision sends; the control carries the
 * form it revises. `said` is shown so a test can tell which render landed.
 */
const revisable = (said = "") =>
    `<form id="f1" data-signals-root='{"tenant":"a","sport":""}' ` +
    `data-revise="{tenant: $.tenant, sport: $.sport}">` +
    `<select id="tenant" data-bind="tenant" data-bind-kind="string" data-bind-revise="f1">` +
    `<option value="a">a</option><option value="b">b</option><option value="c">c</option>` +
    `</select>` +
    `<input id="sport" data-bind="sport" data-bind-kind="string">` +
    `<p id="said">${said}</p>` +
    `</form>`;

const revision = (said, signals) => JSON.stringify({ patch: revisable(said), signals });

async function pick(window, value) {
    const select = window.document.getElementById("tenant");
    select.value = value;
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
    await after(5);
    await settled();
}

/** Every revision held until the test answers it, by the order it went out. */
function holding(window) {
    const answers = [];
    window.fetch = () => new Promise((resolve) => answers.push(resolve));

    return (at, body) => answers[at]({ ok: true, status: 200, text: () => Promise.resolve(body) });
}

test("a choice others depend on renders the form again at once", async () => {
    const window = boot(revisable());
    window.transport.responses.body = revision("football only", { sport: "football" });

    await pick(window, "b");

    assert.deepEqual(
        window.transport.requests.map(({ url, body }) => ({ url, body })),
        [{ url: "/_exos/revise/f1", body: { tenant: "b", sport: "" } }],
    );
    assert.equal(window.document.getElementById("said").textContent, "football only");
    assert.equal(window.exos.signals.sport, "football");
});

// A value picked in a dialog rather than a control is written by a handler,
// which asks for the form again itself, as `Bound::set` records it.
test("a handler setting a field others depend on renders the form again", async () => {
    const window = boot(revisable() + `<button id="pick" data-on-click='$.tenant = "c"; revise("f1")'></button>`);
    window.transport.responses.body = revision("picked", {});

    window.document.getElementById("pick").click();
    await after(5);
    await settled();

    assert.deepEqual(
        window.transport.requests.map(({ url, body }) => ({ url, body })),
        [{ url: "/_exos/revise/f1", body: { tenant: "c", sport: "" } }],
    );
    assert.equal(window.document.getElementById("said").textContent, "picked");
});

// The answer is about what was sent. A field the reader has edited since is
// newer than that, so it keeps what they typed.
test("a field edited while a revision was out keeps its value", async () => {
    const window = boot(revisable());
    const answer = holding(window);

    await pick(window, "b");

    const sport = window.document.getElementById("sport");
    sport.value = "chess";
    sport.dispatchEvent(new window.Event("input", { bubbles: true }));

    answer(0, revision("", { sport: "football" }));
    await settled();

    assert.equal(window.exos.signals.sport, "chess");
});

// A reader tabbing through a revising select is the common path, and the
// control they are on sits inside the element the morph replaces.
test("focus stays on the control a revision was asked from", async () => {
    const window = boot(revisable());
    window.transport.responses.body = revision("", {});

    const select = window.document.getElementById("tenant");
    select.focus();
    await pick(window, "b");

    assert.equal(window.document.activeElement, select);
});

// The form is not being sent, so its submit button has nothing to wait on.
test("a revision in flight marks the control asked, not the form", async () => {
    const window = boot(revisable());
    const answer = holding(window);

    await pick(window, "b");

    const select = window.document.getElementById("tenant");
    assert.equal(select.getAttribute("aria-busy"), "true", "the control says so");
    assert.ok(!window.document.getElementById("f1").hasAttribute("aria-busy"), "the form does not");

    answer(0, revision("", {}));
    await settled();

    assert.ok(!window.document.getElementById("tenant").hasAttribute("aria-busy"), "and the marker goes with the answer");
});

test("the older of two overlapping revisions is dropped", async () => {
    const window = boot(revisable());
    const answer = holding(window);

    await pick(window, "b");
    await pick(window, "c");

    answer(1, revision("for c", {}));
    await settled();
    answer(0, revision("for b", {}));
    await settled();

    assert.equal(window.document.getElementById("said").textContent, "for c");
});

// A render that failed is answered the way a failed handler is, so whatever
// the application says about a failure, a dialog say, lands here too.
test("a revision that failed applies the effect it was answered with", async () => {
    const window = boot(`${revisable()}<p id="slot">before</p>`);

    window.transport.responses.status = 500;
    window.transport.responses.type = "text/event-stream";
    window.transport.responses.body = `event: patch\ndata: <p id="slot">it failed</p>\n\n`;

    await pick(window, "b");

    assert.equal(window.document.getElementById("slot").textContent, "it failed");
});

// Whether anything in a form has been edited, which is one flag beside the
// per-field ones rather than a fold over however many fields it has.
test("a model knows whether any of its controls has been edited", async () => {
    const window = boot(`${validated()}<p id="say" data-text="dirty('errors') ? 'yes' : 'no'"></p>`);
    await settled();

    assert.equal(window.document.getElementById("say").textContent, "no");

    await type(window, "typed");

    assert.equal(window.document.getElementById("say").textContent, "yes");
});

// A control bound to a plain signal has no rules and no record, and must not go
// looking for either.
test("a binding with no rules survives being edited", async () => {
    const window = boot(`<input id="field" data-bind="draft" data-bind-kind="string">`);

    await type(window, "typed");

    assert.equal(window.exos.signals.draft, "typed");
    assert.equal(window.document.getElementById("field").hasAttribute("aria-invalid"), false);
});

// A patch re-delivering a control must not wipe the message that arrived with
// it, which is the whole reason the rules wait for an edit.
test("a message survives a patch over the control it is about", async () => {
    const window = boot(`<div id="host">${validated()}</div>`);

    window.exos.signals.errors = { draft: "taken" };
    await settled();

    window.exos.applyPatch(`<div id="host">${validated()}</div>`);
    await settled();

    assert.equal(window.exos.signals.errors.draft, "taken");
});

// Every field of a form somebody just submitted has been edited, so the guard
// above is not what protects a refusal: the rules run again over the record
// they are written into, and a field a handler refused is one they find nothing
// wrong with. What they clear is what they said themselves.
test("a refusal outlives the rules of the field it is about", async () => {
    const window = boot(validated());

    await type(window, "filled in");

    window.exos.signals.errors = { draft: "taken" };
    await settled();

    assert.equal(window.exos.signals.errors.draft, "taken");
    assert.equal(window.document.getElementById("field").getAttribute("aria-invalid"), "true");
});

// And the same refusal on a form the answer re-rendered, which is a fresh
// element running its rules for the first time over a record that already has
// something in it.
test("a refusal survives a patch over the edited control it is about", async () => {
    const window = boot(`<div id="host">${validated()}</div>`);

    await type(window, "filled in");

    window.exos.signals.errors = { draft: "taken" };
    await settled();

    window.exos.applyPatch(`<div id="host">${validated()}</div>`);
    await settled();

    assert.equal(window.exos.signals.errors.draft, "taken");
});

// What a field's rules do own, they still retire, or a form gated on the record
// could never be submitted out of a verdict its own value has moved past.
test("a field still withdraws what its own rules said", async () => {
    const window = boot(validated());

    await type(window, "");
    assert.equal(window.exos.signals.errors.draft, "needed");

    window.exos.signals.draft = "filled in";
    await settled();

    assert.equal(window.exos.signals.errors.draft, undefined);
});

// A refusal about the submission rather than about one field of it sits under
// the empty key, which no field name and no row key can be. Nothing recomputes
// it, so any edit into the model is what retires it: it was about the values
// that were sent.
test("a refusal about the model itself is retired by editing anything", async () => {
    const window = boot(validated());

    window.exos.signals.errors = { "": "Wrong email or password.", other: "kept" };
    await settled();

    assert.equal(window.document.getElementById("field").hasAttribute("aria-invalid"), false);

    await type(window, "typed");

    assert.deepEqual({ ...window.exos.signals.errors }, { other: "kept" });
});

test("a handler on markup that arrived later still fires", () => {
    const window = boot(`<div id="host"></div>`);

    window.exos.applyPatch(`<div id="host"><button id="go" data-on-click="$.hit = true"></button></div>`);
    window.document
        .getElementById("go")
        .dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

    assert.equal(window.exos.signals.hit, true);
});

// `pointerenter` does not bubble, so `document` never hears it: the element
// does, whether it arrived with the handler or a morph gave it one.
test("a handler for an event that does not bubble fires on its element", () => {
    const window = boot(`<ul id="list"><li id="one"></li></ul>`);
    const one = window.document.getElementById("one");

    window.exos.applyPatch(`<ul id="list"><li id="one" data-on-pointerenter="$.hit = 1"></li><li id="two" data-on-pointerenter="$.hit = 2"></li></ul>`);

    assert.equal(window.document.getElementById("one"), one);

    one.dispatchEvent(new window.Event("pointerenter"));
    assert.equal(window.exos.signals.hit, 1);

    window.document.getElementById("two").dispatchEvent(new window.Event("pointerenter"));
    assert.equal(window.exos.signals.hit, 2);
});

test("a keyed reorder moves rows rather than rebuilding them", () => {
    const window = boot(`<ul id="list">${row("one")}${row("two")}</ul>`);
    const one = window.document.getElementById("one");

    window.exos.applyPatch(`<ul id="list">${row("two")}${row("one")}</ul>`);

    assert.equal(window.document.getElementById("one"), one);
    assert.equal(window.document.getElementById("list").firstElementChild.id, "two");
});

// The morph is hand-rolled and staying that way, so the invariants it holds up
// are written down here rather than borrowed from somebody else's test suite.
// Everything below is a property the runtime promises: identity survives,
// bindings outrank the markup that lands on them, and the server's word is
// final for anything no binding owns.

test("an element that opted out is left alone", () => {
    const window = boot(
        `<div id="host"><div id="keep" data-preserve><span>original</span></div></div>`,
    );

    const keep = window.document.getElementById("keep");

    window.exos.applyPatch(
        `<div id="host"><div id="keep" data-preserve><span>replaced</span></div></div>`,
    );

    assert.equal(keep.textContent, "original", "a media player or an open <details> is not touched");
});

test("an attribute the server dropped is removed", () => {
    const window = boot(`<div id="host"><p id="note" class="a" title="old">x</p></div>`);

    window.exos.applyPatch(`<div id="host"><p id="note" class="b">x</p></div>`);

    const note = window.document.getElementById("note");

    assert.equal(note.getAttribute("class"), "b", "a changed attribute follows the server");
    assert.ok(!note.hasAttribute("title"), "and one the server stopped sending is gone");
});

// The other half of the rule the bound control above proves. Preservation is
// earned by a binding owning the value, not by the element being a field, or a
// patch could never correct one the server has the last word on.
test("a control with no binding takes the value the server sent", async () => {
    const window = boot(`<form id="form"><input id="field" value="server"></form>`);

    const field = window.document.getElementById("field");
    field.value = "typed by hand";

    window.exos.applyPatch(`<form id="form"><input id="field" value="server"></form>`);
    await settled();

    assert.equal(field.value, "server");
});

// Properties drift from their attributes the moment somebody clicks, and the
// attribute sync alone would never notice: both sides still read `checked`.
test("a checkbox follows the markup rather than the property it drifted to", async () => {
    const window = boot(`<form id="form"><input id="box" type="checkbox" checked></form>`);

    const box = window.document.getElementById("box");
    box.checked = false;

    window.exos.applyPatch(`<form id="form"><input id="box" type="checkbox" checked></form>`);
    await settled();

    assert.equal(box.checked, true);
});

// Deliberately not awaited. The observer would rebind this a microtask later
// anyway, so settling first would pass whether or not the morph did its own
// binding. Binding is synchronous because a caller that patches and then reads
// has no microtask to wait for, and that is the promise being pinned here.
test("an element whose tag changed is replaced and its bindings rebuilt", () => {
    const declare = `data-signals='{"on":true}' data-class='{"lit": $.on}'`;
    const window = boot(`<div id="host"><span id="slot" ${declare}>x</span></div>`);

    window.exos.applyPatch(`<div id="host"><button id="slot" ${declare}>x</button></div>`);

    const slot = window.document.getElementById("slot");

    assert.equal(slot.tagName, "BUTTON");
    assert.ok(slot.classList.contains("lit"), "bound by the morph, not by the observer later");
});

// The bug: a sign-in form and a registration form are the same shape, so
// navigating between them reused the inputs. Their effects still read the
// fields they were bound to, and the browser's autofilled credentials came
// back up in the name fields of the form that arrived.
test("a control the server rebound is not the control that was there", async () => {
    const field = (name) => `<input data-bind="${name}" data-bind-kind="string">`;
    const window = boot(`<form id="form" data-signals-root='{"email":""}'>${field("email")}</form>`);

    const before = window.document.querySelector("input");
    before.value = "filled in by the browser";
    before.dispatchEvent(new window.Event("input", { bubbles: true }));
    await settled();

    window.exos.applyPatch(
        `<form id="form" data-signals-root='{"firstname":""}'>${field("firstname")}</form>`,
    );
    await settled();

    const after = window.document.querySelector("input");

    assert.notEqual(after, before, "the node bound to the old field is gone");
    assert.equal(after.value, "", "and nothing of it came through");
});

// Replacing the node instead would drop a selection or an IME composition
// sitting in it, which is the same class of loss as rebuilding an element.
test("changed text updates the node rather than replacing it", () => {
    const window = boot(`<p id="note">before</p>`);

    const note = window.document.getElementById("note");
    const text = note.firstChild;

    window.exos.applyPatch(`<p id="note">after</p>`);

    assert.equal(note.firstChild, text, "the same text node");
    assert.equal(note.textContent, "after");
});

test("an unkeyed element in the same slot is updated rather than rebuilt", () => {
    const window = boot(`<div id="host"><p class="a">one</p></div>`);

    const paragraph = window.document.querySelector("#host p");

    window.exos.applyPatch(`<div id="host"><p class="b">two</p></div>`);

    assert.equal(window.document.querySelector("#host p"), paragraph, "the same element");
    assert.equal(paragraph.className, "b");
    assert.equal(paragraph.textContent, "two");
});

// One fragment can legitimately be on the page twice, and those copies share an
// id because they are the same fragment. Updating only the first leaves the
// rest stale, which is why the patch looks them all up.
test("a patch updates every copy of a fragment that appears twice", () => {
    const window = boot(`<div><p id="twin">before</p><p id="twin">before</p></div>`);

    window.exos.applyPatch(`<p id="twin">after</p>`);

    const copies = [...window.document.querySelectorAll('[id="twin"]')];

    assert.equal(copies.length, 2);
    assert.ok(copies.every((copy) => copy.textContent === "after"));
});

// A move arrives as a removal followed by an insertion, so cleaning up on every
// removal would dispose effects that never stopped being valid.
test("a row that moved keeps the bindings it had", async () => {
    const window = boot(`<ul id="list">${row("one")}${row("two")}</ul>`);

    window.exos.setIn(window.document.querySelector("#one .hit"), "open", true);
    await settled();

    window.exos.applyPatch(`<ul id="list">${row("two")}${row("one")}</ul>`);
    await settled();

    const one = window.document.getElementById("one");
    assert.ok(one.classList.contains("open"), "a move is not a removal");

    window.exos.setIn(one.querySelector(".hit"), "open", false);
    await settled();

    assert.ok(!one.classList.contains("open"), "and the binding still answers afterwards");
});

test("a row dropped from a list takes only its own signals with it", async () => {
    const window = boot(`<ul id="list">${row("one")}${row("two")}</ul>`);

    window.exos.setIn(window.document.querySelector("#one .hit"), "open", true);
    window.exos.setIn(window.document.querySelector("#two .hit"), "open", true);
    await settled();

    assert.equal(Object.keys(window.exos.signals).length, 2, "one scope per row");

    window.exos.applyPatch(`<ul id="list">${row("two")}</ul>`);
    await settled();

    assert.equal(window.document.getElementById("one"), null, "the dropped row is gone");
    assert.equal(Object.keys(window.exos.signals).length, 1, "and so is its scope, but no other");
    assert.ok(
        window.document.getElementById("two").classList.contains("open"),
        "the survivor kept what it was holding",
    );
});

// A refusal is a thing the server has something to say about, and an Effect is
// how it says it. Reading the body only on 2xx meant a handler could either be
// honest about the status or be heard, never both, so every rejected action
// came back as a console line and a page that did not change.

/** Clicks a button that posts, and waits for whatever came back to land. */
async function posted(window) {
    const button = window.document.createElement("button");
    button.setAttribute("data-on-click", "post('/drafts')");
    window.document.body.append(button);

    button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

    // One for the reply to be read off the wire, one for the effects it
    // scheduled to run.
    await settled();
    await settled();
}

test("an effect is applied whatever the status the server sent it with", async () => {
    const window = boot(`<p id="slot">before</p>`);

    window.transport.responses.status = 422;
    window.transport.responses.type = "text/event-stream";
    window.transport.responses.body =
        `event: signals\ndata: {"draft":"too short"}\n\n` +
        `event: patch\ndata: <p id="slot">after</p>\n\n`;

    await posted(window);

    assert.equal(window.exos.signals.draft, "too short", "the validation message landed");
    assert.equal(window.document.getElementById("slot").textContent, "after");
});

test("a step after a navigation lands on the page it arrived at", async () => {
    const window = boot(`<p>before</p>`);

    window.transport.responses.status = 200;
    window.transport.responses.type = "text/event-stream";
    window.transport.responses.body =
        `event: navigate\ndata: http://localhost/next\n\n` +
        `event: patch\ndata: <p id="note">saved</p>\n\n`;

    const post = window.fetch;
    window.fetch = (url, options) =>
        options.method
            ? post(url, options)
            : Promise.resolve({ text: async () => `<p>next</p>`, url });

    await posted(window);
    await settled();

    assert.equal(window.document.getElementById("note")?.textContent, "saved");
});

// The bug: creating a record in a filtered list sent the reader back to the
// list unfiltered, though the sidebar's link to it kept the filter.
test("an action's navigation to a list brings back the query it was left with", async () => {
    const window = boot(`<a href="/games" data-sticky-query>games</a>`);
    const fetched = [];
    const post = window.fetch;
    window.fetch = (url, options) => {
        if (options.method) return post(url, options);
        fetched.push(url);
        return Promise.resolve({ text: async () => `<a href="/games" data-sticky-query>games</a>`, url });
    };

    await window.exos.navigate("http://localhost/games?competition=7", true);
    await window.exos.navigate("http://localhost/games/create", true);

    window.transport.responses.status = 200;
    window.transport.responses.type = "text/event-stream";
    window.transport.responses.body = `event: navigate\ndata: /games\n\n`;
    await posted(window);
    await settled();

    assert.equal(fetched.at(-1), "http://localhost/games?competition=7");
});

test("a failure with nothing to apply is announced rather than swallowed", async () => {
    const window = boot(`<p>x</p>`);
    const seen = [];

    window.document.addEventListener("exos:error", (ev) => seen.push(ev.detail.status));

    window.transport.responses.status = 500;
    window.transport.responses.type = "text/plain";
    window.transport.responses.body = "it broke";

    await posted(window);

    assert.deepEqual(seen, [500]);
});

// The other half of the rule. HTML on a failure is a document about the
// failure, so morphing it in would let a 500 eat the page.
test("html arriving with a failure is left where it is", async () => {
    const window = boot(`<p id="slot">before</p>`);

    window.transport.responses.status = 500;
    window.transport.responses.type = "text/html";
    window.transport.responses.body = `<p id="slot">the server is on fire</p>`;

    await posted(window);

    assert.equal(window.document.getElementById("slot").textContent, "before");
});

/**
 * An action answering with a reload, and the page it is on answering the fetch
 * that follows as `page`, served from `url`. The harness answers every request
 * alike, and this is the one exchange that needs two different answers.
 */
async function reloaded(window, page, url = "http://localhost/") {
    const reply = new window.TextEncoder().encode("event: reload\ndata: reload\n\n");
    const requests = [];

    window.fetch = async (to, options = {}) => {
        requests.push({ url: to, method: options.method ?? "GET" });

        if (options.method === "POST") {
            let read = false;

            return {
                ok: true,
                status: 200,
                headers: { get: () => "text/event-stream" },
                body: {
                    getReader: () => ({
                        read: async () => {
                            if (read) return { done: true };
                            read = true;
                            return { done: false, value: reply };
                        },
                    }),
                },
            };
        }

        return { url, headers: { get: () => "text/html" }, text: async () => page };
    };

    await posted(window);
    await settled();

    return requests;
}

// A reload was `location.reload()`, which threw away everything the morph
// exists to keep and put the reader back at the top of a page that had only
// lost a row.
test("a reload fetches the page it is on and morphs it in", async () => {
    const window = boot(`<p id="kept">before</p>`);
    const scrolls = [];
    window.scrollTo = (x, y) => scrolls.push([x, y]);
    const kept = window.document.getElementById("kept");

    const requests = await reloaded(
        window,
        `<!DOCTYPE html><html><body><p id="kept">after</p></body></html>`,
    );

    assert.deepEqual(requests.at(-1), { url: "http://localhost/", method: "GET" });
    assert.equal(window.document.getElementById("kept"), kept, "morphed rather than rebuilt");
    assert.equal(kept.textContent, "after");
    assert.deepEqual(scrolls, [], "the reader stays where they were");
    assert.equal(window.transport.navigations.length, 0, "the document was not left");
});

// Signing in answers with a reload of the sign-in form, which the server
// redirects to wherever a session goes instead.
test("a reload answered from somewhere else says so in the address bar", async () => {
    const window = boot(`<p>sign in</p>`);

    await reloaded(
        window,
        `<!DOCTYPE html><html><body><p>home</p></body></html>`,
        "http://localhost/home",
    );

    assert.equal(window.location.pathname, "/home");
    assert.equal(window.history.length, 1, "replaced rather than pushed");
});

// aria-busy is written by the request path rather than by a binding, so it was
// in nothing `reapply` puts back and the attribute sync took it off an element
// whose own request was still in flight: the spinner went, the button looked
// ready again, and the `finally` afterwards removed an attribute that was
// already gone. It happens most readily where it is worst, on a page whose live
// fragments publish while somebody is clicking.

/** A button that posts, and the same markup a patch lands with. */
const acting = `<div id="host"><button id="go" data-on-click="post('/drafts')">x</button></div>`;

test("a patch landing mid-request leaves the busy marker on", async () => {
    const window = boot(acting);
    const go = window.document.getElementById("go");

    go.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    assert.equal(go.getAttribute("aria-busy"), "true", "marked before anything awaited");

    window.exos.applyPatch(acting);
    assert.equal(go.getAttribute("aria-busy"), "true", "and the patch did not take it");

    await settled();
    await settled();

    assert.ok(!go.hasAttribute("aria-busy"), "taken off once the reply landed");
});

// The same ownership one step on: a marker belongs to the requests that are
// waiting, not to whichever of them answers first. A debounced field and the
// form around it are both in flight on one element often enough.
test("the first of two requests to answer does not unmark the element", async () => {
    const window = boot(
        `<button id="go" data-on-click="post('/drafts')" data-on-keyup="post('/drafts')">x</button>`,
    );
    const go = window.document.getElementById("go");
    const answers = [];

    window.fetch = () => new Promise((resolve) => answers.push(resolve));

    const answer = () => answers.shift()({ ok: true, status: 204, headers: { get: () => null } });

    go.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    go.dispatchEvent(new window.KeyboardEvent("keyup", { bubbles: true }));

    answer();
    await settled();

    assert.equal(go.getAttribute("aria-busy"), "true", "the other one is still waiting");

    answer();
    await settled();

    assert.ok(!go.hasAttribute("aria-busy"), "and gone once nothing is");
});

// What aria-busy shows, the click honours: an element waiting on its request
// does not send the same one again.
test("a click or a submission still in flight is not sent twice", async () => {
    const window = boot(
        `${acting}<form id="form" data-on-submit="post('/drafts')"><button>y</button></form>`,
    );
    let sent = 0;

    window.fetch = () => {
        sent += 1;
        return new Promise(() => {});
    };

    const go = window.document.getElementById("go");
    const form = window.document.getElementById("form");

    for (let twice = 0; twice < 2; twice += 1) {
        go.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
        form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    }

    assert.equal(sent, 2, "one each");
});

// A repeating group is a <template> and however many rows are beside it. The
// whole point is that a row needs no name: a clone is its own signal scope, so
// adding one is a DOM copy and the submission reads them back out at the end.

/** One row of the group below, of `kind`: the template renders an added one. */
const rowOf = (state, kind = "") =>
    `<div data-signals='{"name":""}' data-row="${kind}">` +
    `<input data-bind="name" data-bind-state="${state}" data-bind-rows="g">` +
    `<button type="button" data-on-click="dropRow(el, 'g', '${state}')">x</button>` +
    `<button type="button" class="trash" data-on-click="trashRow(el, 'g', '${state}')">-</button>` +
    `<button type="button" class="restore" data-on-click="restoreRow(el, 'g', '${state}')">` +
    `undo</button>` +
    `</div>`;

/** A group as the server renders it: the template, then the rows it opened with. */
const group = (rows = 1, state = "errors") =>
    `<form id="f" data-signals-root='{"${state}":{}}' ` +
    `data-on-submit="post('/save', {'g': rows(el, 'g', ['name'])})">` +
    `<div data-rows="g">` +
    `<template>${rowOf(state, "added")}</template>` +
    Array.from({ length: rows })
        .map(() => rowOf(state))
        .join("") +
    `</div>` +
    `<button id="add" type="button" data-on-click="addRow(el, 'g', '${state}')">add</button>` +
    `</form>`;

const submit = (window) =>
    window.document
        .querySelector("form")
        .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));

/** Types `text` into the nth row's field, the way a person would. */
function fill(window, nth, text) {
    const field = window.document.querySelectorAll("[data-row] input")[nth];
    field.value = text;
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
}

const click = (window, selector) =>
    window.document
        .querySelector(selector)
        ?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

test("a row added in the browser holds its own value", async () => {
    const window = boot(group(1));

    click(window, "#add");
    await settled();

    assert.equal(window.document.querySelectorAll("[data-row]").length, 2);

    fill(window, 0, "Ada");
    fill(window, 1, "Grace");
    await settled();

    // The two rows declare one name and hold two values, which is what the
    // scope-per-element rule has always given a row's own signal.
    const values = [...window.document.querySelectorAll("[data-row] input")].map((el) => el.value);
    assert.deepEqual(values, ["Ada", "Grace"]);
});

test("the submission collects the rows in the order they are shown", async () => {
    const window = boot(group(1));

    click(window, "#add");
    await settled();

    fill(window, 0, "Ada");
    fill(window, 1, "Grace");
    await settled();

    window.document
        .querySelector("form")
        .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    await settled();

    // The added row says so, which is what lets a revision render it back as
    // one the browser made rather than one the form opened with.
    assert.deepEqual(window.transport.requests[0].body, {
        g: [{ name: "Ada" }, { name: "Grace", "~row": "added" }],
    });
});

test("a row added in the browser and removed again is gone from the submission", async () => {
    const window = boot(group(1));

    click(window, "#add");
    await settled();

    fill(window, 0, "Ada");
    fill(window, 1, "Grace");
    await settled();

    // The second row's own button, so this also checks that `dropRow` walks up
    // to the row it was clicked inside rather than to some other one.
    window.document
        .querySelectorAll("[data-row]")[1]
        .querySelector("button")
        .dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settled();

    submit(window);
    await settled();

    assert.equal(window.document.querySelectorAll("[data-row]").length, 1);
    assert.deepEqual(window.transport.requests[0].body, { g: [{ name: "Ada" }] });
});

test("removing a row the form opened with drops it there and then", async () => {
    const window = boot(group(1));

    click(window, "[data-row] button");
    await settled();

    submit(window);
    await settled();

    assert.equal(window.document.querySelectorAll("[data-row]").length, 0);
    assert.deepEqual(window.transport.requests[0].body, { g: [] });
});

// Where a form opts into the trash, a row it opened with is kept on screen as
// trashed, for the reader to see and restore until the form is sent.
test("trashing a row the form opened with keeps it, as trashed", async () => {
    const window = boot(group(1));

    fill(window, 0, "Ada");
    click(window, "[data-row] .trash");
    await settled();

    const row = window.document.querySelector("[data-row]");
    assert.equal(row.getAttribute("data-row"), "trashed");
    assert.ok(row.querySelector("input").inert, "nothing typed into it would count");
    assert.ok(!row.querySelector(".restore").inert, "and the way back is not locked");

    submit(window);
    await settled();

    assert.deepEqual(window.transport.requests[0].body, {
        g: [{ name: "Ada", "~row": "trashed" }],
    });
});

test("trashing a row the browser added drops it, having nothing to lose", async () => {
    const window = boot(group(0));

    click(window, "#add");
    await settled();

    click(window, "[data-row] .trash");
    await settled();

    assert.equal(window.document.querySelectorAll("[data-row]").length, 0);
});

test("restoring a row puts it back as it was", async () => {
    const window = boot(group(1));

    fill(window, 0, "Ada");
    click(window, "[data-row] .trash");
    await settled();

    click(window, "[data-row] .restore");
    await settled();

    const row = window.document.querySelector("[data-row]");
    assert.equal(row.getAttribute("data-row"), "");
    assert.ok(!row.querySelector("input").inert);

    submit(window);
    await settled();

    assert.deepEqual(window.transport.requests[0].body, { g: [{ name: "Ada" }] });
});

// The server numbers the rows it keeps, so a message about its first row is
// about the first one still standing.
test("a trashed row is not counted when a message finds its row", async () => {
    const window = boot(group(2));

    click(window, "[data-row] .trash");
    await settled();

    window.exos.signals.errors = { "g.0.name": "needed" };
    await settled();

    const [gone, kept] = window.document.querySelectorAll("[data-row] input");
    assert.ok(!gone.hasAttribute("aria-invalid"));
    assert.equal(kept.getAttribute("aria-invalid"), "true");
});

test("changing the rows is an edit", async () => {
    const window = boot(
        group(1) + `<p id="flag" data-text="dirty('errors') ? 'edited' : 'pristine'"></p>`,
    );
    await settled();

    assert.equal(window.document.getElementById("flag").textContent, "pristine");

    click(window, "[data-row] button");
    await settled();

    assert.equal(window.document.getElementById("flag").textContent, "edited");
});

// A reload starts the form over as its markup says, and that is all of it.
// Kept, a row would go on holding what was typed while the form around it
// says nothing has been edited.
test("a reload starts a form's rows over with the rest of it", async () => {
    const page = group(1) + `<p id="flag" data-text="dirty('errors') ? 'edited' : 'pristine'"></p>`;
    const window = boot(page);

    fill(window, 0, "Ann");
    await settled();

    window.fetch = async () => ({
        text: async () => `<!DOCTYPE html><html><head><title>t</title></head><body>${page}</body></html>`,
        url: "http://localhost/",
    });
    await window.exos.navigate("http://localhost/", false, null);
    await settled();

    assert.equal(window.document.querySelector("[data-row] input").value, "");
    assert.equal(window.document.getElementById("flag").textContent, "pristine");
});

// The markup a revision sends says the row is trashed and nothing about its
// controls, which the runtime locked. The lock is read off the row again.
test("a trashed row stays locked when the form is morphed", async () => {
    const window = boot(group(1));

    click(window, "[data-row] .trash");
    await settled();

    const next = window.document.createElement("div");
    next.innerHTML = group(1).replace(/data-row=""/, 'data-row="trashed"');
    window.exos.morph(window.document.getElementById("f"), next.firstElementChild);
    await settled();

    assert.ok(window.document.querySelector("[data-row] input").inert);
});

// A message names a row by where it sits, so the group changing shape decides
// which of them are still about the row they were written for.
test("adding a row retires what was said about how many there are", async () => {
    const window = boot(group(1));

    window.exos.signals.errors = { g: "add at least one", "g.0.name": "needed" };
    await settled();

    click(window, "#add");
    await settled();

    assert.equal(window.exos.signals.errors.g, undefined, "the count it was about has changed");
    assert.equal(window.exos.signals.errors["g.0.name"], "needed", "and nobody moved");
});

test("removing a row retires the messages that would have moved", async () => {
    const window = boot(group(2));

    window.exos.signals.errors = { "g.0.name": "first", "g.1.name": "second" };
    await settled();

    window.document
        .querySelectorAll("[data-row] button")[0]
        .dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settled();

    // Renumbering would be guessing. The next submission says what is wrong
    // with the rows as they then are.
    assert.deepEqual({ ...window.exos.signals.errors }, {});
});

test("the template is not a row and never rides along", async () => {
    const window = boot(group(0));

    window.document
        .querySelector("form")
        .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    await settled();

    assert.deepEqual(window.transport.requests[0].body, { g: [] });
});

// A handler on `input` runs per keystroke, so anything that leaves the machine
// has to be held back. The key is generated per call site on the server and
// resolved against the DOM here, which is the half only a document can check.

/** A field whose input debounces a call, under the key one call site produces. */
const box = (id, key = "k1", delay = 10) =>
    `<input id="${id}" data-on-input="debounce('${key}', ${delay}, () => post('/search'))">`;

/** Types into a field, however many times, without waiting between. */
function types(window, id, times = 1) {
    const field = window.document.getElementById(id);
    for (let i = 0; i < times; i += 1) {
        field.dispatchEvent(new window.Event("input", { bubbles: true }));
    }
}

test("typing sends one request rather than one per keystroke", async () => {
    const window = boot(box("query"));

    types(window, "query", 4);
    assert.equal(window.transport.requests.length, 0, "and nothing before the wait is over");

    await after(30);
    assert.equal(window.transport.requests.length, 1);
});

// The bug this is here to prevent: a key that is only the call site collapses
// every row onto one timer, because a helper called once per row is one call
// site. Typing in the second row would then cancel the first row's save.
test("two rows debounce apart, because each row is its own scope", async () => {
    const window = boot(
        `<li id="one" data-signals='{"draft":""}'>${box("a")}</li>` +
            `<li id="two" data-signals='{"draft":""}'>${box("b")}</li>`,
    );

    types(window, "a");
    types(window, "b");

    await after(30);
    assert.equal(window.transport.requests.length, 2);
});

test("one row typed into twice is still one request", async () => {
    const window = boot(`<li id="one" data-signals='{"draft":""}'>${box("a")}</li>`);

    types(window, "a", 3);

    await after(30);
    assert.equal(window.transport.requests.length, 1);
});

// Debouncing alone is not enough, and this is the part that gets forgotten.
// Two requests can be in flight together on a slow connection, and the older
// one answering last paints the results for a prefix of what is in the box.
test("a reply older than the newest request under its key is dropped", async () => {
    const window = boot(`${box("query")}<p id="slot">before</p>`);

    const answers = [];
    const said = (text) =>
        `event: patch\ndata: <p id="slot">${text}</p>\n\n`;

    window.fetch = () =>
        new Promise((resolve) => {
            answers.push((text) =>
                resolve({
                    ok: true,
                    status: 200,
                    headers: { get: () => "text/event-stream" },
                    body: {
                        getReader: () => oneChunk(window, said(text)),
                        cancel: () => Promise.resolve(),
                    },
                }),
            );
        });

    types(window, "query");
    await after(30);

    types(window, "query");
    await after(30);

    assert.equal(answers.length, 2, "both went out, so they can answer out of order");

    // The older one answers last, which is the whole failure mode.
    answers[1]("second");
    await settled();
    answers[0]("first");
    await settled();
    await settled();

    assert.equal(window.document.getElementById("slot").textContent, "second");
});

/**
 * Answers held until the test hands them out, each a patch of the slot it
 * names, or a failure where it names none.
 */
function holdAnswers(window) {
    const answers = [];

    window.fetch = () =>
        new Promise((resolve) => {
            answers.push((slot, text) =>
                resolve({
                    ok: slot !== undefined,
                    status: slot === undefined ? 500 : 200,
                    statusText: "",
                    headers: { get: () => (slot === undefined ? "text/plain" : "text/event-stream") },
                    body: {
                        getReader: () =>
                            oneChunk(window, `event: patch\ndata: <p id="${slot}">${text}</p>\n\n`),
                        cancel: () => Promise.resolve(),
                    },
                }),
            );
        });

    return answers;
}

/** Two buttons sending one model to one action, the way a bar and a dialog do. */
const twoCallers = (slots) =>
    `<button id="open" data-on-click="post('/preview', {}, 'Renewals')">open</button>` +
    `<button id="pick" data-on-click="post('/preview', {}, 'Renewals')">pick</button>` +
    slots;

// The bug this is here for: a dialog asked for a preview as it opened and again
// as a day was picked, from two elements, so no debounce key joined them. The
// opening's answer landed last and wiped the preview of the day.
test("an answer arriving after a newer one of the same model and action is dropped", async () => {
    const window = boot(twoCallers(`<p id="slot">before</p>`));
    const answers = holdAnswers(window);

    click(window, "#open");
    click(window, "#pick");
    assert.equal(answers.length, 2);

    answers[1]("slot", "picked");
    await settled();
    answers[0]("slot", "opened");
    await settled();
    await settled();

    assert.equal(window.document.getElementById("slot").textContent, "picked");
});

// What sets this apart from dropping whatever a newer call overtook: a save on
// its way when a preview is asked for still lands, reload and all.
test("answers arriving in order are all applied", async () => {
    const window = boot(twoCallers(`<p id="a">-</p><p id="b">-</p>`));
    const answers = holdAnswers(window);

    click(window, "#open");
    click(window, "#pick");

    answers[0]("a", "first");
    await settled();
    await settled();
    answers[1]("b", "second");
    await settled();
    await settled();

    assert.equal(window.document.getElementById("a").textContent, "first");
    assert.equal(window.document.getElementById("b").textContent, "second");
});

test("a late answer that failed is still announced", async () => {
    const window = boot(twoCallers(`<p id="slot">before</p>`));
    const answers = holdAnswers(window);
    const seen = [];

    window.document.addEventListener("exos:error", (ev) => seen.push(ev.detail.status));

    click(window, "#open");
    click(window, "#pick");

    answers[1]("slot", "picked");
    await settled();
    answers[0]();
    await settled();

    assert.deepEqual(seen, [500]);
    assert.equal(window.document.getElementById("slot").textContent, "picked");
});

// The bug this is here for: a question to an assistant was answered after the
// reader had followed a link, and its navigation pulled them back to the list
// they had left.
test("an answer arriving after the reader left the page is dropped", async () => {
    const window = boot(`<p id="slot">before</p><a href="/next">away</a>`);
    const answers = holdAnswers(window);
    const held = window.fetch;
    window.fetch = (url, options) =>
        options?.method
            ? held(url, options)
            : Promise.resolve({
                  headers: { get: () => "text/html" },
                  text: async () => `<p id="slot">next</p>`,
                  url,
              });

    await posted(window);
    window.document.querySelector("a").click();
    await settled();
    await settled();

    answers[0]("slot", "answered");
    await settled();
    await settled();

    assert.equal(window.document.getElementById("slot").textContent, "next");
});

/** A body handed over whole, for a test whose subject is not the chunking. */
function oneChunk(window, text) {
    let sent = false;

    return {
        read() {
            if (sent) return Promise.resolve({ done: true });
            sent = true;
            return Promise.resolve({ done: false, value: new window.TextEncoder().encode(text) });
        },
    };
}

/** One live fragment, as the server renders it: a name and the proof of it. */
const live = (topic = "presence-1") =>
    `<exos-live data-topic="${topic}" data-token="token-for-${topic}"></exos-live>`;

/** The element a topic was rendered on, of which a page may hold several. */
const at = (window, topic = "presence-1") =>
    window.document.querySelector(`[data-topic="${topic}"]`);

/** A whole document, the way a fetch of a URL answers with one. */
const served = (body) =>
    `<!DOCTYPE html><html><head><title>exos</title></head><body>${body}</body></html>`;

/** The connections a tab claimed, in order, ignoring whatever else it fetched. */
const claimed = (window) =>
    window.transport.requests
        .filter((request) => request.url === "/_exos/subscribe")
        .map((request) => request.body.connection);

test("a page with no live fragments opens no stream", () => {
    const window = boot(`<p>nothing live here</p>`);

    assert.equal(window.transport.streams.length, 0);
});

test("a tab subscribes with the id the server gave it", async () => {
    const window = boot(live());
    const [stream] = window.transport.streams;

    assert.equal(stream.url, "/_exos/live", "the client does not name the connection");
    assert.equal(window.transport.requests.length, 0, "and cannot subscribe before it is named");

    stream.emit("connection", "5f4dcc3b5aa765d61d8327deb882cf99");
    await settled();

    const [request] = window.transport.requests;

    assert.equal(request.url, "/_exos/subscribe");
    assert.equal(request.body.connection, "5f4dcc3b5aa765d61d8327deb882cf99");
    assert.deepEqual(request.body.topics, [["presence-1", "token-for-presence-1"]]);
});

// A publish renders outside every request, so it has no viewer to bind a token
// to and its patch says nothing about one. The grant was made when the page was
// served and a patch has never been able to make one, so the element keeps what
// it has: without this a fragment unsubscribes itself the first time it
// updates, and the second publish reaches nobody.
test("a patch that does not restate the grant leaves the subscription alone", async () => {
    const window = boot(live());
    const [stream] = window.transport.streams;

    stream.emit("connection", "named");
    await settled();

    stream.emit("patch", `<exos-live data-topic="presence-1"><span>online</span></exos-live>`);
    await settled();

    const element = at(window);

    assert.equal(element.dataset.token, "token-for-presence-1");
    assert.equal(element.textContent, "online", "and the content is the patch's");
    assert.equal(window.transport.requests.length, 1, "so it has nothing new to say");
});

// The other half, and the reason this is not simply an attribute the client
// owns. A rotated session invalidates every outstanding token, the runtime
// fetches the page back, and the grants it comes back with are the ones that
// verify: markup a request answered with that carries a token has to win.
test("markup that carries a grant replaces the one on the element", async () => {
    const window = boot(live());
    const [stream] = window.transport.streams;

    stream.emit("connection", "named");
    await settled();

    window.exos.applyPatch(`<exos-live data-topic="presence-1" data-token="rotated"></exos-live>`);
    await settled();

    // Twice: the attribute change is what schedules the sync, and the request
    // it sends is a turn behind it.
    await settled();

    assert.equal(at(window).dataset.token, "rotated");
    assert.deepEqual(window.transport.requests.at(-1).body.topics, [["presence-1", "rotated"]]);
});

// What the stream carries was rendered for somebody else's request, so a token
// in it is somebody else's grant: a handler that publishes hands out its own
// viewer's. Taking it would unsubscribe this tab on the first update.
test("markup off the stream never replaces the grant on the element", async () => {
    const window = boot(live());
    const [stream] = window.transport.streams;

    stream.emit("connection", "named");
    await settled();

    stream.emit("patch", `<exos-live data-topic="presence-1" data-token="theirs"></exos-live>`);
    stream.emit("page", served(live().replace("token-for-presence-1", "theirs")));
    await settled();
    await settled();

    assert.equal(at(window).dataset.token, "token-for-presence-1");
    assert.equal(window.transport.requests.length, 1, "so nothing new is claimed");
});

test("a reconnect subscribes again under the new id", async () => {
    const window = boot(live());
    const [stream] = window.transport.streams;

    stream.emit("connection", "first");
    await settled();

    // EventSource reconnected on its own, and the server named what is a new
    // connection with the same tab behind it. The topics have to be re-sent,
    // because the server forgot them along with the old connection.
    stream.emit("connection", "second");
    await settled();

    assert.deepEqual(claimed(window), ["first", "second"]);
});

test("a connection the server has forgotten is dropped and reopened", async () => {
    const window = boot(live());
    const [stale] = window.transport.streams;

    window.transport.responses.status = 410;
    stale.emit("connection", "forgotten");
    await settled();

    assert.ok(stale.closed, "the stream that cannot subscribe is closed");
    assert.equal(window.transport.streams.length, 2, "and a fresh one takes its place");

    window.transport.responses.status = 204;
    window.transport.streams[1].emit("connection", "fresh");
    await settled();

    assert.equal(claimed(window).at(-1), "fresh");
});

// The server takes whichever claim arrives last, so two in flight could land
// the older set over the newer one while the tab believes it said the newer.
test("a claim waits for the one in flight and then names the page as it is", async () => {
    const window = boot(live("presence-1"));
    const [stream] = window.transport.streams;

    stream.emit("connection", "named");
    await settled();

    let release;
    window.transport.responses.held = new Promise((resolve) => (release = resolve));

    window.document.body.insertAdjacentHTML("beforeend", live("presence-2"));
    await settled();
    window.document.body.insertAdjacentHTML("beforeend", live("presence-3"));
    await settled();

    assert.equal(claimed(window).length, 2, "the second change waits for the first claim");

    release();
    await settled();

    assert.equal(claimed(window).length, 3);
    assert.deepEqual(
        watching(window).map(([topic]) => topic),
        ["presence-1", "presence-2", "presence-3"],
    );
});

// A proxy's 502 during a deploy is an answer that is not a stream, and
// EventSource gives up on those for good. Every tab open through the deploy
// would stop updating, so the runtime opens another, and its greeting repairs
// what was published while nothing was listening.
test("a stream the browser gave up on is opened again", async () => {
    const window = boot(`<main>${live()}<p id="count">1</p></main>`);
    const [stream] = window.transport.streams;

    stream.emit("connection", "first");
    await settled();

    stream.fail();
    assert.equal(window.transport.streams.length, 1, "not at once, the server is busy");

    await after(1100);
    assert.equal(window.transport.streams.length, 2);

    window.transport.responses.body = served(`<main>${live()}<p id="count">2</p></main>`);
    window.transport.streams[1].emit("connection", "second");
    await settled();

    assert.deepEqual(claimed(window), ["first", "second"]);
    assert.equal(window.document.getElementById("count").textContent, "2");
});

// A claim the server refused is not one it is holding. The comparison that
// keeps this quiet is against what the tab believes it has already said, so a
// tab that remembered a rejected claim as sent would wait for patches nobody
// is sending it, and go on waiting for as long as the page holds still.
test("a subscription the server refused is claimed again on the next change", async () => {
    const window = boot(live());
    const [stream] = window.transport.streams;

    window.transport.responses.status = 503;
    stream.emit("connection", "named");
    await settled();

    assert.equal(claimed(window).length, 1, "it tried once");

    window.transport.responses.status = 204;
    window.document.body.appendChild(window.document.createElement("p"));
    await settled();

    assert.equal(claimed(window).length, 2, "and again, though the set is the same");
    assert.deepEqual(watching(window), [["presence-1", "token-for-presence-1"]]);
});

/** What the tab last told the server it is watching. */
const watching = (window) =>
    window.transport.requests.filter((request) => request.url === "/_exos/subscribe").at(-1)
        ?.body.topics;

// The topic model from the end the client owns, and the reason a publish is
// cheap: a tab is sent a fragment's patch because it asked for that fragment by
// name, so what it asks for is the whole of what decides which patches reach
// it. The server's half of this is checked in the crate's own tests; that the
// set tracks the page was checked nowhere.
test("a fragment that leaves the page is one the tab stops watching", async () => {
    const window = boot(`${live("presence-1")}${live("presence-2")}`);
    const [stream] = window.transport.streams;

    stream.emit("connection", "named");
    await settled();

    assert.deepEqual(watching(window), [
        ["presence-1", "token-for-presence-1"],
        ["presence-2", "token-for-presence-2"],
    ]);

    at(window, "presence-2").remove();
    await settled();

    assert.deepEqual(watching(window), [["presence-1", "token-for-presence-1"]]);
});

test("a fragment an answer brought with it is one the tab starts watching", async () => {
    const window = boot(live("presence-1"));
    const [stream] = window.transport.streams;

    stream.emit("connection", "named");
    await settled();

    window.exos.applyPatch(live("presence-2"));
    await settled();

    assert.deepEqual(watching(window), [
        ["presence-1", "token-for-presence-1"],
        ["presence-2", "token-for-presence-2"],
    ]);
});

// The other end of the same rule. Two fragments are two topics, so the one that
// was published lands and the one that was not is untouched, down to the node:
// a patch that rebuilt its neighbour would take the caret and the bindings of
// whatever the viewer was doing there.
test("a patch lands on the fragment it names and leaves its neighbour alone", async () => {
    const window = boot(
        `<exos-live data-topic="presence-1" data-token="token-for-presence-1"><span>one</span></exos-live>` +
            `<exos-live data-topic="presence-2" data-token="token-for-presence-2"><span>two</span></exos-live>`,
    );
    const [stream] = window.transport.streams;

    stream.emit("connection", "named");
    await settled();

    const untouched = at(window, "presence-2").querySelector("span");

    stream.emit("patch", `<exos-live data-topic="presence-1"><span>changed</span></exos-live>`);
    await settled();

    assert.equal(at(window).querySelector("span").textContent, "changed");
    assert.equal(untouched.textContent, "two");
    assert.ok(
        untouched.isConnected,
        "and it is the same node, not markup that happened to match",
    );
});

// Why the topic is not the wrapper's id. A page may show one fragment twice,
// two elements may not share an id, and a morph that keyed on one would index
// the second over the first and rebuild both copies on every patch. Everything
// node identity buys, focus, selection, an open <details>, playing media, would
// be lost on both of them every time either published.
test("both copies of a fragment keep their identity across a patch", async () => {
    const window = boot(`<div id="list">${live()}${live()}</div>`);
    const [stream] = window.transport.streams;

    stream.emit("connection", "named");
    await settled();

    const before = [...window.document.querySelectorAll("exos-live")];
    assert.equal(before.length, 2);

    // The container around them, which is where a shared name does the damage:
    // the copies are morphed as its children rather than found one by one.
    stream.emit("patch", `<div id="list">${live()}${live()}</div>`);
    await settled();

    assert.deepEqual([...window.document.querySelectorAll("exos-live")], before);
});

// The server refuses a request that changes something and does not carry this,
// because a page on another origin cannot set a header without a preflight
// nobody granted. So it is not decoration on one call site: every unsafe
// request the runtime makes has to have it, and a new one that forgets is a
// feature that works nowhere but in a test.
test("every request that changes something says it came from the runtime", async () => {
    const window = boot(live());
    const [stream] = window.transport.streams;

    // A subscription, an action, and a field the server judges: the three
    // places the runtime posts from.
    stream.emit("connection", "named");
    await settled();

    await posted(window);

    const unsafe = window.transport.requests.filter((request) => request.method !== "GET");

    assert.ok(unsafe.length >= 2, "both kinds of post were made");
    assert.deepEqual(
        unsafe.filter((request) => request.headers["X-Exos"] !== "true"),
        [],
        "and each of them said so",
    );
});

// A set, not a list, because it is a set on the server. One fragment on the
// page twice is the same fragment, so it is one thing to watch and the tab must
// not name it twice.
test("a fragment the page shows twice is watched once", async () => {
    const window = boot(`${live()}${live()}`);
    const [stream] = window.transport.streams;

    stream.emit("connection", "named");
    await settled();

    assert.deepEqual(watching(window), [["presence-1", "token-for-presence-1"]]);
});

// What makes a drag silent, and the reason the pairs are sorted rather than
// read in document order. Reordering a row is a real DOM move, so every pointer
// move hands `syncSubscriptions` the same fragments in a new order; a tab that
// compared them as they sit would post an identical subscription on each one,
// for the length of the drag.
test("reordering the fragments on a page says nothing to the server", async () => {
    const window = boot(`<div id="list">${live("presence-1")}${live("presence-2")}</div>`);
    const [stream] = window.transport.streams;

    stream.emit("connection", "named");
    await settled();

    const list = window.document.getElementById("list");
    const [first, second] = [...list.children];

    for (let move = 0; move < 5; move++) {
        list.insertBefore(second, first);
        await settled();
        list.insertBefore(first, second);
        await settled();
    }

    assert.equal(
        window.transport.requests.length,
        1,
        "the set never changed, however often the page did",
    );
});

// And the coalescing proper, which is the half sorting cannot do. A page that
// changes several times in one turn is one page by the end of it, so the sync
// waits out the turn and reads the DOM once rather than replaying what each
// change would have sent.
test("a turn that changes the page repeatedly subscribes once", async () => {
    const window = boot(live("presence-0"));
    const [stream] = window.transport.streams;

    stream.emit("connection", "named");
    await settled();

    for (let n = 1; n <= 20; n++) {
        window.document.body.insertAdjacentHTML("beforeend", live(`presence-${n}`));
        window.document.dispatchEvent(new window.CustomEvent("exos:mutated"));
    }

    await settled();

    assert.equal(window.transport.requests.length, 2, "one for the page, one for the turn");
    assert.equal(watching(window).length, 21, "and it names what the turn ended with");
});

test("the stream carries every step, not only the ones a patch uses", async () => {
    const window = boot(`${live()}<input id="field">`);
    const [stream] = window.transport.streams;

    assert.deepEqual(
        [...stream.handlers.keys()].sort(),
        // The nine an Effect can be made of, plus the greeting, the failure
        // and the repair.
        [
            "connection", "error", "focus", "navigate", "page",
            "patch", "reload", "remove", "repair", "scroll", "signals", "title",
        ],
    );

    stream.emit("focus", "#field");
    await settled();

    assert.equal(window.document.activeElement.id, "field", "and an out of band one lands");
});

// A patch is element over element and the head is never morphed, so the title
// of a page whose contents changed under it is only ever a step.
test("a title step retitles a document a patch cannot reach", async () => {
    const window = boot(`${live()}<p id="count">1</p>`);
    const [stream] = window.transport.streams;

    stream.emit("patch", `<p id="count">2</p>`);
    stream.emit("title", "2 waiting - MyApp");
    await settled();

    assert.equal(window.document.getElementById("count").textContent, "2");
    assert.equal(window.document.title, "2 waiting - MyApp");
});

// The gap: EventSource reconnected on its own, the server had forgotten the
// connection, and whatever was published while it was gone reached nobody. The
// page renders every fragment it is showing, so fetching it back repairs all of
// them at once.
test("a reconnect fetches the page back to repair what the gap lost", async () => {
    const window = boot(`<main>${live()}<p id="count">1</p></main>`);
    const [stream] = window.transport.streams;

    stream.emit("connection", "first");
    await settled();

    // Published while nothing was listening.
    window.transport.responses.body = served(`<main>${live()}<p id="count">2</p></main>`);

    stream.emit("connection", "second");
    await settled();

    assert.equal(window.document.getElementById("count").textContent, "2");
});

// Back can hand over the page whole, scripts and all, out of the back-forward
// cache. Nothing loads then, so `pageshow` is what says it came back.
test("a page the back-forward cache kept fetches itself back when shown", async () => {
    const window = boot(`<p id="count">1</p>`);
    window.transport.responses.body = served(`<p id="count">2</p>`);

    const shown = new window.Event("pageshow");
    Object.defineProperty(shown, "persisted", { value: true });
    window.dispatchEvent(shown);
    await settled();

    assert.equal(window.document.getElementById("count").textContent, "2");
});

// A dev build treats the same reconnect as a rebuild, because that is what it
// is: a watcher kills the process, compiles, and starts a binary whose assets
// are hashed differently. Morphing the body would leave the head pointing at
// the build that is gone.
test("a dev build keeps a stream open with nothing live on the page", () => {
    const window = bootDev(`<p>nothing live here</p>`);

    assert.equal(window.transport.streams.length, 1, "or it would never notice a restart");
    assert.equal(boot(`<p>nothing live here</p>`).transport.streams.length, 0, "a release build does not");
});

test("a dev build reloads on a reconnect rather than repairing", async () => {
    const window = bootDev(`<main>${live()}<p id="count">1</p></main>`);
    const [stream] = window.transport.streams;

    stream.emit("connection", "first");
    await settled();

    window.transport.responses.body = served(`<main>${live()}<p id="count">2</p></main>`);
    stream.emit("connection", "second");
    await settled();

    assert.equal(window.transport.navigations.length, 1, "the whole document comes back");
    assert.deepEqual(
        window.transport.requests.map((request) => request.url),
        ["/_exos/subscribe", "/_exos/subscribe"],
        "and nothing was fetched to morph in its place",
    );
});

// A sign-in rotates the session, and the server ends this tab's stream from
// inside the very request that signed in. That request's answer may still be
// streaming into the page, so what the reconnect owes waits for it.
test("a reconnect during a request repairs once the request has answered", async () => {
    const page = (count) => `<main>${live()}<p id="count">${count}</p></main>${acting}`;
    const window = boot(page(1));
    const [stream] = window.transport.streams;

    stream.emit("connection", "first");
    await settled();

    let release;
    window.transport.responses.held = new Promise((resolve) => (release = resolve));
    window.document.getElementById("go").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

    window.transport.responses.body = served(page(2));
    stream.emit("connection", "second");
    await settled();

    const repairs = () =>
        window.transport.requests.filter((request) => request.headers["X-Exos-Navigate"]).length;
    assert.equal(repairs(), 0, "nothing fetched to morph under the answer still arriving");

    release();
    await settled();
    await settled();

    assert.equal(repairs(), 1);
    assert.equal(window.document.getElementById("count").textContent, "2");
});

test("a dev build's reload waits for the request in flight too", async () => {
    const window = bootDev(`<main>${live()}</main>${acting}`);
    const [stream] = window.transport.streams;

    stream.emit("connection", "first");
    await settled();

    let release;
    window.transport.responses.held = new Promise((resolve) => (release = resolve));
    window.document.getElementById("go").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

    stream.emit("connection", "second");
    await settled();

    assert.deepEqual(window.transport.navigations, [], "or the answer would be cut off");

    release();
    await settled();
    await settled();

    assert.equal(window.transport.navigations.length, 1);
});

// The failure that would make the whole thing unusable: a page that reloads on
// the greeting it gets for being loaded never finishes loading.
test("a dev build's first connection reloads nothing", async () => {
    const window = bootDev(`<p>nothing live here</p>`);

    window.transport.streams[0].emit("connection", "first");
    await settled();

    assert.deepEqual(window.transport.navigations, []);
});

test("the first connection repairs nothing on its own", async () => {
    const window = boot(live());
    const [stream] = window.transport.streams;

    stream.emit("connection", "first");
    await settled();

    assert.deepEqual(
        window.transport.requests.map((request) => request.url),
        ["/_exos/subscribe"],
        "whether the document missed anything is the server's to say",
    );
});

// The gap a first connection does have: the page was served, and somebody
// published one of its fragments before this tab's subscription landed. The
// server can tell from when each copy was served, so the claim says so.
test("a claim says when each fragment's copy was served", async () => {
    const window = boot(
        `<exos-live data-topic="presence-1" data-token="t" data-served="1787130000000"></exos-live>`,
    );
    const [stream] = window.transport.streams;

    stream.emit("connection", "first");
    await settled();

    assert.deepEqual(window.transport.requests[0].body.served, { "presence-1": 1787130000000 });
});

test("a repair from the server fetches the page back", async () => {
    const window = boot(`<main>${live()}<p id="count">1</p></main>`);
    const [stream] = window.transport.streams;

    stream.emit("connection", "first");
    await settled();

    window.transport.responses.body = served(`<main>${live()}<p id="count">2</p></main>`);
    stream.emit("repair", "presence-1");
    await settled();

    assert.equal(window.document.getElementById("count").textContent, "2");
});

// The detail that separates a repair from a navigation. A navigation is a
// different page saying what its signals start as; a repair is this page
// arriving again, and re-seeding it would empty a field on every hiccup.
test("a repair keeps what the viewer is holding, where a navigation would not", async () => {
    const form =
        `<main data-signals-root='{"draft":""}'>` +
        `<input data-bind="draft" data-bind-kind="string">${live()}</main>`;

    const window = boot(form);
    const [stream] = window.transport.streams;

    stream.emit("connection", "first");
    await settled();

    const field = window.document.querySelector("input");
    field.value = "half typed";
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
    await settled();

    window.transport.responses.body = served(form);
    stream.emit("connection", "second");
    await settled();

    assert.equal(window.exos.signals.draft, "half typed", "a dropped stream is not a new page");
    assert.equal(window.document.querySelector("input").value, "half typed");
});

test("a repair that lands after the tab moved on is dropped", async () => {
    const window = boot(`<main>${live()}<p id="count">1</p></main>`);
    const [stream] = window.transport.streams;

    stream.emit("connection", "first");
    await settled();

    window.transport.responses.body = served(`<main>${live()}<p id="count">2</p></main>`);

    stream.emit("connection", "second");
    // Gone before the repair's fetch came back. Whatever it holds describes the
    // page that was left, and that page's arithmetic is no longer this tab's.
    window.history.pushState(null, "", "/elsewhere");
    await settled();

    assert.equal(window.document.getElementById("count").textContent, "1");
});

// An application served under a prefix has to agree with its server about what
// that prefix is. Nothing here is told: the runtime is itself an asset served
// under the same prefix, so the URL its own script came from carries the
// answer, and a wrong one would not have loaded this code at all.

test("the endpoints hang off the base the runtime was loaded from", async () => {
    const window = bootUnder("/admin", live());
    const [stream] = window.transport.streams;

    assert.equal(window.exos.base, "/admin");
    assert.equal(stream.url, "/admin/_exos/live");

    stream.emit("connection", "named");
    await settled();

    assert.equal(window.transport.requests[0].url, "/admin/_exos/subscribe");
});

test("an application at the root has no base and says nothing extra", async () => {
    const window = boot(live());
    const [stream] = window.transport.streams;

    assert.equal(window.exos.base, "");
    assert.equal(stream.url, "/_exos/live");

    stream.emit("connection", "named");
    await settled();

    assert.equal(window.transport.requests[0].url, "/_exos/subscribe");
});

test("a repair leaves the page alone when the fetch does not answer with one", async () => {
    const window = boot(`<main>${live()}<p id="count">1</p></main>`);
    const [stream] = window.transport.streams;

    stream.emit("connection", "first");
    await settled();

    window.transport.responses.status = 404;
    window.transport.responses.body = served(`<h1>not found</h1>`);

    stream.emit("connection", "second");
    await settled();

    assert.equal(window.document.getElementById("count").textContent, "1");
});

// A message whose count is client state crosses as its variants in the one
// language the page was rendered in, and the browser picks between them.
// `Intl` is the other half of the agreement the CLDR fixture holds both sides
// to, so what is checked here is that this side asks it the same question.

/** A paragraph reading a projected message off the table it arrived with. */
const projected = (say, lang = "de", count = 1) =>
    `<p id="say" data-signals-root='{"n":${count}}' ` +
    `data-messages='{"m1":{"lang":"${lang}","say":${JSON.stringify(say)}}}' ` +
    `data-text="msg('m1', $.n)"></p>`;

const GERMAN = { one: ["", " Element ausgewählt"], other: ["", " Elemente ausgewählt"] };

test("a projected message is picked by the category its count falls in", async () => {
    const window = boot(projected(GERMAN));
    await settled();

    const say = window.document.getElementById("say");
    assert.equal(say.textContent, "1 Element ausgewählt");

    window.exos.signals.n = 4;
    await settled();

    assert.equal(say.textContent, "4 Elemente ausgewählt");
});

// The category is asked about the magnitude, which is what CLDR's `n` is and
// what the server asked its own rules about: a language with a singular puts
// -1 in it just as it puts 1 there.
test("a negative count falls where its magnitude does and keeps its sign", async () => {
    const window = boot(projected(GERMAN, "de", -1));
    await settled();

    assert.equal(window.document.getElementById("say").textContent, "-1 Element ausgewählt");
});

// The number is written the way the language writes one, which is the half of
// the agreement `Intl.NumberFormat` answers for.
test("a projected count is written the way its language writes a number", async () => {
    const window = boot(projected({ other: ["", " Elemente"] }, "de", 12345));
    await settled();

    assert.equal(window.document.getElementById("say").textContent, "12.345 Elemente");
});

// A language with nothing to choose between crossed one variant, under the
// category every language has. The count here falls in `one`, which the entry
// does not carry, so what is checked is the fallback rather than a lookup that
// happens to hit.
test("a message that says one thing is read whatever the count is", async () => {
    const window = boot(projected({ other: ["Dateien: ", ""] }, "de", 1));
    await settled();

    assert.equal(window.document.getElementById("say").textContent, "Dateien: 1");
});

// A patch brings its own entries. The key is what the sentence says, so an
// entry the document already has arrives as itself and one it has never seen
// is read off the markup that carried it.
test("a patch carrying a sentence the page has never seen brings its table", async () => {
    const window = boot(`<div id="host">${projected(GERMAN)}</div>`);
    await settled();

    window.exos.applyPatch(
        `<div id="host"><p id="later" ` +
            `data-messages='{"m2":{"lang":"en","say":{"one":["","  item"],"other":["", " items"]}}}' ` +
            `data-text="msg('m2', $.n)"></p></div>`,
    );
    await settled();

    assert.equal(window.document.getElementById("later").textContent, "1  item");
});

// The server sends the instant and this writes it. A zone is a fact about the
// reader that reaches the server only after the first render, so what is
// checked here is that nothing on the way in decided anything: the same
// instant, read in two zones, is two clocks.

const AT = "2026-08-19T09:00:00Z";

/** An element writing `source`, which is one of the three date helpers. */
const writes = (source) => `<p id="at" data-text="${source}"></p>`;

const shown = (window) => window.document.getElementById("at").textContent;

/** A page about to show a game clock, which is what asks for the server's. */
const clocked = () => boot(`<div id="host"></div>`);

/** The clock since `AT`, rendered as the reader's own clock says now. */
const show = (window) => {
    const rendered = new Date(window.Date.now()).toISOString();
    window.exos.applyPatch(
        `<div id="host">${writes(`clock(since('${AT}', '${rendered}'))`)}</div>`,
    );
};

/** How often the page asked for the server's clock. */
const asked = (window) =>
    window.transport.requests.filter((it) => it.url.endsWith("/_exos/clock")).length;

test("a date is written the way the page's language writes one", async () => {
    const window = boot(writes(`date('${AT}', 'long', 'UTC')`));
    await settled();

    assert.equal(shown(window), "August 19, 2026");
});

test("a time that belongs to a place is read in that place's zone", async () => {
    const window = boot(writes(`time('${AT}', 'short', 'Europe/Berlin')`));
    await settled();

    assert.equal(shown(window), "11:00 AM");

    const elsewhere = boot(writes(`time('${AT}', 'short', 'UTC')`));
    await settled();

    assert.equal(shown(elsewhere), "9:00 AM");
});

// What the document says it is in, rather than what this runtime was built
// against. A patch is what brings the new element, since the language is read
// where the binding runs.
test("a date arriving after the language changed is written in that language", async () => {
    const window = boot(`<div id="host"></div>`);
    window.document.documentElement.lang = "de";

    window.exos.applyPatch(`<div id="host">${writes(`date('${AT}', 'long', 'UTC')`)}</div>`);
    await settled();

    assert.equal(shown(window), "19. August 2026");
});

// Every one of the three takes the style as its second argument, which is what
// lets one builder on the server serve all of them.
test("a shorter form is asked for the same way whichever helper writes it", async () => {
    const window = boot(writes(`date('${AT}', 'short', 'UTC')`));
    await settled();

    assert.equal(shown(window), "8/19/26");

    const relative = boot(writes(`ago('${AT}', 'narrow')`));
    relative.exos.signals["~now"] = Date.parse(AT) + 2 * 3_600_000;
    await settled();

    assert.equal(shown(relative), "2h ago");

    relative.document.getElementById("at").remove();
    await settled();
    relative.close();
});

test("what cannot be read as an instant says nothing rather than Invalid Date", async () => {
    const window = boot(writes("date('yesterday')"));
    await settled();

    assert.equal(shown(window), "");
});

// Relative time is the one thing here that goes stale while nobody touches the
// page, and "now" is kept in the store rather than pushed at the elements: what
// a tick re-runs is exactly the bindings that asked for it.
test("relative time is re-read when the clock the page keeps moves", async () => {
    const window = boot(writes(`ago('${AT}')`));
    window.exos.signals["~now"] = Date.parse(AT) + 2 * 3_600_000;
    await settled();

    assert.equal(shown(window), "2 hours ago");

    window.exos.signals["~now"] = Date.parse(AT) + 3 * 86_400_000;
    await settled();

    assert.equal(shown(window), "3 days ago");

    // The one test that leaves a timer running. A real page is the process;
    // this one is not, and jsdom's interval would hold the runner open until
    // the tick after the last binding went away.
    window.document.getElementById("at").remove();
    await settled();
    window.close();
});

// The server rendered the clock ten minutes after kickoff, to a phone whose
// own clock runs a minute fast. Until the server answers for its clock, the
// render's instant stands in, so the minute never shows.
test("a game clock counts from the render's instant until the server answers", async () => {
    const rendered = Date.parse(AT) + 600_000;
    const window = boot(`<div id="host"></div>`);
    window.Date.now = () => rendered + 60_000;
    window.transport.responses.held = new Promise(() => {});

    const RENDERED = new Date(rendered).toISOString();
    window.exos.applyPatch(
        `<div id="host">${writes(`clock(since('${AT}', '${RENDERED}'))`)}</div>`,
    );
    await settled();

    assert.equal(shown(window), "10:00");

    window.exos.signals["~second@0"] = rendered + 60_000 + 65_000;
    await settled();

    assert.equal(shown(window), "11:05");

    window.document.getElementById("at").remove();
    await settled();
    window.close();
});

// A duplicated tab is the page as the first tab was served it, an hour ago,
// so its render's instant would hold the clock back by that hour. The server
// answering for its clock, halfway through each round trip as NTP reads it,
// is what the count goes by once it is back.
test("a game clock counts from the server's clock however old the page is", async () => {
    const server = Date.parse(AT) + 600_000;
    const window = boot(`<div id="host"></div>`);
    window.Date.now = () => server + 60_000;
    window.transport.responses.clock = () => server;

    const RENDERED = new Date(server - 3_600_000).toISOString();
    window.exos.applyPatch(
        `<div id="host">${writes(`clock(since('${AT}', '${RENDERED}'))`)}</div>`,
    );
    await settled();

    assert.equal(shown(window), "10:00");
    assert.equal(asked(window), 1, "a trip that fast leaves nothing to win");

    window.document.getElementById("at").remove();
    await settled();
    window.close();
});

// A clubhouse behind one address shares a rate limit. A slow trip is worth
// asking again for, but a second later rather than at once, and a refusal
// ends the asking: the render's instant goes on standing in.
test("the server's clock is asked again a second after a slow trip", async () => {
    const window = clocked();
    let now = Date.parse(AT);
    window.Date.now = () => (now += 25);

    const waits = [];
    const timeout = window.setTimeout;
    window.setTimeout = (run, wait) => {
        if (wait) waits.push(wait);
        return timeout(run, wait);
    };

    show(window);
    await settled();

    assert.equal(asked(window), 1);
    assert.ok(waits.includes(1_000), "the next exchange waits a second");
    window.close();
});

test("a refused exchange ends the asking", async () => {
    const window = clocked();
    window.Date.now = () => Date.parse(AT) + 600_000;
    window.transport.responses.status = 429;

    show(window);
    await settled();

    assert.equal(asked(window), 1);
    assert.equal(shown(window), "10:00");
    window.close();
});

// Kickoff fell a quarter past a whole second, and the page asks a tenth past.
// The count turns a quarter past every second, so that is when the tick
// comes, a few milliseconds after, and not a second after whenever the page
// happened to ask. Two tabs showing the clock turn it together.
test("a game clock ticks the moment its second is up", async () => {
    const kickoff = Date.parse(AT) + 250;
    const window = boot(`<div id="host"></div>`);
    window.Date.now = () => kickoff + 600_000 - 150;

    const waits = [];
    const timeout = window.setTimeout;
    window.setTimeout = (run, wait) => {
        if (wait) waits.push(wait);
        return timeout(run, wait);
    };

    const KICKOFF = new Date(kickoff).toISOString();
    const RENDERED = new Date(window.Date.now()).toISOString();
    window.exos.applyPatch(
        `<div id="host">${writes(`clock(since('${KICKOFF}', '${RENDERED}'))`)}</div>`,
    );
    await settled();

    assert.equal(shown(window), "9:59");
    assert.deepEqual(waits, [155]);

    window.document.getElementById("at").remove();
    await settled();
    window.close();
});

test("a game clock coming back counts from now, not from when it left", async () => {
    const window = clocked();
    let at = Date.parse(AT) + 600_500;
    window.Date.now = () => at;

    const pending = [];
    window.setTimeout = (run) => pending.push(run);

    show(window);
    await settled();
    assert.equal(shown(window), "10:00");

    window.exos.applyPatch(`<div id="host"></div>`);
    await settled();
    for (const run of pending.splice(0)) run();

    at += 5_000;
    show(window);
    await settled();

    assert.equal(shown(window), "10:05");
    window.close();
});

test("a clock writes minutes past the hour and a count below zero", async () => {
    const window = boot(writes("clock(5403) + ' ' + clock(-4)"));
    await settled();

    assert.equal(shown(window), "90:03 -0:04");
});

// A `datetime-local` control hands back a wall clock with no zone, and turning
// it into an instant needs exactly the fact the server does not have.

const control =
    `<input id="field" type="datetime-local" data-bind="at" data-bind-kind="instant" ` +
    `data-bind-zone="Europe/Berlin">`;

test("a wall clock typed into a control reaches the model as an instant", async () => {
    const window = boot(control);
    const field = window.document.getElementById("field");

    field.value = "2026-08-19T11:00";
    field.dispatchEvent(new window.Event("input", { bubbles: true }));

    assert.equal(window.exos.signals.at, AT);
});

test("an emptied control reaches the model as no instant", async () => {
    const window = boot(control);
    const field = window.document.getElementById("field");

    field.value = "";
    field.dispatchEvent(new window.Event("input", { bubbles: true }));

    assert.equal(window.exos.signals.at, null);
});

test("and the instant reaches the control as the wall clock again", async () => {
    const window = boot(control);
    Object.assign(window.exos.signals, { at: AT });
    await settled();

    assert.equal(window.document.getElementById("field").value, "2026-08-19T11:00");
});

// Without a zone the control writes and reads the reader's own, which is what
// a `created` field wants and what a kickoff must not get.
test("a control with no zone on it writes the reader's own", async () => {
    const window = boot(
        `<input id="field" type="datetime-local" data-bind="at" data-bind-kind="instant">`,
    );

    const field = window.document.getElementById("field");
    field.value = "2026-08-19T11:00";
    field.dispatchEvent(new window.Event("input", { bubbles: true }));

    const local = new Date("2026-08-19T11:00").toISOString().replace(".000Z", "Z");
    assert.equal(window.exos.signals.at, local);
});

// A message carrying a date crosses for the reason one carrying a count does,
// and arrives already written: only a number has a category to fall in.
test("a message with a date in it is joined around what the browser wrote", async () => {
    const window = boot(
        `<p id="say" data-messages='{"m3":{"lang":"en","say":{"other":["Due on ",""]}}}' ` +
            `data-text="msg('m3', date('${AT}', 'long', 'UTC'))"></p>`,
    );
    await settled();

    assert.equal(window.document.getElementById("say").textContent, "Due on August 19, 2026");
});
